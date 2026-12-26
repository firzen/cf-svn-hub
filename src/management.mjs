import { DurableObject } from "cloudflare:workers";
import { createHash, randomBytes } from "node:crypto";
import { authenticate } from "./auth.mjs";
import { permissions, repositoryName } from "./access.mjs";

export function managedEnvironment(env, settings) {
  return settings ? { SVN_MEMBERS: JSON.stringify(settings.members), storageIds: settings.storageIds ?? {},
    SVN_REPOSITORIES: JSON.stringify(settings.repositories) } : env;
}

function fromEnvironment(env) {
  const members = env.SVN_MEMBERS !== undefined ? JSON.parse(env.SVN_MEMBERS) : [];
  if (env.SVN_MEMBERS === undefined && env.SVN_AUTH) {
    const colon = env.SVN_AUTH.indexOf(":");
    members.push({ username: env.SVN_AUTH.slice(0, colon), role: "admin",
      tokenSha256: createHash("sha256").update(env.SVN_AUTH.slice(colon + 1)).digest("hex") });
  }
  const repositories = env.SVN_REPOSITORIES !== undefined ? JSON.parse(env.SVN_REPOSITORIES)
    : { project: [{ path: "", user: "*", access: "write" }] };
  return { members, repositories };
}

export const panelHeaders = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
};
export const adminJson = (value, status = 200) => Response.json(value, { status, headers: panelHeaders });
const failure = (status, error) => adminJson({ error }, status);
const usernamePattern = /^[A-Za-z0-9._-]{1,64}$/;

export class Management extends DurableObject {
  // Authenticate against current settings on every request. Only return the
  // requested repository's rules, never the organization-wide token hashes.
  async authorize(name, authorization) {
    const settings = await this.settings();
    const env = settings ? { SVN_MEMBERS:JSON.stringify(settings.members) } : this.env;
    const member = authenticate({ headers:new Headers({ authorization }) }, env);
    if (!member.username) return { member };
    try {
      const repos = settings ? settings.repositories :
        this.env.SVN_REPOSITORIES === undefined ? undefined : JSON.parse(this.env.SVN_REPOSITORIES);
      if (repos === undefined ? name !== "project" : !Object.hasOwn(repos, name)) return { member, missing:true };
      const ids = settings?.storageIds ?? {};
      return { member, rules:repos === undefined ? undefined : JSON.stringify({[name]:repos[name]}),
        storageId:Object.hasOwn(ids, name) ? ids[name] : name };
    } catch { return { member:{ disabled:true } }; }
  }

  async settings() {
    return await this.ctx.storage.get("settings") ?? null;
  }

  // Only the Worker can acknowledge a completed batch. A stale retry cannot
  // advance another deletion, or remove a newly created repository.
  async acknowledgePurge(name, id, cursor, next) {
    await this.ctx.storage.transaction(async tx => {
      const current = await tx.get("settings");
      const item = current?.trash?.[name];
      if (!item?.purging || item.id !== id || item.cursor !== cursor) return;
      if (next) item.cursor = next;
      else {
        delete current.trash[name];
        (current.storageIds ??= {})[name] = "instance:" + crypto.randomUUID();
        delete current.initialModes?.[name];
      }
      await tx.put("settings", current);
    });
  }

