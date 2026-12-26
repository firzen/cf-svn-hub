import { publishHead, pathKey, publishedRepository, revisionChanges, revisionKey, writePaths } from "./repository.mjs";
import { createHash } from "node:crypto";
import { stagingLifetime } from "./cleanup.mjs";
import { decodePath, encodePath, parentPath } from "./tree.mjs";

const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const digestPattern = /^[0-9a-f]{64}$/;
const base64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const maxPayload = 16 * 1024 * 1024;
const maxManifest = 1024 * 1024;

function validProperties(props, revision = false) {
  return props === undefined || (Array.isArray(props) && props.every((property) => property &&
    typeof property.name === "string" &&
    (revision || /^[\p{L}_][\p{L}\p{N}_.:\p{M}-]*$/u.test(property.name.replace(/^svn:/, ""))) &&
    typeof property.value === "string" &&
    (property.encoding === undefined || (property.encoding === "base64" && base64.test(property.value)))));
}

async function bodyJson(request) {
  if (Number(request.headers.get("content-length")) > maxPayload) throw new RangeError();
  const reader = request.body?.getReader();
  if (!reader) throw new Error();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxPayload) {
        await reader.cancel();
        throw new RangeError();
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
  } finally { reader.releaseLock(); }
  return JSON.parse(chunks.join(""));
}

function prepare(payload, prefix) {
  const { uuid, revisions, objects = {} } = payload ?? {};
  if (!uuidPattern.test(uuid) || !Array.isArray(revisions) || revisions.length < 1 ||
      !objects || typeof objects !== "object" || Array.isArray(objects)) throw new Error();
  const content = new Map();
  function store(data, expected) {
    if (expected && content.has(expected)) return expected;
    if (typeof data !== "string" || !base64.test(data)) throw new Error();
    const bytes = Uint8Array.from(atob(data), (byte) => byte.charCodeAt(0));
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (expected && digest !== expected) throw new Error();
    if (!content.has(digest)) content.set(digest, bytes);
    return digest;
  }
  const snapshots = revisions.map(({ date, author, log, files, revprops }, revision) => {
    if ([date, author, log].some((value) => typeof value !== "string") ||
        !Array.isArray(files) || !validProperties(revprops, true)) throw new Error();
    const paths = new Map();
    for (const { name, kind = "file", object, content: inline, props, copiedFrom, created } of files) {
      if (typeof name !== "string" || decodePath(encodePath(name)) !== name || paths.has(name) ||
          !["file", "directory"].includes(kind) || (!name && kind !== "directory") ||
          !validProperties(props)) throw new Error();
      const node = { name, kind };
      if (props) node.props = props;
      if (created !== undefined) {
        if (!Number.isInteger(created) || created < 0 || created > revision) throw new Error();
        node.created = created;
      }
      if (copiedFrom) {
        if (typeof copiedFrom.name !== "string" ||
            decodePath(encodePath(copiedFrom.name)) !== copiedFrom.name ||
            !Number.isInteger(copiedFrom.created) || copiedFrom.created > revision ||
            !Number.isInteger(copiedFrom.revision) || copiedFrom.revision < 0 ||
            copiedFrom.revision >= copiedFrom.created || typeof copiedFrom.root !== "boolean") throw new Error();
        node.copiedFrom = copiedFrom;
      }
      if (kind === "file") {
        if (object !== undefined && !digestPattern.test(object)) throw new Error();
        const digest = store(object === undefined ? inline : objects[object], object);
        node.key = prefix + "/" + digest;
        node.size = content.get(digest).length;
      }
      paths.set(name, node);
    }
    for (const name of paths.keys()) {
      const parent = parentPath(name);
      if (parent && paths.get(parent)?.kind !== "directory") throw new Error();
    }
    return { date, author, log, ...(revprops && { revprops }), files: [...paths.values()] };
  });
  const manifest = { uuid, revisions: snapshots };
  if (new TextEncoder().encode(JSON.stringify(manifest)).length > maxManifest) throw new RangeError();
  return { manifest, content };
}

