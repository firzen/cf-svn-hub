import { bulkReport } from "./bulk.mjs";
import { Buffer } from "node:buffer";
import { fulltextDelta } from "./svndiff.mjs";
import { lockDiscovery, lockHeaders } from "./locks.mjs";
import { DOMParser } from "@xmldom/xmldom";
import { customProps, davProps, decodePath, encodePath, getNode, isDirectory, leafName, parentPath, subtree, svnProps } from "./tree.mjs";


export const escapeXml = (text) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;");
export const xml = (body, status = 200, headers = {}) =>
  new Response('<?xml version="1.0" encoding="utf-8"?>' + body, {
    status, headers: { "content-type": "text/xml; charset=utf-8", ...headers },
  });

function properties(href, node, revision, { date, author }, uuid, lock) {
  const versioned = (node.props ?? []).map(({ name, value, encoding }) => {
    const tag = name.startsWith("svn:") ? "S:" + name.slice(4) : "C:" + name;
    return `<${tag}${encoding ? ' V:encoding="base64"' : ""}>${escapeXml(value)}</${tag}>`;
  }).join("");
  return `<D:response><D:href>${escapeXml(href)}</D:href><D:propstat><D:prop>
  <D:resourcetype>${isDirectory(node) ? "<D:collection/>" : ""}</D:resourcetype>
  <D:version-name>${revision}</D:version-name><D:creationdate>${escapeXml(date)}</D:creationdate>
  <D:creator-displayname>${escapeXml(author)}</D:creator-displayname>
  <V:repository-uuid>${uuid}</V:repository-uuid>
  ${isDirectory(node) ? "" : `<D:getcontentlength>${node.size}</D:getcontentlength>`}
  ${versioned}${lockDiscovery(lock)}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
}

function propertyDelta(before, after) {
  const previous = new Map((before?.props ?? []).map((prop) => [prop.name, prop]));
  const changes = [];
  for (const prop of after.props ?? []) {
    const old = previous.get(prop.name);
    if (!old || old.value !== prop.value || old.encoding !== prop.encoding) {
      changes.push(`<S:set-prop name="${escapeXml(prop.name)}"${prop.encoding ? ' encoding="base64"' : ""}>${escapeXml(prop.value)}</S:set-prop>`);
    }
    previous.delete(prop.name);
  }
  for (const name of previous.keys()) changes.push(`<S:remove-prop name="${escapeXml(name)}"/>`);
  return changes.join("");
}

const sameNode = (before, after) => before && after &&
  isDirectory(before) === isDirectory(after) && before.created === after.created &&
  before.copiedFrom?.created === after.copiedFrom?.created;

function editorReport(before, after, anchor, baseAt, target, metadata, visit, destination, revisionRoot, transfer) {
  function children(nodes) {
    const index = new Map();
    for (const node of nodes) {
      if (!node.name) continue;
      const parent = parentPath(node.name);
      if (!index.has(parent)) index.set(parent, new Map());
      index.get(parent).set(node.name, node);
    }
    return index;
  }
  const oldChildren = children(before.files);
  const newChildren = children(after.files);
  const checkedIn = (name) => {
    const path = [destination, name.slice(anchor.length).replace(/^\//, "")].filter(Boolean).join("/");
    return `<D:checked-in><D:href>${revisionRoot}/${target}${path ? "/" + encodePath(path) : ""}</D:href></D:checked-in>`;
  };

  function editDirectory(name, old, current, added) {
    const previous = added ? new Map() : oldChildren.get(name) ?? new Map();
    const next = newChildren.get(name) ?? new Map();
    const changes = [];
    for (const [path, node] of previous) {
      if (!visit(path, next.get(path) ?? node)) continue;
      const replacement = next.get(path);
      if (!sameNode(node, replacement)) {
        changes.push(`<S:delete-entry name="${escapeXml(leafName(path))}"/>`);
      }
    }
    for (const [path, child] of next) {
      if (!visit(path, child)) continue;
      const prior = previous.get(path);
      const isNew = !sameNode(prior, child);
      const label = escapeXml(leafName(path));
      if (isDirectory(child)) {
        changes.push(editDirectory(path, isNew ? null : prior, child, isNew));
      } else if (isNew) {
        changes.push(`<S:add-file name="${label}">${checkedIn(path)}${metadata}${propertyDelta(null, child)}${transfer(child, true)}</S:add-file>`);
      } else {
        const props = propertyDelta(prior, child);
        if (props || prior.key !== child.key) {
          changes.push(`<S:open-file name="${label}" rev="${baseAt(path)}">${checkedIn(path)}${metadata}${props}${prior.key !== child.key ? transfer(child, false) : ""}</S:open-file>`);
        }
      }
    }
    const props = propertyDelta(old, current);
    if (name !== anchor && !added && !props && !changes.length) return "";
    const action = added ? "add-directory" : "open-directory";
    const attributes = name === anchor ? `rev="${baseAt(name)}"` :
      `name="${escapeXml(leafName(name))}"${added ? "" : ` rev="${baseAt(name)}"`}`;
    return `<S:${action} ${attributes}>${checkedIn(name)}${metadata}${props}${changes.join("")}</S:${action}>`;
  }
  return editDirectory(anchor, getNode(before, anchor), getNode(after, anchor), false);
}

function historicalPath(revisions, name, peg, target, stopOnCopy = false) {
  if (!getNode(revisions[peg], name)) return null;
  if (target > peg) {
    for (let revision = peg + 1; revision <= target; revision++) {
      const current = getNode(revisions[revision], name);
      if (!sameNode(getNode(revisions[revision - 1], name), current)) return null;
    }
  } else {
    for (let revision = peg; revision > target; revision--) {
      const current = getNode(revisions[revision], name);
      if (current.copiedFrom?.created === revision) {
        if (stopOnCopy || target > current.copiedFrom.revision) return null;
        name = current.copiedFrom.name;
        revision = current.copiedFrom.revision + 1;
      } else if (!sameNode(getNode(revisions[revision - 1], name), current)) {
        return null;
      }
    }
  }
  return name;
}

function reportPath(resource, relative, root) {
  const match = /^\/!svn\/rvr\/(\d+)(?:\/(.*))?$/.exec(resource.slice(root.length));
  if (!match) throw new Error("Unsupported report resource");
  return { peg: Number(match[1]), name: decodePath([match[2], relative].filter(Boolean).join("/")) };
}

async function report(request, path, { uuid, revisions }, getFile, root, access) {
  const me = root + "/!svn/me";
  const body = await request.text();
  if (path === me && body.startsWith("<S:update-report")) {
    let anchor, target, before, baseAt, visit, destination, after, bulk;
    try {
      if (/<!DOCTYPE/i.test(body)) throw new Error();
      const request = new DOMParser({ onError: () => { throw new Error(); } })
        .parseFromString(body, "text/xml").documentElement;
      const elements = Array.from(request.childNodes).filter((node) => node.namespaceURI === "svn:");
      const text = (name) => elements.find((node) => node.localName === name)?.textContent;
      bulk = request.getAttribute("send-all") === "true" && text("text-deltas") !== "no";
      target = text("target-revision");
      const source = text("src-path");
      if (source !== root && !source?.startsWith(root + "/")) throw new Error();
      anchor = decodePath(source.slice(root.length).replace(/^\//, ""));
      const switchTo = text("dst-path");
      const destinationPath = switchTo ? new URL(switchTo, request.url).pathname : source;
      if (destinationPath !== root && !destinationPath.startsWith(root + "/")) throw new Error();
      destination = decodePath(destinationPath.slice(root.length).replace(/^\//, ""));
      if (!access.read(anchor) || !access.read(destination)) return new Response(null, { status: 403 });
      const depth = text("depth");
      const depths = ["unknown", "empty", "files", "immediates", "infinity"];
      if (!revisions[target] || !isDirectory(getNode(revisions[target], destination)) ||
          !depths.includes(depth) || elements.some((node) =>
            node.localName === "update-target")) throw new Error();

      const entries = elements.filter((node) => ["entry", "missing"].includes(node.localName))
        .map((node) => {
          const relative = decodePath(encodePath(node.textContent));
          const path = [anchor, relative].filter(Boolean).join("/");
          const missing = node.localName === "missing";
          const revision = node.getAttribute("rev");
          const depth = node.getAttribute("depth") || "infinity";
          if (!missing && (!revisions[revision] || node.getAttribute("linkpath") ||
              !depths.includes(depth))) throw new Error();
          return { path, missing, revision, depth, empty: node.getAttribute("start-empty") === "true" };
        }).sort((left, right) => left.path.length - right.path.length);
      if (!entries.length || entries[0].path !== anchor || entries[0].missing) throw new Error();
      const includes = (name, node, parent, depth) => {
        if (depth === "infinity" || depth === "unknown" || name === parent) return true;
        const relative = parent ? name.slice(parent.length + 1) : name;
        if (relative.includes("/")) return false;
        return depth === "immediates" || (depth === "files" && !isDirectory(node));
      };
      const entryFor = (name) => entries.findLast(({ path }) =>
        !path || name === path || name.startsWith(path + "/"));
      visit = (name, node) => {
        if (depth !== "unknown") return includes(name, node, anchor, depth);
        const entry = entryFor(name);
        return entry.missing ? includes(name, node, anchor, entries[0].depth)
          : includes(name, node, entry.path, entry.depth);
      };
      const nodes = new Map();
      for (const { path, missing, revision, empty, depth } of entries) {
        for (const name of nodes.keys()) {
          if (!path || name === path || name.startsWith(path + "/")) nodes.delete(name);
        }
        if (missing) continue;
        const snapshot = revisions[revision];
        const node = getNode(snapshot, path);
        if (!node && !empty) throw new Error();
        if (node && !empty) nodes.set(path, node);
        else if (node && isDirectory(node)) nodes.set(path, { name: path, kind: "directory" });
        if (!empty) {
          const selected = path ? subtree(snapshot.files, path) : snapshot.files;
          for (const child of selected) {
            if (includes(child.name, child, path, depth)) nodes.set(child.name, child);
          }
        }
      }
      before = { files: Array.from(nodes.values()) };
      after = revisions[target];
      if (destination !== anchor) {
        const descendants = destination ? subtree(after.files, destination) : after.files;
        const translated = descendants.map((node) => ({ ...node, name:
          [anchor, node.name.slice(destination.length).replace(/^\//, "")].filter(Boolean).join("/") }));
        if (!translated.some((node) => node.name === anchor)) translated.push({ name: anchor, kind: "directory" });
        after = { ...after, files: translated };
      }
      baseAt = (name) => entries.findLast(({ path, missing }) =>
        !missing && (!path || name === path || name.startsWith(path + "/"))).revision;
    } catch { return new Response("Unsupported update shape", { status: 501 }); }
    const { date, author } = revisions[target];
    const metadata = `<S:set-prop name="svn:entry:committed-rev">${target}</S:set-prop>
      <S:set-prop name="svn:entry:committed-date">${escapeXml(date)}</S:set-prop>
      <S:set-prop name="svn:entry:last-author">${escapeXml(author)}</S:set-prop>
      <S:set-prop name="svn:entry:uuid">${uuid}</S:set-prop>`;
    const files = [];
    const render = () => editorReport(before, after, anchor, baseAt, target, metadata, visit, destination,
      root + "/!svn/rvr", (node, added) => {
        if (!bulk) return added ? "" : "<S:fetch-file/>";
        files.push(node);
        return "\0";
      });
    let changes = render();
    // Large responses use the standard separate GET path, still with inline properties.
    if (bulk && (files.length > 1000 || files.some(node => node.size > 256 * 1024))) {
      bulk = false;
      changes = render();
    }
    const editor = `<S:update-report xmlns:S="svn:" xmlns:D="DAV:" inline-props="true"${bulk ? ' send-all="true"' : ""}>
      <S:target-revision rev="${target}"/>${changes}</S:update-report>`;
    return bulk && files.length ? bulkReport(editor, files, getFile) : xml(editor);
  }

  if (body.startsWith("<S:get-locations")) {
    const relative = body.match(/<S:path>([^<]*)<\/S:path>/)?.[1];
    const peg = Number(body.match(/<S:peg-revision>(\d+)<\/S:peg-revision>/)?.[1]);
    if (relative === undefined || !revisions[peg]) return new Response(null, { status: 501 });
    let name;
    try { ({ name } = reportPath(path, relative, root)); }
    catch { return new Response(null, { status: 400 }); }
    const locations = [];
    for (const match of body.matchAll(/<S:location-revision>(\d+)<\/S:location-revision>/g)) {
      const revision = Number(match[1]);
      if (!revisions[revision]) continue;
      const location = historicalPath(revisions, name, peg, revision);
      if (location !== null) locations.push(`<S:location rev="${revision}" path="/${escapeXml(location)}"/>`);
    }
    return xml(`<S:get-locations-report xmlns:S="svn:">${locations.join("")}</S:get-locations-report>`);
  }

  if (access.restricted) return new Response(null, { status: 403 });

  if (body.startsWith("<S:file-revs-report")) {
    let name, peg, start, end;
    try {
      if (/<!DOCTYPE/i.test(body)) throw new Error();
      const request = new DOMParser({ onError: () => { throw new Error(); } })
        .parseFromString(body, "text/xml");
      const text = (tag) => request.getElementsByTagNameNS("svn:", tag)[0]?.textContent;
      if (text("include-merged-revisions") !== undefined) return new Response(null, { status: 501 });
      ({ name, peg } = reportPath(path, encodePath(text("path") ?? ""), root));
      start = Number(text("start-revision"));
      end = Number(text("end-revision"));
      if (!revisions[start] || !revisions[end] || start > end || !revisions[peg]) throw new Error();
    } catch { return new Response(null, { status: 400 }); }
    const changes = [];
    let prior;
    for (let revision = 1; revision <= end; revision++) {
      const location = historicalPath(revisions, name, peg, revision);
      const node = location === null ? null : getNode(revisions[revision], location);
      if (!node || isDirectory(node) || JSON.stringify(node) === JSON.stringify(prior)) continue;
      if (revision <= start) changes.length = 0;
      changes.push({ revision, node });
      prior = node;
    }
    const items = [];
    let bytes = 0;
    for (const { revision, node } of changes) {
      const { author, date, log } = revisions[revision];
      bytes += node.size;
      if (bytes > 8 * 1024 * 1024) return new Response(null, { status: 413 });
      const object = await getFile(node.key);
      if (!object) return new Response(null, { status: 503 });
      const delta = Buffer.from(fulltextDelta(new Uint8Array(await object.arrayBuffer()))).toString("base64");
      items.push(`<S:file-rev path="/${escapeXml(node.name)}" rev="${revision}">
        <S:rev-prop name="svn:author">${escapeXml(author)}</S:rev-prop>
        <S:rev-prop name="svn:date">${escapeXml(date)}</S:rev-prop>
        <S:rev-prop name="svn:log">${escapeXml(log)}</S:rev-prop>
        <S:txdelta>${delta}</S:txdelta></S:file-rev>`);
    }
    return xml(`<S:file-revs-report xmlns:S="svn:">${items.join("")}</S:file-revs-report>`);
  }

  if (body.startsWith("<S:log-report")) {
    const paths = [...body.matchAll(/<S:path>([^<]*)<\/S:path>/g)];
    const start = Number(body.match(/<S:start-revision>(\d+)<\/S:start-revision>/)?.[1]);
    const end = Number(body.match(/<S:end-revision>(\d+)<\/S:end-revision>/)?.[1]);
    if (paths.length === 1 && revisions[start] && revisions[end]) {
      let name, peg;
      try { ({ name, peg } = reportPath(path, paths[0][1], root)); }
      catch { return new Response(null, { status: 400 }); }
      const items = [];
      const verbose = /<S:discover-changed-paths\s*\/>/.test(body);
      const stopOnCopy = /<S:strict-node-history\s*\/>/.test(body);
      const limit = Number(body.match(/<S:limit>(\d+)<\/S:limit>/)?.[1]);
      const step = start > end ? -1 : 1;
      for (let revision = Math.max(1, start); revision >= 1 && (step < 0 ? revision >= end : revision <= end); revision += step) {
        if (limit && items.length >= limit) break;
        const location = name ? historicalPath(revisions, name, peg, revision, stopOnCopy) : "";
        if (location === null) continue;
        const { date, author, log } = revisions[revision];
        const changes = [];
        if (location || verbose) {
          const { files } = revisions[revision];
          const before = new Map(revisions[revision - 1].files.map((node) => [node.name, node]));
          for (const node of files) {
            const old = before.get(node.name);
            if (!old || JSON.stringify(old) !== JSON.stringify(node)) {
              const copy = node.copiedFrom?.created === revision && node.copiedFrom.root && node.copiedFrom;
              const attrs = copy ? ` copyfrom-path="/${escapeXml(copy.name)}" copyfrom-rev="${copy.revision}"` : "";
              changes.push({ path: node.name, xml: `<S:${old ? "modified" : "added"}-path${attrs}>/${escapeXml(node.name)}</S:${old ? "modified" : "added"}-path>` });
            }
            before.delete(node.name);
          }
          for (const name of before.keys()) {
            changes.push({ path: name, xml: `<S:deleted-path>/${escapeXml(name)}</S:deleted-path>` });
          }
          if (location && !changes.some(({ path }) => path === location || path.startsWith(location + "/"))) continue;
        }
        items.push(`<S:log-item><D:version-name>${revision}</D:version-name>
          <D:creator-displayname>${escapeXml(author)}</D:creator-displayname>
          <S:date>${escapeXml(date)}</S:date><D:comment>${escapeXml(log)}</D:comment>
          ${verbose ? changes.map((change) => change.xml).join("") : ""}</S:log-item>`);
      }
      return xml(`<S:log-report xmlns:S="svn:" xmlns:D="DAV:">${items.join("")}</S:log-report>`);
    }
  }
  return new Response("Unsupported report", { status: 501 });
}

export function repositoryOptions(root, uuid, youngest) {
  return xml('<D:options-response xmlns:D="DAV:"/>', 200, {
    DAV: "1, 2, version-control",
    "SVN-Repository-Root": root, "SVN-Repository-UUID": uuid,
    "SVN-Youngest-Rev": String(youngest), "SVN-Me-Resource": root + "/!svn/me",
    "SVN-Rev-Root-Stub": root + "/!svn/rvr", "SVN-Rev-Stub": root + "/!svn/rev",
    "SVN-Allow-Bulk-Updates": "Prefer",
    "SVN-Txn-Stub": root + "/!svn/txn", "SVN-Txn-Root-Stub": root + "/!svn/txr",
    "SVN-Supported-Posts": "create-txn",
  });
}

export async function readRepository(request, manifest, getFile, getLock, root, access) {
  const path = new URL(request.url).pathname;
  const { uuid, revisions } = manifest;
  const youngest = revisions.length - 1;
  const me = root + "/!svn/me";
  const relative = path.slice(root.length);
  const versioned = /^\/!svn\/rvr\/(\d+)(?:\/(.+?))?\/?$/.exec(relative);
  const publicPath = /^(?:\/((?![!]svn(?:\/|$)).+?))?\/?$/.exec(relative);
  const revision = versioned ? Number(versioned[1]) : youngest;
  const snapshot = (versioned || publicPath) && revisions[revision];
  let name;
  try { name = decodePath(versioned?.[2] ?? publicPath?.[1] ?? ""); }
  catch { return new Response(null, { status: 400 }); }
  if (!access.read(name)) return new Response(null, { status: 403 });
  const node = snapshot && getNode(snapshot, name);
  const exists = Boolean(node);

  if (request.method === "OPTIONS" && (exists || publicPath)) {
    return repositoryOptions(root, uuid, youngest);
  }
  if (request.method === "PROPFIND" && exists) {
    const directory = isDirectory(node);
    const lock = publicPath && !directory ? await getLock(name) : null;
    const href = directory ? path.replace(/\/$/, "") + "/" : path;
    const children = directory && request.headers.get("depth") === "1"
      ? snapshot.files.filter((child) => child.name && parentPath(child.name) === name).map((child) =>
        properties(href + encodePath(leafName(child.name)) + (isDirectory(child) ? "/" : ""), child, revision, snapshot, uuid)).join("") : "";
    return xml(`<D:multistatus xmlns:D="DAV:" xmlns:V="${davProps}" xmlns:S="${svnProps}" xmlns:C="${customProps}">${properties(href, node, revision, snapshot, uuid, lock)}${children}</D:multistatus>`, 207, lockHeaders(lock));
  }
  if (request.method === "REPORT" && (exists || path === me)) return report(request, path, manifest, getFile, root, access);
  if (request.method === "HEAD") {
    return new Response(null, { status: exists ? 200 : 404 });
  }
  if (request.method === "GET" && node && !isDirectory(node)) {
    const object = await getFile(node.key);
    return object ? new Response(object.body, { headers: { "content-type": "application/octet-stream" } })
      : new Response("Missing repository object", { status: 503 });
  }
  return new Response(null, { status: exists || path === me ? 405 : 404 });
}
