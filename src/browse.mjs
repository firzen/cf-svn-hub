import { publishedRepository, revisionChanges } from "./repository.mjs";
import { parentPath, leafName, isDirectory } from "./tree.mjs";

// Keep only the selected directory's direct children, not every historical tree.
// Storage keys stay internal, including when a client asks for a file by path.
export async function browseRepository(storage, path, download, tree = false) {
  const head = await publishedRepository(storage);
  if (!head) return { error:"Not published" };
  const entries = new Map();
  let selected = path === "" ? { kind:"directory" } : null;
  let revision = -1;
  function apply(name, node, metadata) {
    if (tree) {
      if (name && isDirectory(node)) entries.set(name,true);
      else entries.delete(name);
      return;
    }
    if (name === path) selected = node;
    if (download || !name || parentPath(name) !== path) return;
    if (!node) entries.delete(name);
    else entries.set(name, {
      name:leafName(name), directory:isDirectory(node), size:node.size,
      ...(metadata && { revision, author:metadata.author, date:metadata.date }),
    });
  }
  if (head.legacy) {
    const { revisions } = await storage.get("manifest");
    revision = revisions.length - 1;
    // Legacy snapshots do not record each item's last change.
    for (const file of revisions.at(-1).files) apply(file.name, file);
  } else {
    for await (const { metadata, changes } of revisionChanges(storage, head)) {
      revision++;
      for (const change of changes) apply(change.name, change.node, metadata);
    }
  }
  if (tree) return { revision, directories:["", ...entries.keys()] };
  if (!selected || (download ? !selected.key : !isDirectory(selected))) return { error:"Path not found" };
  if (download) return { key:selected.key, size:selected.size, revision };
  return { revision, entries:[...entries.values()] };
}
