import adminLanguages from "./admin/i18n.js?raw";
import { browseRepository } from "./browse.mjs";
import { encodePath, decodePath, leafName } from "./tree.mjs";
import { Buffer } from "node:buffer";
import { Management, managedEnvironment, panelHeaders, adminJson } from "./management.mjs";
import adminPage from "./admin/index.html?raw";
import fileBrowser from "./admin/files.js?raw";
import adminScript from "./admin/ui.js?raw";
import adminStyles from "./admin/ui.css?raw";
import policy from "./admin/policy.js?raw";
import { permissions, repositoryBucket, repositoryRoute, visibleManifest } from "./access.mjs";
import { DurableObject } from "cloudflare:workers";
import { authenticate } from "./auth.mjs";
import { cleanupRepository, repositoryKey } from "./cleanup.mjs";
import { migrateLegacy, publishedRepository, readManifest, writeRevision } from "./repository.mjs";
import { batchImport, dumpSnapshots, loadSnapshots } from "./snapshots.mjs";
import { changeLock } from "./locks.mjs";
import { writeRepository } from "./commit.mjs";
import { readRepository } from "./read-only.mjs";

export { Management };

function forward(namespace, route, request, member, rules, storageId = route.name) {
  const headers = new Headers(request.headers);
  headers.delete("authorization");
  headers.set("X-CF-SVN-Context", Buffer.from(JSON.stringify({ member, rules, storageId })).toString("base64"));
  return namespace.get(namespace.idFromName(storageId)).fetch(new Request(request, { headers }));
}

export default {
  async fetch(request, env, ctx) {
    const { pathname, origin } = new URL(request.url);
    const namespace = ctx.exports.Repository;
    const management = ctx.exports.Management.getByName("organization");
    const assets = { "/admin/i18n.js":adminLanguages, "/admin/files.js":fileBrowser, "/admin/policy.js":policy, "/admin/ui.js":adminScript, "/admin/ui.css":adminStyles };
    if (Object.hasOwn(assets,pathname)) {
      if (request.method !== "GET") return new Response(null, { status: 405 });
      const js = pathname.endsWith(".js");
      return new Response(assets[pathname], { headers: {
        ...panelHeaders, "content-type": js ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8",
      } });
    }
    if (pathname === "/admin" || /^\/admin\/(?:repositories(?:\/.*)?|members|trash)?$/.test(pathname)) {
      if (request.method !== "GET") return new Response(null, { status: 405 });
      const authorized = await management.fetch(request);
      if (!authorized.ok) return authorized;
      return new Response(adminPage, { headers: { ...panelHeaders, "content-type": "text/html; charset=utf-8" } });
    }
    if (pathname.startsWith("/admin/api/")) {
      const result = await management.fetch(request);
      if (request.method === "DELETE" && /^\/admin\/api\/repositories\/[a-z0-9-]+\/purge$/.test(pathname) && result.ok) {
        const { name, storageId, id, cursor } = await result.json();
        // The original project shares the bucket root with all named repositories.
        // Never bulk-delete the root or follow keys supplied by a client.
        const bucket = repositoryBucket(env.FILES, storageId);
        const page = await bucket.list({ cursor, limit: 500 });
        const keys = page.objects.map(o => o.key).filter(key => storageId !== "project" || repositoryKey.test(key));
        if (keys.length) await bucket.delete(keys);
        if (!page.truncated) await namespace.getByName(storageId).erase();
        await management.acknowledgePurge(name, id, cursor, page.truncated ? page.cursor : null);
        return adminJson({ more:page.truncated });
      }
      const status = /^\/admin\/api\/repositories\/([a-z0-9][a-z0-9-]{0,62})\/(status|browse|download|tree)$/.exec(pathname);
      if (status && request.method === "GET" && result.ok) {
        const { repositories, initialModes, storageIds } = await result.json();
        if (!Object.hasOwn(repositories, status[1])) return adminJson({ error: "Unknown repository" }, 404);
        const storageId = Object.hasOwn(storageIds,status[1]) ? storageIds[status[1]] : status[1];
        const instance = namespace.getByName(storageId);
        if (status[2] !== "status") {
          const params = new URL(request.url).searchParams;
          const path = params.get("path") ?? "";
          try { decodePath(encodePath(path)); }
          catch { return adminJson({error:"Invalid path"},400); }
          const download = status[2] === "download";
          const entry = await instance.browse(path, download, status[2] === "tree");
          if (entry.error) return adminJson({error:entry.error},404);
          if (!download) return adminJson(entry);
          if (params.has("revision") && params.get("revision") !== String(entry.revision)) {
            return adminJson({error:"Revision changed"},409);
          }
          const object = await repositoryBucket(env.FILES, storageId).get(entry.key);
          if (!object) return adminJson({error:"File missing"},404);
          const filename = encodeURIComponent(leafName(path)).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16));
          return new Response(object.body, { headers:{
            ...panelHeaders, "content-type":"application/octet-stream",
            "content-disposition":"attachment; filename*=UTF-8''" + filename,
            "content-length":String(object.size),
          } });
        }
        const info = await instance.publication();
        return adminJson(info ?? { state: initialModes[status[1]] === "empty" ? "pending" : "import" });
      }
      const create = request.method === "PUT" && /^\/admin\/api\/repositories\/[a-z0-9][a-z0-9-]*$/.test(pathname);
      if (!create || !result.ok) return result;
      const { repository, initialize, storageId } = await result.json();
      if (!initialize) return adminJson({ repository, url: "/svn/" + repository }, 201);
      const configuration = managedEnvironment(env, await management.settings());
      const member = authenticate(request, configuration);
      if (member.role !== "admin") return adminJson({ error: "Administrator access required" }, 403);
      const initRequest = new Request(origin + "/_repos/" + repository + "/_init", { method: "PUT" });
      const route = repositoryRoute(initRequest);
      const initialized = await forward(namespace, route, initRequest, member, configuration.SVN_REPOSITORIES, storageId);
      return initialized.ok ? adminJson({ repository, url: route.root }, 201)
        : adminJson({ error: "Repository registered. Retry initialization." }, 503);
    }
    const route = repositoryRoute(request);
    if (!route || route.path === "/_init") return new Response(null, { status: 404 });
    const configuration = managedEnvironment(env, await management.settings());
    const member = authenticate(request, configuration);
    if (member.disabled) return new Response("Repository access is disabled", { status: 503 });
    if (!member.username) return new Response(null, {
      status: 401, headers: { "WWW-Authenticate": 'Basic realm="CF SVN Hub"' },
    });
    let rules;
    if (configuration.SVN_REPOSITORIES !== undefined) {
      try {
        const repositories = JSON.parse(configuration.SVN_REPOSITORIES);
        if (!Object.hasOwn(repositories, route.name)) return new Response(null, { status: 404 });
        rules = JSON.stringify({ [route.name]: repositories[route.name] });
      } catch { return new Response(null, { status: 503 }); }
    } else if (route.name !== "project") return new Response(null, { status: 404 });
    const ids = configuration.storageIds ?? {};
    return forward(namespace, route, request, member, rules, Object.hasOwn(ids, route.name) ? ids[route.name] : route.name);
  },
};