export async function loadSnapshots(request, storage, bucket) {
  if (await publishedRepository(storage)) return new Response("Repository already initialized", { status: 409 });
  const prefix = crypto.randomUUID();
  let prepared;
  try { prepared = prepare(await bodyJson(request), prefix); }
  catch (error) {
    return error instanceof RangeError ? new Response("Import exceeds repository limits", { status: 413 })
      : new Response("Invalid repository manifest", { status: 400 });
  }
  const seedKey = "seed:" + prefix;
  await storage.put(seedKey, { expires: Date.now() + stagingLifetime });
  for (const [digest, bytes] of prepared.content) await bucket.put(prefix + "/" + digest, bytes);
  const published = await storage.transaction(async (txn) => {
    const active = await txn.get(seedKey);
    if (!active || active.expires <= Date.now()) return false;
    const initialized = Boolean(await publishedRepository(txn));
    if (!initialized) await txn.put("manifest", prepared.manifest);
    await txn.delete(seedKey);
    return !initialized;
  });
  return new Response(null, { status: published ? 201 : 409 });
}

export async function dumpSnapshots(request, manifest, bucket) {
  if (request.method !== "GET") return new Response(null, { status: 405 });
  const url = new URL(request.url);
  const headers = { "cache-control": "no-store" };
  if (url.pathname === "/_dump") return Response.json(manifest, { headers });
  const key = url.searchParams.get("key");
  if (!key || !manifest.revisions.some(({ files }) => files.some((file) => file.key === key))) {
    return new Response(null, { status: 404, headers });
  }
  const object = await bucket.get(key);
  return new Response(object?.body ?? null, { status: object ? 200 : 503, headers });
}

const response = (code) => new Response(null, { status: code });

function validPath(name) {
  try { return typeof name === "string" && decodePath(encodePath(name)) === name; }
  catch { return false; }
}

