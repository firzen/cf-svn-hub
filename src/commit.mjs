import { publishHead, readManifest, writeRevision } from "./repository.mjs";
import { DOMParser } from "@xmldom/xmldom";
import { customProps, davProps, decodePath, getNode, isDirectory, parentPath, subtree, svnProps } from "./tree.mjs";
import { stagingLifetime } from "./cleanup.mjs";
import { createHash } from "node:crypto";
import { applyDelta, maxFileSize } from "./svndiff.mjs";
import { escapeXml, xml } from "./read-only.mjs";

const status = (code) => new Response(null, { status: code });

function conflict() {
  return xml('<D:error xmlns:D="DAV:" xmlns:S="svn:" xmlns:M="http://apache.org/dav/xmlns"><S:error/><M:human-readable errcode="160028">File is out of date</M:human-readable></D:error>', 409);
}

function mergeResponse(file, root) {
  return xml(`<D:merge-response xmlns:D="DAV:"><D:updated-set><D:response>
  <D:href>${root}</D:href><D:propstat><D:prop><D:resourcetype><D:baseline/></D:resourcetype>
  <D:version-name>${file.revision}</D:version-name><D:creationdate>${escapeXml(file.date)}</D:creationdate>
  <D:creator-displayname>${escapeXml(file.author)}</D:creator-displayname>
  </D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:updated-set></D:merge-response>`);
}

const checksum = (bytes) => createHash("md5").update(bytes).digest("hex");

async function publish(storage, key, author, tokens, keepLocks, root, access, cached) {
  return storage.transaction(async (tx) => {
    const pending = await tx.get(key);
    if (!pending || pending.owner !== author || pending.expires <= Date.now()) return status(404);
    if (pending.result) return mergeResponse(pending.result, root);
    if (pending.log === undefined || !pending.changes.length) return status(409);
    const head = await tx.get("repository");
    const manifest = await readManifest(tx, head, cached);
    const files = new Map(manifest.revisions.at(-1).files.map((file) => [file.name, file]));
    for (const { name, file } of pending.changes) {
      if (!access.write(name) || (!file && subtree([...files.values()], name).some((node) => !access.write(node.name)))) {
        return status(403);
      }
      const copy = file?.copiedFrom;
      if (copy && !getNode(manifest.revisions.at(-1), name) && !access.read(copy.name)) return status(403);
    }
    const lockKeys = [...new Set(pending.changes.flatMap(({ name, file }) =>
      file ? ["lock:" + name] : subtree([...files.values()], name).map((node) => "lock:" + node.name)))];
    const dropped = [];
    for (let offset = 0; offset < lockKeys.length; offset += 128) {
      const locks = await tx.get(lockKeys.slice(offset, offset + 128));
      for (const [key, lock] of locks) {
        if (lock.username !== author || !tokens.has(lock.token)) return status(423);
        const name = key.slice(5);
        if (!keepLocks || pending.changes.some((change) => !change.file &&
            (name === change.name || name.startsWith(change.name + "/")))) dropped.push(key);
      }
    }
    const touched = new Set();
    for (const { name, base, baseRevision, file } of pending.changes) {
      touched.add(name);
      const current = manifest.revisions.at(-1);
      const later = manifest.revisions.slice(baseRevision + 1);
      if (later.some((revision) => (JSON.stringify(getNode(revision, name)) ?? null) !== base)) return conflict();
      if (!file && isDirectory(getNode(current, name))) {
        const original = JSON.stringify(subtree(manifest.revisions[baseRevision].files, name));
        if (later.some((revision) => JSON.stringify(subtree(revision.files, name)) !== original)) return conflict();
        for (const node of subtree([...files.values()], name)) {
          touched.add(node.name);
          files.delete(node.name);
        }
      } else if (file) {
        const node = file.copiedFrom && !getNode(manifest.revisions[baseRevision], name)
          ? { ...file, copiedFrom: { ...file.copiedFrom, created: manifest.revisions.length } } : file;
        files.set(name, node);
      }
      else files.delete(name);
    }
    for (const node of files.values()) {
      const parent = parentPath(node.name);
      if (parent && !isDirectory(files.get(parent))) return conflict();
    }
    const result = { revision: manifest.revisions.length, date: new Date().toISOString(), author };
    const changes = [];
    for (const name of touched) {
      const node = files.get(name);
      const old = getNode(manifest.revisions.at(-1), name);
      if (JSON.stringify(old) !== JSON.stringify(node)) changes.push({name, node:node ?? null});
    }
    await writeRevision(tx, head.id, result.revision, { date:result.date, author, log:pending.log }, changes);
    await publishHead(tx, { ...head, latest:result.revision }, [...files.values()]);
    for (let offset = 0; offset < dropped.length; offset += 128) await tx.delete(dropped.slice(offset, offset + 128));
    await tx.put(key, { owner: author, expires: pending.expires, result });
    return mergeResponse(result, root);
  });
}

