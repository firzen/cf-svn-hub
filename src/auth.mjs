import { Buffer } from "node:buffer";
import { createHash, timingSafeEqual } from "node:crypto";

const accountPattern = /^[A-Za-z0-9._-]{1,64}$/;

export function authenticate(request, env) {
  let accounts;
  if (env.SVN_MEMBERS !== undefined) {
    try {
      accounts = JSON.parse(env.SVN_MEMBERS);
      if (!Array.isArray(accounts) || new Set(accounts.map((item) => item.username)).size !== accounts.length ||
          accounts.some((item) => !accountPattern.test(item.username) ||
            !["admin", "write", "read"].includes(item.role) || !/^[a-f0-9]{64}$/.test(item.tokenSha256))) {
        throw new Error("Invalid member list");
      }
    } catch { return { disabled: true }; }
  } else if (!env.SVN_AUTH) {
    return { disabled: true };
  }

  let credential;
  try {
    const encoded = request.headers.get("authorization")?.match(/^Basic ([A-Za-z0-9+/=]+)$/i)?.[1];
    if (!encoded) return {};
    credential = atob(encoded);
  } catch { return {}; }

  const separator = credential.indexOf(":");
  if (separator <= 0) return {};
  const username = credential.slice(0, separator);
  if (!accounts) {
    return timingSafeEqual(createHash("sha256").update(credential).digest(),
      createHash("sha256").update(env.SVN_AUTH).digest()) ? { username, role: "admin" } : {};
  }
  const account = accounts.find((item) => item.username === username);
  if (!account) return {};
  const tokenHash = createHash("sha256").update(credential.slice(separator + 1)).digest();
  return timingSafeEqual(tokenHash, Buffer.from(account.tokenSha256, "hex"))
    ? { username, role: account.role } : {};
}
