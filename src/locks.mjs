import { publishedRepository, readManifest } from "./repository.mjs";
import { DOMParser } from "@xmldom/xmldom";
import { escapeXml, xml } from "./read-only.mjs";
import { decodePath, getNode, isDirectory } from "./tree.mjs";

export function lockDiscovery(lock) {
  return `<D:lockdiscovery>${lock ? `<D:activelock><D:locktype><D:write/></D:locktype>
    <D:lockscope><D:exclusive/></D:lockscope><D:depth>0</D:depth>
    <D:owner>${escapeXml(lock.comment)}</D:owner><D:timeout>Infinite</D:timeout>
    <D:locktoken><D:href>${lock.token}</D:href></D:locktoken></D:activelock>` : ""}</D:lockdiscovery>`;
}

export async function changeLock(request, storage, username, role, root, access, cached) {
  const path = new URL(request.url).pathname;
  if (!path.startsWith(root + "/")) return new Response(null, { status: 405 });
  let name;
  let comment = "";
  try {
    name = decodePath(path.slice(root.length + 1));
    if (request.method === "LOCK") {
      const body = await request.text();
      if (body.length > 65536 || /<!DOCTYPE/i.test(body)) throw new Error();
      const document = new DOMParser({ onError: () => { throw new Error(); } }).parseFromString(body, "text/xml");
      if (document.documentElement.namespaceURI !== "DAV:" ||
          document.documentElement.localName !== "lockinfo") throw new Error();
      comment = document.getElementsByTagNameNS("DAV:", "owner")[0]?.textContent ?? "";
    }
  } catch { return new Response(null, { status: 400 }); }
  if (!access.write(name)) return new Response(null, { status: 403 });
  return storage.transaction(async (tx) => {
    const key = "lock:" + name;
    const existing = await tx.get(key);
    const options = request.headers.get("X-SVN-Options")?.split(/[,\s]+/) ?? [];
    if (request.method === "UNLOCK") {
      if (!existing) return new Response(null, { status: 404 });
      const token = request.headers.get("Lock-Token")?.replace(/^<|>$/g, "");
      if (!(role === "admin" && options.includes("lock-break")) &&
          (existing.username !== username || existing.token !== token)) return new Response(null, { status: 403 });
      await tx.delete(key);
      return new Response(null, { status: 204 });
    }
    const manifest = await readManifest(tx, await publishedRepository(tx), cached);
    const file = getNode(manifest.revisions.at(-1), name);
    if (!file || isDirectory(file)) return new Response(null, { status: 404 });
    const base = request.headers.get("X-SVN-Version-Name");
    if (base !== null && (!manifest.revisions[base] ||
        JSON.stringify(getNode(manifest.revisions[base], name)) !== JSON.stringify(file))) {
      return new Response(null, { status: 409 });
    }
    if (existing && !(role === "admin" && options.includes("lock-steal"))) return new Response(null, { status: 423 });
    const lock = { username, comment, date: new Date().toISOString(), token: "opaquelocktoken:" + crypto.randomUUID() };
    await tx.put(key, lock);
    return xml(`<D:prop xmlns:D="DAV:">${lockDiscovery(lock)}</D:prop>`, 200, lockHeaders(lock));
  });
}

export function lockHeaders(lock) {
  return lock ? {
    "Lock-Token": "<" + lock.token + ">",
    "X-SVN-Lock-Owner": lock.username,
    "X-SVN-Creation-Date": lock.date,
  } : {};
}