async function readPropertyPatch(request) {
  const body = await request.text();
  if (body.length > 65536 || /<!DOCTYPE/i.test(body)) throw new Error("Invalid property request");
  // SVN prefixes custom property names with C:, including names that themselves contain colons.
  const aliases = new Map();
  const names = new Map();
  let prefix = "_cf_svn_property_";
  while (body.includes(prefix)) prefix += "_";
  const normalized = body.replace(/(<\/?C:)([^\s/>]+:[^\s/>]+)(?=[\s/>])/g, (_, tag, name) => {
    if (!names.has(name)) {
      const alias = prefix + names.size;
      names.set(name, alias);
      aliases.set(alias, name);
    }
    return tag + names.get(name);
  });
  const document = new DOMParser({ onError: () => { throw new Error("Invalid XML"); } })
    .parseFromString(normalized, "text/xml");
  const root = document.documentElement;
  const elements = (node) => Array.from(node.childNodes).filter((child) => child.nodeType === 1);
  if (root.namespaceURI !== "DAV:" || root.localName !== "propertyupdate") throw new Error();
  const updates = [];
  for (const operation of elements(root)) {
    const [container, ...extra] = elements(operation);
    if (operation.namespaceURI !== "DAV:" || !["set", "remove"].includes(operation.localName) ||
        extra.length || container?.namespaceURI !== "DAV:" || container.localName !== "prop") throw new Error();
    for (const property of elements(container)) {
      if (![svnProps, customProps].includes(property.namespaceURI) || elements(property).length) throw new Error();
      const svn = property.namespaceURI === svnProps;
      const local = aliases.get(property.localName) ?? property.localName;
      if (!/^[\p{L}_][\p{L}\p{N}_.:\p{M}-]*$/u.test(local)) throw new Error();
      const name = (svn ? "svn:" : "") + local;
      const encoding = property.getAttributeNS(davProps, "encoding");
      if (encoding && encoding !== "base64") throw new Error();
      updates.push({ name, tag: (svn ? "S:" : "C:") + local,
        remove: operation.localName === "remove", value: property.textContent, ...(encoding && { encoding }) });
    }
  }
  if (!updates.length) throw new Error();
  return updates;
}

function patchResponse(path, updates) {
  return xml(`<D:multistatus xmlns:D="DAV:" xmlns:S="${svnProps}" xmlns:C="${customProps}">
    <D:response><D:href>${escapeXml(path)}</D:href><D:propstat><D:prop>
    ${updates.map(({ tag }) => `<${tag}/>`).join("")}</D:prop>
    <D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`, 207);
}

