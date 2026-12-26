const revisionNumber = (revision) => String(revision).padStart(12, "0");
export const repositoryPrefix = (id) => "repo:" + id + ":";
export const revisionKey = (id, revision) => repositoryPrefix(id) + "rev:" + revisionNumber(revision);
export const pathPrefix = (id, revision) => revisionKey(id, revision) + ":path:";
export const pathKey = (id, revision, path) => pathPrefix(id, revision) + encodeURIComponent(path);

export async function publishedRepository(storage) {
  return await storage.get("repository") ?? (await storage.get("manifest") && { legacy: true });
}

// Each metadata key sorts immediately before its path changes. Page across
// revision boundaries, but never include changes published after this head.
export async function* revisionChanges(storage, head, first = 0) {
  if (first > head.latest) return;
  let revision = first;
  let options = { start:revisionKey(head.id, first) };
  const end = revisionKey(head.id, head.latest + 1);
  let current;
  for (;;) {
    const rows = await storage.list({ ...options, end, limit:256 });
    for (const [key, value] of rows) {
      if (key === revisionKey(head.id, revision)) {
        if (current) yield current;
        current = { metadata:value, changes:[] };
        revision++;
      } else {
        if (!current || !key.startsWith(pathPrefix(head.id, revision - 1))) throw new Error("Missing revision metadata");
        current.changes.push(value);
      }
      options = { startAfter:key };
    }
    if (rows.size < 256) break;
  }
  if (!current || revision !== head.latest + 1) throw new Error("Missing revision metadata");
  yield current;
}

// Store the change log once. Materialize only trees a client actually uses.
// Recent trees are checkpoints for subsequent reads, including mixed revisions.
class History {
  changes = [];
  trees = new Map();

  filesAt(revision) {
    if (this.trees.has(revision)) return this.trees.get(revision);
    let base = -1;
    for (const n of this.trees.keys()) if (n < revision && n > base) base = n;
    const tree = new Map();
    if (base >= 0) for (const node of this.trees.get(base)) tree.set(node.name, node);
    for (let n = base + 1; n <= revision; n++) {
      for (const {name, node} of this.changes[n]) {
        if (node) tree.set(name, node);
        else tree.delete(name);
      }
    }
    const files = [...tree.values()];
    this.trees.set(revision, files);
    if (this.trees.size > 8) this.trees.delete(this.trees.keys().next().value);
    return files;
  }
}

const histories = new WeakMap();
export async function readManifest(storage, head, cached) {
  if (!head) return null;
  if (head.legacy) return storage.get("manifest");
  const prior = histories.get(cached);
  const reuse = prior?.id === head.id && cached.revisions.length <= head.latest + 1;
  if (reuse && cached.revisions.length === head.latest + 1) return cached;
  const history = reuse ? prior.history : new History();
  const revisions = reuse ? cached.revisions.slice() : [];
  for await (const { metadata, changes } of revisionChanges(storage, head, revisions.length)) {
    const n = revisions.length;
    history.changes[n] = changes;
    revisions.push({ ...metadata, get files() { return history.filesAt(n); } });
  }
  const manifest = { uuid:head.uuid, revisions };
  histories.set(manifest, { id:head.id, history });
  return manifest;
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
    await publishHead(tx, head, before);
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

// One replaceable checkpoint per repository. Keep it separate from the
// authoritative change log, bounded in size, and atomic with publication.
export async function publishHead(tx, head, files) {
  if (head.checkpointAttempt === undefined || head.latest - head.checkpointAttempt >= 64) {
    head = { ...head, checkpointAttempt:head.latest };
    const bytes = new TextEncoder().encode(JSON.stringify(files));
    if (bytes.length <= 1024 * 1024) {
      const blocks = {};
      const blockSize = 96 * 1024;
      for (let i = 0; i < bytes.length; i += blockSize) {
        blocks["tip:" + i / blockSize] = bytes.slice(i, i + blockSize);
      }
      const count = Object.keys(blocks).length;
      await tx.put(blocks);
      for (let i = count; i < (head.blocks ?? 0); i++) await tx.delete("tip:" + i);
      head = { ...head, checkpoint:head.latest, blocks:count };
    }
  }
  await tx.put("repository", head);
}

// For a cold latest-revision GET/HEAD/PROPFIND, read only the checkpoint
// and its tail. A concurrent checkpoint replacement must never mix revisions.
export async function readTip(storage, head) {
  if (!head.blocks) return null;
  const keys = Array.from({length:head.blocks}, (_, i) => "tip:" + i);
  const rows = await storage.get(["repository", revisionKey(head.id, head.latest), ...keys]);
  const current = rows.get("repository");
  const metadata = rows.get(revisionKey(head.id, head.latest));
  if (current?.id !== head.id || current.checkpoint !== head.checkpoint || !metadata ||
      keys.some(key => !rows.has(key))) return null;
  const decoder = new TextDecoder();
  const files = JSON.parse(keys.map(key => decoder.decode(rows.get(key), {stream:true})).join("") + decoder.decode());
  const tree = new Map(files.map(node => [node.name, node]));
  for await (const {changes} of revisionChanges(storage, head, head.checkpoint + 1)) {
    for (const {name, node} of changes) {
      if (node) tree.set(name, node);
      else tree.delete(name);
    }
  }
  return { ...metadata, files:[...tree.values()] };
}