export async function batchImport(request, storage, bucket) {
  const match = /^\/_import\/([0-9a-f-]{36})\/(start|object|batch|finish)(?:\/([0-9a-f]{64}))?$/.exec(new URL(request.url).pathname);
  if (!match || !uuidPattern.test(match[1]) || (request.method !== "PUT" && !(request.method === "HEAD" && match[2] === "object"))) return response(405);
  const [, id, action, digest] = match;
  const seedKey = "seed:" + id;
  const active = (seed) => seed && seed.expires > Date.now();
  if ((action === "object") !== Boolean(digest)) return response(400);

  if (action === "start") {
    const { uuid, fingerprint } = await bodyJson(request).catch(() => ({})) ?? {};
    if (typeof uuid !== "string" || !uuidPattern.test(uuid) ||
        typeof fingerprint !== "string" || !digestPattern.test(fingerprint)) return response(400);
    return storage.transaction(async (tx) => {
      if (await publishedRepository(tx)) return response(409);
      const current = await tx.get(seedKey);
      if (current) {
        return active(current) && current.uuid === uuid && current.fingerprint === fingerprint
          ? Response.json({ sequence: current.sequence }) : response(409);
      }
      if (await tx.get("expired-import:" + id)) return response(409);
      await tx.put(seedKey, { uuid, fingerprint, expires: Date.now() + stagingLifetime, revision: 0, sequence: 0, open: false });
      return Response.json({ sequence: 0 }, { status: 201 });
    });
  }

  const seed = await storage.get(seedKey);
  if (!active(seed)) {
    const head = await publishedRepository(storage);
    return response(action === "finish" && head?.id === id ? 204 : 404);
  }

  if (action === "object") {
    const key = id + "/" + digest;
    if (request.method === "HEAD") return response(await bucket.head(key) ? 204 : 404);
    // The import ID is never reused. If this import expires, it cannot publish a late upload.
    const reader = request.body?.getReader();
    const parts = [];
    let length = 0;
    const hash = createHash("sha256");
    if (reader) {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          length += value.length;
          if (length > maxPayload) {
            await reader.cancel();
            return response(413);
          }
          hash.update(value);
          parts.push(value);
        }
      } finally { reader.releaseLock(); }
    }
    if (hash.digest("hex") !== digest) return response(400);
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.length;
    }
    await bucket.put(key, bytes);
    return response(204);
  }

  if (action === "batch") {
    const input = await bodyJson(request).catch(() => null);
    if (!input) return response(400);
    const { sequence, revision, metadata, changes, complete } = input;
    if (!Number.isSafeInteger(sequence) || sequence < 0 || !Number.isSafeInteger(revision) ||
        revision < 0 || !Array.isArray(changes) || changes.length > 100 || typeof complete !== "boolean" ||
        (metadata !== undefined && (!metadata || !["date", "author", "log"].every((key) =>
          typeof metadata[key] === "string") || !validProperties(metadata.revprops, true)))) return response(400);
    const receipt = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const rows = [];
    const names = new Set();
    for (const change of changes) {
      if (!change || !validPath(change.name) || names.has(change.name)) return response(400);
      names.add(change.name);
      const { name, node } = change;
      if (node === null) {
        rows.push({ name, node });
        continue;
      }
      if (!node || !["file", "directory"].includes(node.kind) || (!name && node.kind !== "directory") ||
          !validProperties(node.props) || (node.created !== undefined && (!Number.isInteger(node.created) ||
            node.created < 0 || node.created > revision))) return response(400);
      const copy = node.copiedFrom;
      if (copy && (!validPath(copy.name) || !Number.isInteger(copy.created) || copy.created > revision ||
          !Number.isInteger(copy.revision) || copy.revision < 0 || copy.revision >= copy.created ||
          typeof copy.root !== "boolean")) return response(400);
      const row = { name, kind: node.kind, ...(node.props && { props: node.props }),
        ...(node.created !== undefined && { created: node.created }), ...(copy && { copiedFrom: copy }) };
      if (node.kind === "file") {
        if (typeof node.object !== "string" || !digestPattern.test(node.object)) return response(400);
        const key = id + "/" + node.object;
        const object = await bucket.head(key);
        if (!object) return response(409);
        row.key = key;
        row.size = object.size;
      }
      rows.push({ name, node: row });
    }
    return storage.transaction(async (tx) => {
      const current = await tx.get(seedKey);
      if (!active(current)) return response(404);
      if (sequence === current.sequence - 1 && current.receipt === receipt) return response(204);
      if (sequence !== current.sequence || revision !== current.revision ||
          (metadata === undefined) !== current.open) return response(409);
      const keys = rows.map(({ name }) => pathKey(id, revision, name));
      if (keys.length && (await tx.get(keys)).size) return response(409);
      if (metadata !== undefined) await tx.put(revisionKey(id, revision), metadata);
      await writePaths(tx, id, revision, rows);
      await tx.put(seedKey, { ...current, expires: Date.now() + stagingLifetime,
        revision: revision + Number(complete), open: !complete, sequence: sequence + 1, receipt });
      return response(204);
    });
  }

  const expected = await bodyJson(request).catch(() => null);
  if (seed.open || seed.revision < 1 || expected?.latest !== seed.revision - 1) return response(409);
  const head = { id, uuid: seed.uuid, latest: seed.revision - 1 };
  const tree = new Map();
  for await (const { changes } of revisionChanges(storage, head)) {
    for (const { name, node } of changes) {
      if (node) tree.set(name, node);
      else if (!tree.delete(name)) return response(400);
    }
    for (const [name, node] of tree) {
      const parent = parentPath(name);
      if ((parent && tree.get(parent)?.kind !== "directory") || (!name && node.kind !== "directory")) {
        return response(400);
      }
    }
  }
  return storage.transaction(async (tx) => {
    const existing = await publishedRepository(tx);
    if (existing) return response(existing.id === id ? 204 : 409);
    const current = await tx.get(seedKey);
    if (!active(current) || current.sequence !== seed.sequence) return response(409);
    await publishHead(tx, head, [...tree.values()]);
    await tx.delete(seedKey);
    return response(204);
  });
}
