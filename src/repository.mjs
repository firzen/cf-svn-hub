const revisionNumber = (revision) => String(revision).padStart(12, "0");
export const repositoryPrefix = (id) => "repo:" + id + ":";
export const revisionKey = (id, revision) => repositoryPrefix(id) + "rev:" + revisionNumber(revision);
export const pathPrefix = (id, revision) => revisionKey(id, revision) + ":path:";
export const pathKey = (id, revision, path) => pathPrefix(id, revision) + encodeURIComponent(path);

export async function publishedRepository(storage) {
  return await storage.get("repository") ?? (await storage.get("manifest") && { legacy: true });
}

export async function* revisionChanges(storage, head) {
  for (let revision = 0; revision <= head.latest; revision++) {
    const metadata = await storage.get(revisionKey(head.id, revision));
    if (!metadata) throw new Error("Missing revision metadata");
    const rows = await storage.list({ prefix: pathPrefix(head.id, revision) });
    yield { metadata, changes: [...rows.values()] };
  }
}

export async function readManifest(storage, head) {
  if (!head) return null;
  if (head.legacy) return storage.get("manifest");
  const tree = new Map();
  const revisions = [];
  for await (const { metadata, changes } of revisionChanges(storage, head)) {
    for (const { name, node } of changes) {
      if (node) tree.set(name, node);
      else tree.delete(name);
    }
    revisions.push({ ...metadata, files: [...tree.values()] });
  }
  return { uuid: head.uuid, revisions };
}

export async function migrateLegacy(storage, head) {
  if (!head?.legacy) return head;
  return storage.transaction(async (tx) => {
    const existing = await tx.get("repository");
    if (existing) return existing;
    const manifest = await tx.get("manifest");
    if (!manifest) return null;
    const id = crypto.randomUUID();
    let before = [];
    for (const [revision, { files, ...metadata }] of manifest.revisions.entries()) {
      await writeRevision(tx, id, revision, metadata, differences(before, files));
      before = files;
    }
    const head = { id, uuid: manifest.uuid, latest: manifest.revisions.length - 1 };
    await tx.put("repository", head);
    await tx.delete("manifest");
    return head;
  });
}

export function differences(before, after) {
  const prior = new Map(before.map((node) => [node.name, node]));
  const changes = [];
  for (const node of after) {
    if (JSON.stringify(prior.get(node.name)) !== JSON.stringify(node)) changes.push({ name: node.name, node });
    prior.delete(node.name);
  }
  for (const name of prior.keys()) changes.push({ name, node: null });
  return changes;
}

export async function writePaths(tx, id, revision, changes) {
  for (let index = 0; index < changes.length; index += 100) {
    const entries = changes.slice(index, index + 100).map((change) =>
      [pathKey(id, revision, change.name), change]);
    await tx.put(Object.fromEntries(entries));
  }
}

export async function writeRevision(tx, id, revision, metadata, changes) {
  await tx.put(revisionKey(id, revision), metadata);
  await writePaths(tx, id, revision, changes);
}
