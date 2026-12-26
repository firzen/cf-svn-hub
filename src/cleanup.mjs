import { publishedRepository, readManifest, repositoryPrefix } from "./repository.mjs";
const batchSize = 100;
export const stagingLifetime = 24 * 60 * 60 * 1000;
const uuid = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
const digest = "[a-f0-9]{64}";
export const repositoryKey = new RegExp(`^(?:${uuid}|revisions(?:/${uuid})?)/${digest}$`);

export async function cleanupRepository(request, storage, bucket) {
  const parameters = new URL(request.url).searchParams;
  const mode = parameters.get("mode") ?? "preview";
  if (!["preview", "apply"].includes(mode)) return new Response(null, { status: 400 });

  // List before capturing references. A new upload must register its unique key or
  // seed prefix before putting it into R2. Published references are immutable.
  const cursor = parameters.get("cursor") || undefined;
  const page = await bucket.list({ cursor, limit: batchSize });
  const result = await storage.transaction(async (tx) => {
    const now = Date.now();
    const head = await publishedRepository(tx);
    const manifest = await readManifest(tx, head);
    const transactions = await tx.list({ prefix: "txn:" });
    const seeds = await tx.list({ prefix: "seed:" });
    const liveKeys = new Set();
    const livePrefixes = new Set();
    const expired = [];
    for (const revision of manifest?.revisions ?? []) {
      for (const node of revision.files) if (node.key) liveKeys.add(node.key);
    }
    for (const [key, txn] of transactions) {
      if (txn.expires <= now) expired.push(key);
      else {
        for (const object of txn.uploads ?? []) liveKeys.add(object);
        for (const change of txn.changes ?? []) if (change.file?.key) liveKeys.add(change.file.key);
      }
    }
    for (const [key, seed] of seeds) {
      if (seed.expires <= now) expired.push(key);
      else livePrefixes.add(key.slice("seed:".length));
    }
    const candidates = page.objects.filter(({ key }) =>
      repositoryKey.test(key) && !liveKeys.has(key) && !livePrefixes.has(key.split("/")[0]));
    const stale = expired.slice(0, batchSize);
    let moreExpired = expired.length > stale.length;
    if (mode === "apply") {
      for (const key of stale.filter((item) => item.startsWith("seed:"))) {
        const id = key.slice(5);
        if (head?.id === id) continue;
        const rows = await tx.list({ prefix: repositoryPrefix(id), limit: batchSize });
        if (rows.size) await tx.delete([...rows.keys()]);
        await tx.put("expired-import:" + id, true);
        if (rows.size === batchSize) {
          stale.splice(stale.indexOf(key), 1);
          moreExpired = true;
        }
      }
      if (stale.length) await tx.delete(stale);
    }
    return {
      objects: candidates.map(({ key }) => key),
      bytes: candidates.reduce((total, { size }) => total + size, 0),
      expiredTransactions: stale.filter((key) => key.startsWith("txn:")).length,
      expiredImports: stale.filter((key) => key.startsWith("seed:")).length,
      moreExpired,
    };
  });

  if (mode === "apply" && result.objects.length) await bucket.delete(result.objects);
  return Response.json({ mode, ...result, nextCursor: page.truncated ? page.cursor : null });
}