export async function writeRepository(request, manifest, storage, bucket, author, root, access) {
  const me = root + "/!svn/me";
  const { pathname } = new URL(request.url);
  const method = request.method;
  if (method === "POST" && pathname === me) {
    if (!/^\(\s*create-txn\s*\)$/.test((await request.text()).trim())) return status(400);
    const id = crypto.randomUUID();
    await storage.put("txn:" + id, { owner: author, changes: [], baseRevision: manifest.revisions.length - 1, expires: Date.now() + stagingLifetime });
    return new Response(null, { status: 201, headers: { "SVN-Txn-Name": id } });
  }
  if (method === "MERGE" && (pathname === root || (pathname.startsWith(root + "/") && !pathname.startsWith(root + "/!svn")))) {
    const body = await request.text();
    const href = body.match(/<(?:\w+:)?href>([^<]+)<\/(?:\w+:)?href>/)?.[1];
    let id;
    try {
      const source = new URL(href, request.url);
      if (source.origin === new URL(request.url).origin && source.pathname.startsWith(root + "/!svn/txn/")) {
        id = /^\/!svn\/txn\/([0-9a-f-]{36})$/.exec(source.pathname.slice(root.length))?.[1];
      }
    } catch { return status(400); }
    const tokens = new Set(Array.from(body.matchAll(/<(?:\w+:)?lock-token>([^<]+)<\/(?:\w+:)?lock-token>/g), (match) => match[1]));
    const options = request.headers.get("X-SVN-Options")?.split(/[,\s]+/) ?? [];
    return id ? publish(storage, "txn:" + id, author, tokens, !options.includes("release-locks"), root, access, manifest) : status(400);
  }

  if (method === "COPY") {
    const source = /^\/!svn\/rvr\/(\d+)\/(.+?)\/?$/.exec(pathname.slice(root.length));
    let destination, from, to;
    try {
      destination = new URL(request.headers.get("Destination"), request.url);
      const match = destination.pathname.startsWith(root + "/") &&
        /^\/!svn\/txr\/([0-9a-f-]{36})\/(.+?)\/?$/.exec(destination.pathname.slice(root.length));
      if (!source || !match || destination.origin !== new URL(request.url).origin) return status(400);
      from = decodePath(source[2]);
      to = decodePath(match[2]);
      const revision = Number(source[1]);
      const snapshot = manifest.revisions[revision];
      if (!snapshot || !getNode(snapshot, from)) return status(404);
      const nodes = subtree(snapshot.files, from);
      if (nodes.some((node) => !access.read(node.name) || !access.write(to + node.name.slice(from.length)))) {
        return status(403);
      }
      const key = "txn:" + match[1];
      return storage.transaction(async (tx) => {
        const pending = await tx.get(key);
        if (!pending || pending.owner !== author || pending.result || pending.expires <= Date.now()) return status(404);
        const base = manifest.revisions[pending.baseRevision];
        if (getNode(base, to) || pending.changes.some((change) => change.name === to ||
            change.name.startsWith(to + "/"))) return conflict();
        for (const node of nodes) {
          const name = to + node.name.slice(from.length);
          pending.changes.push({ name, base: null, baseRevision: pending.baseRevision,
            file: { ...node, name, copiedFrom: { name: node.name, revision, root: node.name === from } } });
        }
        await tx.put(key, pending);
        return status(201);
      });
    } catch { return status(400); }
  }

  const match = /^\/!svn\/(txn|txr)\/([0-9a-f-]{36})(?:\/(.+?))?\/?$/.exec(pathname.slice(root.length));
  if (!match) return status(405);
  const [, kind, id, encoded] = match;
  const key = "txn:" + id;
  const pending = await storage.get(key);
  if (!pending || pending.owner !== author || pending.expires <= Date.now() || pending.result) return status(404);

  if (kind === "txn" && !encoded) {
    if (method === "DELETE") {
      await storage.transaction(async (tx) => {
        if (!(await tx.get(key))?.result) await tx.delete(key);
      });
      return status(204);
    }
    if (method !== "PROPPATCH") return status(405);
    let updates;
    try { updates = await readPropertyPatch(request); } catch { return status(400); }
    const [log] = updates;
    if (updates.length !== 1 || log.name !== "svn:log" || log.remove || log.encoding) return status(501);
    return storage.transaction(async (tx) => {
      const current = await tx.get(key);
      if (!current || current.result || current.expires <= Date.now()) return status(409);
      current.log = log.value;
      await tx.put(key, current);
      return patchResponse(pathname, updates);
    });
  }

  if (kind !== "txr" || !["PUT", "DELETE", "MKCOL", "PROPPATCH"].includes(method)) return status(501);
  let name;
  try { name = decodePath(encoded); } catch { return status(400); }
  if (!access.write(name)) return status(403);
  if (!name && method !== "PROPPATCH") return status(405);

  const version = request.headers.get("X-SVN-Version-Name");
  if (version !== null && !/^\d+$/.test(version)) return conflict();
  const previous = pending.changes.find((change) => change.name === name);
  const baseRevision = version === null ? previous?.baseRevision ?? pending.baseRevision : Number(version);
  const baseSnapshot = manifest.revisions[baseRevision];
  if (!baseSnapshot) return conflict();
  const base = getNode(baseSnapshot, name);
  if (previous && baseRevision !== previous.baseRevision && !previous.file?.copiedFrom) return conflict();
  const contentBase = previous?.file?.copiedFrom ? previous.file : base;
  if (method === "MKCOL" && (base || version !== null)) return conflict();
  if (method === "PUT" && (isDirectory(contentBase) || (!previous?.file?.copiedFrom && Boolean(base) !== (version !== null)))) return conflict();
  if (method === "DELETE" && (!base || version === null || previous)) return conflict();
  if (method === "PROPPATCH" && !(previous ? previous.file : base)) return status(404);

  let file = method === "MKCOL" ? { name, kind: "directory" } : null;
  let updates;
  if (method === "PUT") {
    if (Number(request.headers.get("content-length")) > 2 * maxFileSize ||
        (contentBase?.size ?? 0) > maxFileSize) return status(413);
    const body = new Uint8Array(await request.arrayBuffer());
    if (body.length > 2 * maxFileSize) return status(413);
    const baseObject = contentBase ? await bucket.get(contentBase.key) : null;
    if (contentBase && !baseObject) return status(503);
    const original = baseObject ? new Uint8Array(await baseObject.arrayBuffer()) : new Uint8Array();
    const expectedBase = request.headers.get("X-SVN-Base-Fulltext-MD5");
    if (expectedBase && checksum(original) !== expectedBase) return conflict();
    let bytes;
    const type = request.headers.get("content-type");
    try {
      if (type === "application/vnd.svn-svndiff") bytes = applyDelta(body, original);
      else if (type === "text/plain") bytes = body;
      else return status(415);
    } catch { return status(400); }
    if (bytes.length > maxFileSize) return status(413);
    const expected = request.headers.get("X-SVN-Result-Fulltext-MD5");
    if (expected && checksum(bytes) !== expected) return status(400);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const repeat = previous?.file?.key.endsWith("/" + digest);
    const unchanged = contentBase?.key?.endsWith("/" + digest);
    const objectKey = unchanged ? contentBase.key : repeat ? previous.file.key : `revisions/${crypto.randomUUID()}/${digest}`;
    if (!repeat && !unchanged) {
      const reserved = await storage.transaction(async (tx) => {
        const current = await tx.get(key);
        if (!current || current.result || current.expires <= Date.now()) return false;
        current.uploads = [...(current.uploads ?? []), objectKey];
        await tx.put(key, current);
        return true;
      });
      if (!reserved) return status(409);
      await bucket.put(objectKey, bytes);
    }
    file = { ...(previous?.file ?? base), name, key: objectKey, size: bytes.length };
  } else if (method === "PROPPATCH") {
    try { updates = await readPropertyPatch(request); } catch { return status(400); }
    file = { ...(previous?.file ?? base) };
    const props = new Map((file.props ?? []).map((property) => [property.name, property]));
    for (const { tag, remove, ...property } of updates) {
      if (remove) props.delete(property.name);
      else props.set(property.name, property);
    }
    file.props = Array.from(props.values()).sort((left, right) => left.name.localeCompare(right.name));
  }

  return storage.transaction(async (tx) => {
    const current = await tx.get(key);
    if (!current || current.result || current.expires <= Date.now()) return status(409);
    const index = current.changes.findIndex((change) => change.name === name);
    if (JSON.stringify(current.changes[index]) !== JSON.stringify(previous)) return conflict();
    const change = { name, base: previous ? previous.base : JSON.stringify(base) ?? null, baseRevision: previous?.baseRevision ?? baseRevision, file };
    if (index === -1) current.changes.push(change);
    else current.changes[index] = change;
    await tx.put(key, current);
    if (updates) return patchResponse(pathname, updates);
    return status(method === "MKCOL" || (method === "PUT" && !contentBase) ? 201 : 204);
  });
}
