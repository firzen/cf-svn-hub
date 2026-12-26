import assert from "node:assert/strict";
import { cleanupRepository } from "../src/cleanup.mjs";

const hash = (letter) => letter.repeat(64);
const prefix = "11111111-2222-4333-8444-555555555555";
const old = "revisions/" + hash("a");
const current = "revisions/" + hash("b");
const active = "revisions/" + hash("c");
const expired = "revisions/" + hash("d");
const reserved = "revisions/" + prefix + "/" + hash("e");
const seeding = prefix + "/" + hash("f");
const unrelated = "unrelated/file";
const failedImport = "11111111-4444-4333-8444-555555555555/" + hash("f");
const records = new Map([
  ["manifest", { revisions: [{ files: [{ key: old }] }, { files: [{ key: current }] }] }],
  ["txn:active", { expires: Date.now() + 60000, changes: [{ file: { key: active } }], uploads: [reserved] }],
  ["txn:expired", { expires: 0, changes: [{ file: { key: expired } }] }],
  ["seed:" + prefix, { expires: Date.now() + 60000 }],
  ["seed:" + failedImport.split("/")[0], { expires: 0 }],
]);
const objects = new Set([old, current, active, expired, reserved, seeding, unrelated, failedImport]);
const storage = {
  transaction: (callback) => callback({
    get: (key) => records.get(key),
    list: ({ prefix }) => new Map([...records].filter(([key]) => key.startsWith(prefix))),
    put: (key, value) => records.set(key, value),
    delete: (keys) => keys.forEach((key) => records.delete(key)),
  }),
};
const bucket = {
  list: ({ cursor }) => ({
    objects: [...objects].filter((key) => cursor ? key === failedImport : key !== failedImport)
      .map((key) => ({ key, size: 5 })),
    truncated: !cursor, cursor: "second-page",
  }),
  delete: (keys) => keys.forEach((key) => objects.delete(key)),
};
const run = async (query = "") =>
  (await cleanupRepository(new Request("https://test.invalid/_cleanup" + query), storage, bucket)).json();

const preview = await run();
assert.deepEqual(preview.objects, [expired]);
assert.equal(preview.expiredTransactions, 1);
assert.equal(preview.expiredImports, 1);
assert.equal(preview.nextCursor, "second-page");
assert(objects.has(expired));
assert(records.has("txn:expired"));
await run("?mode=apply");
assert(!records.has("txn:expired"));
assert(!objects.has(expired));
await run("?mode=apply&cursor=second-page");
assert.deepEqual([...objects], [old, current, active, reserved, seeding, unrelated]);
assert.deepEqual((await run()).objects, []);
console.log("Cleanup preview, expiration, pagination and reference protection passed.");
