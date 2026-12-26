import { Miniflare } from "miniflare";

const persist = process.env.SVN_STATE_DIR;
const runtime = new Miniflare({
  host: "127.0.0.1",
  port: Number(process.env.PORT ?? 0),
  modules: true,
  scriptPath: ".cloudflare/output/v1/workers/default/bundle/index.js",
  compatibilityDate: "2026-07-30",
  compatibilityFlags: ["nodejs_compat"],
  durableObjects: { Repository: { className: "Repository", useSQLite: true }, Management: { className: "Management", useSQLite: true } },
  durableObjectsPersist: persist && `${persist}/do`,
  r2Buckets: ["FILES"],
  r2Persist: persist && `${persist}/r2`,
  bindings: {
    SVN_AUTH: process.env.SVN_AUTH ?? "demo:local-demo-only",
    ...(process.env.SVN_MEMBERS && { SVN_MEMBERS: process.env.SVN_MEMBERS }),
    ...(process.env.SVN_REPOSITORIES && { SVN_REPOSITORIES: process.env.SVN_REPOSITORIES }),
  },
});

console.log((await runtime.ready).origin);
process.on("SIGTERM", async () => {
  await runtime.dispose();
  process.exit();
});
