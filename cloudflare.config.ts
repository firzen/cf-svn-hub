import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/worker.mjs" with { type: "cf-worker" };

const testInstance = process.env.CF_SVN_DUMP_TEST === "1";

export default defineConfig({
  worker: {
    name: testInstance ? "cf-svn-hub-dump-test" : "cf-svn-hub",
    compatibilityDate: "2026-07-30",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: true,
    entrypoint,
    env: { FILES: bindings.r2({ name: testInstance ? "cf-svn-hub-dump-test-files" : "cf-svn-hub-files" }) },
    exports: { Repository: exports.durableObject({ storage: "sqlite" }), Management: exports.durableObject({ storage: "sqlite" }) },
  },
});
