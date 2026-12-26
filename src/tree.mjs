export const svnProps = "http://subversion.tigris.org/xmlns/svn/";
export const customProps = "http://subversion.tigris.org/xmlns/custom/";
export const davProps = "http://subversion.tigris.org/xmlns/dav/";

export function decodePath(encoded = "") {
  const segments = encoded.split("/").map(decodeURIComponent);
  if (encoded && segments.some((segment) => !segment || [".", "..", "!svn"].includes(segment) ||
      /[/\\\x00-\x1f]/.test(segment))) throw new Error("Invalid repository path");
  return segments.join("/");
}

export const encodePath = (name) => name.split("/").map(encodeURIComponent).join("/");
export const parentPath = (name) => name.slice(0, Math.max(0, name.lastIndexOf("/")));
export const leafName = (name) => name.slice(name.lastIndexOf("/") + 1);
export const isDirectory = (node) => node?.kind === "directory";
export const subtree = (nodes, name) => nodes.filter((node) =>
  node.name === name || node.name.startsWith(name + "/"));
export const getNode = (snapshot, name) =>
  snapshot.files.find((node) => node.name === name) ??
  (name === "" ? { name: "", kind: "directory" } : undefined);