  async fetch(request) {
    const storage = this.ctx.storage;
    const url = new URL(request.url);
    const principal = authenticate(request, managedEnvironment(this.env, await this.settings()));
    if (principal.disabled) return failure(503, "Member configuration is invalid");
    if (!principal.username) return new Response(null, { status: 401, headers: {
      ...panelHeaders, "WWW-Authenticate": 'Basic realm="CF SVN Hub Admin"',
    } });
    if (principal.role !== "admin") return failure(403, "Administrator access required");

    if (request.method === "GET") {
      const current = await this.settings() ?? fromEnvironment(this.env);
      const trash = Object.entries(current.trash ?? {}).map(([name,item]) => ({
        name, id:item.id, deletedAt:item.deletedAt, purging:!!item.purging, count:item.rules.length,
      }));
      return adminJson({ trash, storageIds: current.storageIds ?? {}, username: principal.username, repositories: current.repositories, initialModes: current.initialModes ?? {},
        members: current.members.map(({ username, role }) => ({ username, role })) });
    }
    if (!["POST", "PUT", "DELETE"].includes(request.method)) return failure(405, "Invalid method");
    if (request.headers.get("origin") !== url.origin ||
        request.headers.get("content-type")?.split(";")[0] !== "application/json") {
      return failure(403, "Requests must come from the same origin and use JSON");
    }
    const raw = await request.text();
    if (raw.length > 65536) return failure(413, "Request too large");
    let payload;
    try { payload = JSON.parse(raw); } catch { return failure(400, "Invalid JSON"); }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return failure(400, "Expected an object");
    return storage.transaction(async (tx) => {
      const stored = await tx.get("settings");
      const current = stored ?? fromEnvironment(this.env);
      const admin = authenticate(request, managedEnvironment(this.env, stored));
      if (admin.role !== "admin") return failure(403, "Administrator access required");
      const repository = /^\/admin\/api\/repositories\/([a-z0-9][a-z0-9-]{0,62})(\/rules|\/restore|\/purge)?$/.exec(url.pathname);
      const member = /^\/admin\/api\/members\/([A-Za-z0-9._-]{1,64})$/.exec(url.pathname);
      let result = { ok: true };
      if (repository) {
        const [, name, action] = repository;
        if (!repositoryName.test(name)) return failure(400, "Invalid repository name");
        const item = Object.hasOwn(current.trash ?? {}, name) ? current.trash[name] : null;
        const storageId = Object.hasOwn(current.storageIds ?? {}, name) ? current.storageIds[name] : name;
        if (action === "/restore" || action === "/purge") {
          if (!item || payload.id !== item.id) return failure(409, "Repository changed");
          if (action === "/restore" && request.method === "POST") {
            if (item.purging) return failure(409, "Purge in progress");
            current.repositories[name] = item.rules;
            delete current.trash[name];
          } else if (action === "/purge" && request.method === "DELETE" && payload.confirm === name) {
            item.purging = true;
            result = { name, storageId, id:item.id, cursor:item.cursor };
          } else return failure(400, "Confirmation required");
        } else if (item) return failure(409, "Repository in trash");
        else if (payload.storageId !== undefined && payload.storageId !== storageId) return failure(409, "Repository changed");
        else if (!action && request.method === "DELETE") {
          if (!Object.hasOwn(current.repositories,name) || payload.storageId !== storageId) return failure(409,"Repository changed");
          if (payload.confirm !== name) return failure(400,"Confirmation required");
          (current.trash ??= {})[name] = {
            rules:current.repositories[name], id:crypto.randomUUID(), deletedAt:new Date().toISOString(),
          };
          delete current.repositories[name];
        } else if (!action && request.method === "PUT") {
          if (payload.storageId !== undefined && !Object.hasOwn(current.repositories,name)) return failure(409,"Repository changed");
          if (!Object.hasOwn(current.repositories, name)) {
            current.repositories[name] = [];
            (current.initialModes ??= {})[name] = payload.initialize === false ? "import" : "empty";
          } else if (payload.create) return failure(409, "Repository already exists");
          result = { repository: name, storageId, initialize: payload.initialize !== false };
        } else if (action === "/rules" && request.method === "PUT" && Object.hasOwn(current.repositories, name)) {
          if (!Array.isArray(payload.rules)) return failure(400, "Expected an array of rules");
          const members = current.members.map(({ username, role }) => [username, role]);
          if (JSON.stringify(payload.expected) !== JSON.stringify(current.repositories[name]) ||
              (payload.expectedMembers !== undefined && JSON.stringify(payload.expectedMembers) !== JSON.stringify(members))) {
            return failure(409, "Directory rules changed. Reload and retry.");
          }
          try {
            const identities = new Set(current.members.map(({ username }) => username));
            const unique = new Set();
            for (const rule of payload.rules) {
              if (!rule || (rule.user !== "*" && !identities.has(rule.user))) throw new Error();
              const key = JSON.stringify([rule.path, rule.user]);
              if (unique.has(key)) throw new Error();
              unique.add(key);
            }
            permissions(JSON.stringify({ [name]: payload.rules }), name, { username: admin.username, role: "admin" });
          } catch { return failure(400, "Invalid or duplicate directory rule"); }
          current.repositories[name] = payload.rules;
        } else return failure(404, "Repository or action not found");
      } else if (member) {
        const [, username] = member;
        if (!usernamePattern.test(username)) return failure(400, "Invalid username");
        const index = current.members.findIndex((entry) => entry.username === username);
        if (payload.expectedRole !== undefined && current.members[index]?.role !== payload.expectedRole) {
          return failure(409, "Member changed");
        }
        if (request.method === "DELETE") {
          if (username === admin.username) return failure(409, "Cannot revoke the signed-in administrator");
          if (index < 0) return failure(404, "Member not found");
          current.members.splice(index, 1);
          for (const item of Object.values(current.trash ?? {})) {
            item.rules = item.rules.filter(rule => rule.user !== username);
          }
          for (const name of Object.keys(current.repositories)) {
            current.repositories[name] = current.repositories[name].filter((rule) => rule.user !== username);
          }
        } else if (request.method === "PUT") {
          if (index >= 0 && payload.create === true) return failure(409, "Member already exists");
          if (!["admin", "write", "read"].includes(payload.role)) return failure(400, "Invalid member role");
          if (username === admin.username && (payload.role !== "admin" || payload.rotate)) {
            return failure(409, "Use a different administrator to change this account");
          }
          if (payload.token !== undefined && (typeof payload.token !== "string" ||
              !/^[!-~]{6,128}$/.test(payload.token) || (index >= 0 && payload.rotate !== true))) {
            return failure(400, "Invalid custom token");
          }
          if (index < 0 || payload.rotate === true) {
            const token = payload.token ?? randomBytes(32).toString("base64url");
            const entry = { username, role: payload.role,
              tokenSha256: createHash("sha256").update(token).digest("hex") };
            if (current.members[index]?.tokenSha256 === entry.tokenSha256) return failure(400, "Token unchanged");
            if (index < 0) current.members.push(entry);
            else current.members[index] = entry;
            result = payload.token === undefined ? { username, token } : { username };
          } else current.members[index].role = payload.role;
        } else return failure(405, "Invalid member action");
      } else return failure(404, "Unknown administration action");
      await tx.put("settings", current);
      return adminJson(result);
    });
  }
}
