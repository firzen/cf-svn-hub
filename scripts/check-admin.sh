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
remote=${SVN_TEST_ORIGIN:-}
if [[ -n "$remote" ]]; then
  origin=${remote%/}
  [[ "$origin" == https://* ]]
  : "${SVN_AUTH:?Set the administrator test credential}"
  if [[ -n ${SVN_TEST_PROXY:-} ]]; then
    for user in "${SVN_AUTH%%:*}" alice; do
      mkdir -p "$temp_dir/config-$user"
      python3 - <<'PYTHON' >"$temp_dir/config-$user/servers"
import os
from urllib.parse import urlparse
proxy = urlparse(os.environ["SVN_TEST_PROXY"])
if not proxy.hostname or not proxy.port or proxy.username or proxy.password:
    raise SystemExit("Expected an unauthenticated HTTP proxy with a host and port")
print("[global]")
print("http-proxy-host =", proxy.hostname)
print("http-proxy-port =", proxy.port)
PYTHON
    done
  fi
else
  export SVN_STATE_DIR="$temp_dir/storage"
  export SVN_AUTH=admin:local-admin-fixture
  start() {
    : >"$temp_dir/origin"
    node scripts/serve-read-only.mjs >"$temp_dir/origin" &
    pid=$!
    for attempt in {1..100}; do
      if grep -q '^http:' "$temp_dir/origin"; then break; fi
      sleep 0.1
    done
    read -r origin <"$temp_dir/origin"
  }
  npx --no-install vite build
  start
fi
status() {
  curl -sS -o /dev/null -w '%{http_code}' "$@"
}
test "$(status "$origin/admin")" = 401
curl -fsS -u "$SVN_AUTH" "$origin/admin" | grep -q '目录权限'
curl -fsS "$origin/admin/ui.js" >"$temp_dir/ui.js"
node --input-type=module --check <"$temp_dir/ui.js"
test "$(status -u "$SVN_AUTH" -X PUT -H 'Origin: https://example.invalid' -H 'Content-Type: application/json'   -d '{}' "$origin/admin/api/repositories/forbidden")" = 403

api() {
  local method=$1 path=$2 payload=$3
  curl -fsS -u "$SVN_AUTH" -X "$method" -H "Origin: $origin" -H 'Content-Type: application/json'     -d "$payload" "$origin/admin/api/$path"
}
svn_as() {
  local credential=$1
  shift
  svn "$@" --non-interactive --no-auth-cache --config-dir "$temp_dir/config-${credential%%:*}"     --username "${credential%%:*}" --password "${credential#*:}"
}
api PUT repositories/assets '{}' | python3 -c 'import json,sys; assert json.load(sys.stdin)["url"] == "/svn/assets"'
url="$origin/svn/assets"
test "$(svn_as "$SVN_AUTH" info --show-item revision "$url")" = 0
svn_as "$SVN_AUTH" checkout "$url" "$temp_dir/wc"
svn_as "$SVN_AUTH" mkdir "$temp_dir/wc/public" "$temp_dir/wc/restricted"
printf 'visible\n' >"$temp_dir/wc/public/notes.txt"
printf 'private\n' >"$temp_dir/wc/restricted/notes.txt"
svn_as "$SVN_AUTH" add "$temp_dir/wc/public/notes.txt" "$temp_dir/wc/restricted/notes.txt"
svn_as "$SVN_AUTH" commit -m 'Create admin test paths' "$temp_dir/wc"
api PUT repositories/assets '{}' >/dev/null
test "$(svn_as "$SVN_AUTH" info --show-item revision "$url")" = 1

token=$(api PUT members/alice '{"role":"write","create":true}' | python3 -c 'import json,sys; print(json.load(sys.stdin)["token"])')
member="alice:$token"
test "$(status -u "$member" "$origin/admin/api/")" = 403
test "$(status -u "$member" "$url")" = 403
rules='[{"path":"","user":"alice","access":"read"},{"path":"public","user":"alice","access":"write"},{"path":"restricted","user":"alice","access":"none"}]'
api PUT repositories/assets/rules "{\"expected\":[],\"rules\":$rules}" >/dev/null
test "$(status -u "$SVN_AUTH" -X PUT -H "Origin: $origin" -H 'Content-Type: application/json'   -d '{"expected":[],"rules":[]}' "$origin/admin/api/repositories/assets/rules")" = 409
svn_as "$member" cat "$url/public/notes.txt" | grep -Fx visible
test "$(status -u "$member" "$url/!svn/rvr/1/restricted/notes.txt")" = 403
svn_as "$member" checkout "$url/public" "$temp_dir/member"
printf 'member edit\n' >"$temp_dir/member/notes.txt"
svn_as "$member" commit -m 'Member write' "$temp_dir/member"
svn_as "$SVN_AUTH" cat "$url/public/notes.txt" | grep -Fx 'member edit'
api PUT members/alice '{"role":"read"}' >/dev/null
test "$(status -u "$member" -X POST -d '( create-txn )' "$url/!svn/me")" = 403

if [[ -z "$remote" ]]; then
  kill "$pid"
  wait "$pid" || true
  pid=
  start
  url="$origin/svn/assets"
fi
svn_as "$member" cat "$url/public/notes.txt" | grep -Fx 'member edit'
api PUT members/alice '{"role":"read","rotate":true}' >"$temp_dir/rotated"
test "$(status -u "$member" "$url")" = 401
rotated="alice:$(python3 -c 'import json,sys; print(json.load(sys.stdin)["token"])' <"$temp_dir/rotated")"
svn_as "$rotated" cat "$url/public/notes.txt" | grep -Fx 'member edit'
api DELETE members/alice '{}' >/dev/null
test "$(status -u "$rotated" "$url")" = 401
curl -fsS -u "$SVN_AUTH" "$origin/admin/api/" | python3 -c '
import json,sys
data=json.load(sys.stdin)
assert data["repositories"]["assets"] == []
assert all(member["username"] != "alice" and "tokenSha256" not in member for member in data["members"])
assert {"username": sys.argv[1], "role": "admin"} in data["members"]
' "${SVN_AUTH%%:*}"
api PUT repositories/import-target '{"initialize":false}' >/dev/null
test "$(status -u "$SVN_AUTH" "$origin/svn/import-target")" = 404
svnadmin create "$temp_dir/source"
svnadmin dump -q "$temp_dir/source" >"$temp_dir/import.dump"
python3 scripts/svn-dump.py load "$origin/_repos/import-target" "$temp_dir/import.dump"
test "$(svn_as "$SVN_AUTH" info --show-item repos-uuid "$origin/svn/import-target")" = "$(svnlook uuid "$temp_dir/source")"

# Destructive lifecycle tests must only run on this script's disposable local instance.
if [[ -z "$remote" ]]; then
  api PUT repositories/project '{}' >/dev/null
  printf 'root only\n' >"$temp_dir/root.txt"
  svn_as "$SVN_AUTH" import -m 'Root fixture' "$temp_dir/root.txt" "$origin/svn/project/root.txt"
  short=$(status -u "$SVN_AUTH" -X PUT -H "Origin: $origin" -H 'Content-Type: application/json' -d '{"role":"read","create":true,"token":"abcde"}' "$origin/admin/api/members/localuser")
  test "$short" = 400
  api PUT members/localuser '{"role":"read","create":true,"token":"test12"}' |
    python3 -c 'import json,sys; assert "token" not in json.load(sys.stdin)'
  svn_as localuser:test12 cat "$origin/svn/project/root.txt" | grep -Fx 'root only'
  api PUT members/localuser '{"role":"read","rotate":true,"token":"test34"}' >/dev/null
  test "$(status -u localuser:test34 "$origin/admin/api/repositories/project/browse")" = 403
  test "$(status -u localuser:test34 "$origin/admin/api/repositories/project/tree")" = 403
  test "$(status -u localuser:test34 "$origin/admin/repositories/project/files")" = 403
  curl -fsS -u "$SVN_AUTH" "$origin/admin/api/repositories/assets/tree" | python3 -c 'import json,sys; assert set(json.load(sys.stdin)["directories"]) == {"","restricted","public"}'
  test "$(status -u localuser:test34 "$origin/admin/api/repositories/project/download?path=root.txt")" = 403
  test "$(status -u "$SVN_AUTH" "$origin/admin/api/repositories/project/browse?path=..")" = 400
  test "$(status -u "$SVN_AUTH" "$origin/admin/api/repositories/project/download?path=root.txt&revision=0")" = 409
  test "$(status -u localuser:test12 "$origin/svn/project")" = 401
  svn_as localuser:test34 cat "$origin/svn/project/root.txt" | grep -Fx 'root only'
  trash_id() {
    curl -fsS -u "$SVN_AUTH" "$origin/admin/api/" | python3 -c 'import json,sys; print(json.load(sys.stdin)["trash"][0]["id"])'
  }
  for name in project assets; do
    base="repositories/$name"
    target="$origin/svn/$name"
    uuid=$(svn_as "$SVN_AUTH" info --show-item repos-uuid "$target")
    confirmation=$(printf '{"confirm":"%s","storageId":"%s"}' "$name" "$name")
    api DELETE "$base" "$confirmation" >/dev/null
    test "$(status -u "$SVN_AUTH" "$target")" = 404
    id=$(trash_id)
    api POST "$base/restore" "{\"id\":\"$id\"}" >/dev/null
    test "$(svn_as "$SVN_AUTH" info --show-item repos-uuid "$target")" = "$uuid"
    api DELETE "$base" "$confirmation" >/dev/null
    stale=$(printf '{"id":"%s","confirm":"%s"}' "$id" "$name")
    code=$(status -u "$SVN_AUTH" -X DELETE -H "Origin: $origin" -H 'Content-Type: application/json' -d "$stale" "$origin/admin/api/$base/purge")
    test "$code" = 409
    id=$(trash_id)
    api DELETE "$base/purge" "{\"id\":\"$id\",\"confirm\":\"$name\"}" | python3 -c 'import json,sys; assert not json.load(sys.stdin)["more"]'
    api PUT "$base" '{"create":true}' >/dev/null
    test "$(svn_as "$SVN_AUTH" info --show-item revision "$target")" = 0
    test "$(svn_as "$SVN_AUTH" info --show-item repos-uuid "$target")" != "$uuid"
    if [[ "$name" == project ]]; then
      svn_as "$SVN_AUTH" cat "$url/public/notes.txt" | grep -Fx 'member edit'
    fi
    svn_as "$SVN_AUTH" import -m 'New instance' "$temp_dir/root.txt" "$target/fresh.txt"
    svn_as "$SVN_AUTH" cat "$target/fresh.txt" | grep -Fx 'root only'
  done
fi
