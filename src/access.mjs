import { effectivePermissions } from "./admin/policy.js";
import { decodePath, encodePath } from "./tree.mjs";

export const repositoryName = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function repositoryRoute(request) {
  const path = new URL(request.url).pathname;
  const match = /^\/(svn|_repos)\/([a-z0-9][a-z0-9-]{0,62})(?=\/|$)/.exec(path);
  if (match) return { name: match[2], root: "/svn/" + match[2],
    path: match[1] === "_repos" ? path.slice(match[0].length) : path };
  if (/^\/(?:_seed|_dump|_cleanup|_import)(?:\/|$)/.test(path)) {
    return { name: "project", root: "/svn/project", path };
  }
  return null;
}

export function permissions(configuration, repository, member) {
  const full = { read: () => true, write: () => member.role !== "read", restricted: false };
  if (configuration === undefined) return full;
  const settings = JSON.parse(configuration);
  if (!settings || Array.isArray(settings) || typeof settings !== "object") throw new Error();
  if (!Object.hasOwn(settings, repository)) return null;
  const rules = settings[repository];
  if (!Array.isArray(rules)) throw new Error();
  for (const rule of rules) {
    if (!rule || typeof rule.path !== "string" ||
        decodePath(encodePath(rule.path)) !== rule.path ||
        typeof rule.user !== "string" || !["none", "read", "write"].includes(rule.access)) throw new Error();
  }
  return effectivePermissions(rules, member);
}

export function visibleManifest(manifest, access) {
  if (!access.restricted) return manifest;
  // Scope filtered views to this request. Do not copy all historical trees
  // or retain one member’s view in the shared repository cache.
  const views = new WeakMap();
  const revisions = new Proxy(manifest.revisions, {
    get(target, key, receiver) {
      const revision = Reflect.get(target, key, receiver);
      if (!revision || typeof key !== "string" || !/^\d+$/.test(key)) return revision;
      if (!views.has(revision)) {
        const files = revision.files.filter(node => access.read(node.name)).map(node => {
          if (!node.copiedFrom || access.read(node.copiedFrom.name)) return node;
          const { copiedFrom, ...visible } = node;
          return visible;
        });
        views.set(revision, { ...revision, author:"", files });
      }
      return views.get(revision);
    },
  });
  return { uuid:manifest.uuid, revisions };
}

export function repositoryBucket(bucket, name) {
  if (name === "project") return bucket;
  const scope = "repositories/" + name + "/";
  return {
    get: (key) => bucket.get(scope + key),
    head: (key) => bucket.head(scope + key),
    put: (key, bytes) => bucket.put(scope + key, bytes),
    delete: (keys) => bucket.delete(keys.map((key) => scope + key)),
    async list(options) {
      const result = await bucket.list({ ...options, prefix: scope });
      return { ...result, objects: result.objects.map((object) => ({
        key: object.key.slice(scope.length), size: object.size,
      })) };
    },
  };
}
