#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
temp_dir=$(mktemp -d)
pid=
cleanup() {
  if [[ -n "$pid" ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  rm -rf "$temp_dir"
}
trap cleanup EXIT
export SVN_STATE_DIR="$temp_dir/storage"
export SVN_REPOSITORIES='{"project":[{"user":"*","path":"","access":"read"}],"team":[{"user":"*","path":"","access":"read"},{"user":"member","path":"open","access":"write"},{"user":"*","path":"private","access":"none"},{"user":"*","path":"open/protected","access":"none"}],"isolated":[]}'
export SVN_MEMBERS
SVN_MEMBERS=$(node --input-type=module - <<'JS'
import { createHash } from "node:crypto";
console.log(JSON.stringify([["admin", "admin"], ["member", "write"], ["reader", "read"]].map(([username, role]) => ({
  username, role, tokenSha256: createHash("sha256").update(username + "-fixture").digest("hex"),
}))));
JS
)
npx --no-install vite build
node scripts/serve-read-only.mjs >"$temp_dir/url" &
pid=$!
for attempt in {1..100}; do
  if grep -q '^http:' "$temp_dir/url"; then break; fi
  sleep 0.1
done
read -r origin <"$temp_dir/url"
team="$origin/svn/team"
legacy="$origin/svn/project"
svn_as() {
  local user=$1
  shift
  svn "$@" --non-interactive --no-auth-cache --config-dir "$temp_dir/svn-$user" \
    --username "$user" --password "$user-fixture"
}
for repo in project team isolated; do
  svnadmin create "$temp_dir/$repo"
  svnadmin dump -q "$temp_dir/$repo" >"$temp_dir/$repo.dump"
  SVN_AUTH=admin:admin-fixture python3 scripts/svn-dump.py load "$origin/_repos/$repo" "$temp_dir/$repo.dump"
done
test "$(svn_as admin info --show-item repos-uuid "$team")" != "$(svn_as admin info --show-item repos-uuid "$legacy")"
svn_as admin checkout "$team" "$temp_dir/admin"
svn_as admin mkdir "$temp_dir/admin/open" "$temp_dir/admin/open/protected" "$temp_dir/admin/private" "$temp_dir/admin/public"
printf 'Team public content\n' >"$temp_dir/admin/open/public.txt"
printf 'Restricted bytes\n' >"$temp_dir/admin/private/secret.txt"
printf 'Restricted child\n' >"$temp_dir/admin/open/protected/child.txt"
printf 'Read only\n' >"$temp_dir/admin/public/read-only.txt"
svn_as admin add "$temp_dir/admin/open/public.txt" "$temp_dir/admin/open/protected/child.txt" "$temp_dir/admin/private/secret.txt" "$temp_dir/admin/public/read-only.txt"
svn_as admin commit -m 'Create directory ACL fixture' "$temp_dir/admin"
test "$(svn_as admin info --show-item revision "$legacy")" = 0

svn_as member ls "$team" >"$temp_dir/list"
grep -Fx 'open/' "$temp_dir/list"
grep -Fx 'public/' "$temp_dir/list"
if grep -Fxq 'private/' "$temp_dir/list"; then exit 1; fi
svn_as member checkout "$team" "$temp_dir/member"
test ! -e "$temp_dir/member/private"
test ! -e "$temp_dir/member/open/protected"
grep -Fx 'Team public content' "$temp_dir/member/open/public.txt"

for path in '/private/secret.txt' '/!svn/rvr/1/private/secret.txt'; do
  test "$(curl -s -u member:member-fixture -o /dev/null -w '%{http_code}' "$team$path")" = 403
done
test "$(curl -s -u member:member-fixture -o /dev/null -w '%{http_code}' "$origin/_repos/team/_dump")" = 403
test "$(curl -s -u member:member-fixture -o /dev/null -w '%{http_code}' "$origin/svn/isolated")" = 403

printf 'Member edit\n' >"$temp_dir/member/open/public.txt"
svn_as member commit -m 'Allowed subtree edit' "$temp_dir/member/open"
svn_as admin cat "$team/open/public.txt" | grep -Fx 'Member edit'
printf 'Denied edit\n' >"$temp_dir/member/public/read-only.txt"
if svn_as member commit -m 'Must fail' "$temp_dir/member/public"; then exit 1; fi
svn_as admin cat "$team/public/read-only.txt" | grep -Fx 'Read only'
if svn_as member copy "$team/private" "$team/open/private-copy" -m 'Must fail'; then exit 1; fi
if svn_as reader mkdir "$team/open/reader-dir" -m 'Must fail'; then exit 1; fi
if svn_as member copy "$team/open" "$team/open/partial-copy" -m 'Must fail'; then exit 1; fi
svn_as member checkout "$team" "$temp_dir/delete-copy"
svn_as member delete "$temp_dir/delete-copy/open"
if svn_as member commit -m 'Must not remove restricted child' "$temp_dir/delete-copy"; then exit 1; fi
svn_as admin cat "$team/open/protected/child.txt" | grep -Fx 'Restricted child'


svn_as admin checkout "$legacy" "$temp_dir/project-wc"
printf 'Legacy content\n' >"$temp_dir/project-wc/legacy.txt"
svn_as admin add "$temp_dir/project-wc/legacy.txt"
svn_as admin commit -m 'Legacy repository isolated' "$temp_dir/project-wc"
curl -fsS -u admin:admin-fixture -X POST "$origin/_repos/project/_cleanup?mode=apply" >/dev/null
svn_as member cat "$team/open/public.txt" | grep -Fx 'Member edit'
SVN_AUTH=admin:admin-fixture python3 scripts/svn-dump.py dump "$origin/_repos/team" "$temp_dir/team-export.dump"
svnadmin create "$temp_dir/restored"
svnadmin load -q "$temp_dir/restored" <"$temp_dir/team-export.dump"
svnadmin verify -q "$temp_dir/restored"
svnlook cat "$temp_dir/restored" private/secret.txt | grep -Fx 'Restricted bytes'
