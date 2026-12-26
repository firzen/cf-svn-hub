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

// NUL is excluded from XML and repository paths. Keep binary content out
// of the editor tree and emit svndiff in order with bounded read-ahead.
export function bulkReport(editor, files, getFile) {
  const parts = editor.split("\0");
  if (parts.length !== files.length + 1) throw new Error("Invalid editor placeholders");
  const encoder = new TextEncoder();
  let index = 0;
  const stream = new ReadableStream({
    async pull(controller) {
      if (!index) controller.enqueue(encoder.encode('<?xml version="1.0" encoding="utf-8"?>' + parts[0]));
      const batch = files.slice(index, index + 5);
      const deltas = await Promise.all(batch.map(async ({key}) => {
        const object = await getFile(key);
        if (!object) throw new Error("Missing repository object");
        return Buffer.from(fulltextDelta(new Uint8Array(await object.arrayBuffer()))).toString("base64");
      }));
      for (const delta of deltas) {
        controller.enqueue(encoder.encode("<S:txdelta>" + delta + "</S:txdelta>" + parts[++index]));
      }
      if (index === files.length) controller.close();
    },
  });
  return new Response(stream, {headers:{"content-type":"text/xml; charset=utf-8"}});
}
