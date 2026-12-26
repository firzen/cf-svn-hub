// Both the SVN server and the preview use the same validated rules.
export function effectivePermissions(rules, member) {
  const parentPath = path => path.slice(0, Math.max(0, path.lastIndexOf("/")));
  if (member.role === "admin") return { read: () => true, write: () => true, restricted: false };
  const own = new Map();
  const common = new Map();
  for (const rule of rules) {
    const index = rule.user === member.username ? own : rule.user === "*" ? common : null;
    if (!index) continue;
    if (index.has(rule.path)) throw new Error("Duplicate permission");
    index.set(rule.path, rule.access);
  }
  function access(path) {
    for (;;) {
      const level = own.get(path) ?? common.get(path);
      if (level) return level;
      if (!path) return "none";
      path = parentPath(path);
    }
  }
  function read(path) {
    for (;;) {
      if (access(path) === "none") return false;
      if (!path) return true;
      path = parentPath(path);
    }
  }
  return { read, write: (path) => member.role === "write" && read(path) && access(path) === "write",
    restricted: !read("") || [...own.keys(), ...common.keys()].some((path) => !read(path)) };
}