export class Repository extends DurableObject {
  async erase() {
    await this.ctx.storage.deleteAll();
  }

  async browse(path, download, tree) {
    return browseRepository(this.ctx.storage, path, download, tree);
  }

  async publication() {
    const head = await publishedRepository(this.ctx.storage);
    if (!head) return null;
    const revision = head.legacy ? (await this.ctx.storage.get("manifest")).revisions.length - 1 : head.latest;
    return { state: "ready", revision };
  }

  async fetch(request) {
    let identity;
    try { identity = JSON.parse(Buffer.from(request.headers.get("X-CF-SVN-Context"), "base64").toString("utf8")); }
    catch { return new Response(null, { status: 403 }); }
    const { member: { username, role }, rules } = identity;
    const read = ["OPTIONS", "PROPFIND", "REPORT", "GET", "HEAD"].includes(request.method);
    const route = repositoryRoute(request);
    if (!route) return new Response(null, { status: 404 });
    let access;
    try { access = permissions(rules, route.name, { username, role }); }
    catch { return new Response(null, { status: 503 }); }
    if (!access) return new Response(null, { status: 404 });
    if (!access.read("")) return new Response(null, { status: 403 });
    const { path, root, name } = route;
    const bucket = repositoryBucket(this.env.FILES, identity.storageId ?? name);
    const original = new URL(request.url);
    const adminPath = original.pathname.startsWith("/_repos/");
    if (adminPath && !/^\/(?:_seed|_dump|_cleanup|_import|_init)(?:\/|$)/.test(path)) {
      return new Response(null, { status: 404 });
    }
    if (adminPath) {
      original.pathname = path;
      request = new Request(original, request);
    }
    if (path === "/_init") {
      if (role !== "admin" || request.method !== "PUT") return new Response(null, { status: 403 });
      await this.ctx.storage.transaction(async (tx) => {
        if (await publishedRepository(tx)) return;
        const id = crypto.randomUUID();
        await writeRevision(tx, id, 0, { author: "", log: "",
          date: new Date().toISOString().replace("Z", "000Z") }, []);
        await tx.put("repository", { id, uuid: crypto.randomUUID(), latest: 0 });
      });
      return new Response(null, { status: 204 });
    }
    const seed = path === "/_seed" && request.method === "PUT";
    const cleanup = path === "/_cleanup";
    const importing = path.startsWith("/_import/");
    const dump = ["/_dump", "/_dump/object"].includes(path);
    if ((!read && role === "read") || ((seed || cleanup || dump || importing) && role !== "admin")) {
      return new Response(null, { status: 403 });
    }
    const storage = this.ctx.storage;
    if (cleanup) return request.method === "POST"
      ? cleanupRepository(request, storage, bucket) : new Response(null, { status: 405 });
    if (importing) return batchImport(request, storage, bucket);
    if (seed) return loadSnapshots(request, storage, bucket);
    const head = await migrateLegacy(storage, await publishedRepository(storage));
    const manifest = await readManifest(storage, head);
    if (!manifest) return new Response("Repository is empty", { status: 404 });
    if (dump) return dumpSnapshots(request, manifest, bucket);
    if (["LOCK", "UNLOCK"].includes(request.method)) return changeLock(request, storage, username, role, root, access);
    if (!read) {
      return writeRepository(request, manifest, storage, bucket, username, root, access);
    }
    return readRepository(request, visibleManifest(manifest, access), (key) => bucket.get(key), (name) => storage.get("lock:" + name), root, access);
  }
}
