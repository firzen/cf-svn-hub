import { Buffer } from "node:buffer";
import { fulltextDelta } from "./svndiff.mjs";

// Only immutable objects, scoped to one Repository instance. Never cache DAV
// responses or authorization decisions. Each consumer needs a fresh body.
export class ObjectCache {
  entries = new Map();
  bytes = 0;

  async get(bucket, key) {
    const hit = this.entries.get(key);
    if (hit) {
      this.entries.delete(key);
      this.entries.set(key, hit);
      return new Response(hit);
    }
    const object = await bucket.get(key);
    if (!object || object.size > 64 * 1024) return object;
    const bytes = await object.arrayBuffer();
    if (!this.entries.has(key)) {
      this.entries.set(key, bytes);
      this.bytes += bytes.byteLength;
      while (this.bytes > 4 * 1024 * 1024 || this.entries.size > 4096) {
        const first = this.entries.keys().next().value;
        this.bytes -= this.entries.get(first).byteLength;
        this.entries.delete(first);
      }
    }
    return new Response(bytes);
  }
}

const windowSize = 64 * 1024;

// Serf ignores fetch-file in send-all mode. Send one svndiff stream per
// large file, retaining the header only on the first independent window.
// Base64 padding must occur only at the end of the complete delta.
async function* largeDelta(object, expected) {
  let carry = Buffer.alloc(0);
  let length = 0;
  for await (const chunk of object.body) {
    for (let offset = 0; offset < chunk.length; offset += windowSize) {
      const bytes = chunk.subarray(offset, offset + windowSize);
      const delta = fulltextDelta(bytes).subarray(length ? 4 : 0);
      length += bytes.length;
      const data = Buffer.concat([carry, delta]);
      const end = data.length - data.length % 3;
      carry = data.subarray(end);
      yield data.toString("base64", 0, end);
    }
  }
  if (length !== expected) throw new Error("Incomplete repository object");
  if (carry.length) yield carry.toString("base64");
}

async function* reportParts(parts, files, getFile) {
  yield '<?xml version="1.0" encoding="utf-8"?>' + parts[0];
  let index = 0;
  while (index < files.length) {
    const file = files[index];
    if (file.size > windowSize) {
      const object = await getFile(file.key);
      if (!object) throw new Error("Missing repository object");
      yield "<S:txdelta>";
      yield* largeDelta(object, file.size);
      yield "</S:txdelta>" + parts[++index];
      continue;
    }
    let end = index + 1;
    while (end < files.length && end < index + 5 && files[end].size <= windowSize) end++;
    const deltas = await Promise.all(files.slice(index, end).map(async ({key, size}) => {
      const object = await getFile(key);
      if (!object) throw new Error("Missing repository object");
      const bytes = new Uint8Array(await object.arrayBuffer());
      if (bytes.length !== size) throw new Error("Incomplete repository object");
      return Buffer.from(fulltextDelta(bytes)).toString("base64");
    }));
    for (const delta of deltas) yield "<S:txdelta>" + delta + "</S:txdelta>" + parts[++index];
  }
}

// NUL is excluded from XML and repository paths. Keep binary content out
// of the editor tree and emit svndiff in order with bounded read-ahead.
export function bulkReport(editor, files, getFile) {
  const parts = editor.split("\0");
  if (parts.length !== files.length + 1) throw new Error("Invalid editor placeholders");
  const encoder = new TextEncoder();
  const output = reportParts(parts, files, getFile);
  const stream = new ReadableStream({
    async pull(controller) {
      const {done, value} = await output.next();
      if (done) controller.close();
      else controller.enqueue(encoder.encode(value));
    },
    async cancel() { await output.return(); },
  });
  return new Response(stream, {headers:{"content-type":"text/xml; charset=utf-8"}});
}
