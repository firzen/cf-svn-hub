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
if [[ -n ${SVN_TEST_ORIGIN:-} ]]; then
  origin=${SVN_TEST_ORIGIN%/}
  [[ "$origin" == https://* ]]
  : "${SVN_AUTH:?Set the administrator credential for the test Worker}"
  if [[ -n ${SVN_TEST_PROXY:-} ]]; then
    mkdir -p "$temp_dir/svn-config"
    python3 - <<'PYTHON' >"$temp_dir/svn-config/servers"
import os
from urllib.parse import urlparse
proxy = urlparse(os.environ["SVN_TEST_PROXY"])
if not proxy.hostname or not proxy.port or proxy.username or proxy.password:
    raise SystemExit("Expected an unauthenticated HTTP proxy with a host and port")
print("[global]")
print("http-proxy-host =", proxy.hostname)
print("http-proxy-port =", proxy.port)
PYTHON
  fi
else
  export SVN_STATE_DIR="$temp_dir/storage"
  export SVN_AUTH=demo:local-demo-only
  npx --no-install vite build
  node scripts/serve-read-only.mjs >"$temp_dir/origin" &
  pid=$!
  for attempt in {1..100}; do
    if grep -q '^http:' "$temp_dir/origin"; then break; fi
    sleep 0.1
  done
  read -r origin <"$temp_dir/origin"
fi
svnadmin create "$temp_dir/source"
source_url="file://$temp_dir/source"
printf 'Initial notes\n' >"$temp_dir/first"
printf 'New notes\n' >"$temp_dir/second"
printf '\000\377payload\000' >"$temp_dir/binary"
: >"$temp_dir/empty"
extra=()
if [[ ${SVN_TEST_LARGE_DUMP:-0} == 1 ]]; then
  dd if=/dev/zero of="$temp_dir/medium" bs=1024 count=180 2>/dev/null
  extra+=(put "$temp_dir/medium" "$source_url/trunk/medium")
  for number in 1 2 3; do
    dd if=/dev/zero of="$temp_dir/large-$number" bs=1048576 count=6 2>/dev/null
    printf '%s' "$number" >>"$temp_dir/large-$number"
    extra+=(put "$temp_dir/large-$number" "$source_url/trunk/large-$number")
  done
  python3 -c 'print("x" * 10000)' >"$temp_dir/large-property"
  for number in $(seq 1 105); do
    extra+=(put "$temp_dir/empty" "$source_url/trunk/empty-$number"
      propsetf team:padding "$temp_dir/large-property" "$source_url/trunk/empty-$number")
  done
fi
svnmucc -m 'Create source tree' mkdir "$source_url/trunk" mkdir "$source_url/branches" \
  put "$temp_dir/first" "$source_url/trunk/notes.txt" put "$temp_dir/binary" "$source_url/trunk/binary" \
  put "$temp_dir/empty" "$source_url/trunk/empty" propset team:label primary "$source_url/trunk" \
  ${extra[@]+"${extra[@]}"}
svnmucc -m 'Copy branch and edit' cp 1 "$source_url/trunk" "$source_url/branches/example" \
  put "$temp_dir/second" "$source_url/branches/example/notes.txt" rm "$source_url/branches/example/empty"
svnmucc -m 'Replace original node' rm "$source_url/trunk/notes.txt" \
  put "$temp_dir/second" "$source_url/trunk/notes.txt"
printf 'release note\n' >"$temp_dir/revprop"
svnadmin setrevprop "$temp_dir/source" -r 2 team:note "$temp_dir/revprop"
svnadmin dump -q --deltas "$temp_dir/source" >"$temp_dir/source.dump"
# Stage r0, then resume via the CLI. Replaying a batch must be harmless.
import_id=$(python3 -c 'import uuid; print(uuid.uuid4())')
fingerprint=$(shasum -a 256 "$temp_dir/source.dump" | awk '{print $1}')
uuid=$(svnlook uuid "$temp_dir/source")
curl -fsS -u "$SVN_AUTH" -X PUT -o /dev/null \
  --data "{\"uuid\":\"$uuid\",\"fingerprint\":\"$fingerprint\"}" "$origin/_import/$import_id/start"
svnadmin dump -q -r0 "$temp_dir/source" | PYTHONDONTWRITEBYTECODE=1 python3 -c '
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("converter", "scripts/svn-dump.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
snapshot = module.snapshots(sys.stdin.buffer)["revisions"][0]
snapshot.pop("files")
print(json.dumps({"sequence": 0, "revision": 0, "metadata": snapshot, "changes": [], "complete": True}))
' >"$temp_dir/r0.json"
for attempt in 1 2; do
  curl -fsS -u "$SVN_AUTH" -X PUT -o /dev/null --data-binary @"$temp_dir/r0.json" "$origin/_import/$import_id/batch"
done
test "$(curl -s -u "$SVN_AUTH" -o /dev/null -w '%{http_code}' "$origin/svn/project")" = 404
python3 scripts/svn-dump.py load "$origin" "$temp_dir/source.dump" --import-id "$import_id"
if python3 scripts/svn-dump.py load "$origin" "$temp_dir/source.dump" >"$temp_dir/duplicate" 2>&1; then
  echo "Expected load into an initialized repository to fail" >&2
  exit 1
fi
grep -F '409' "$temp_dir/duplicate"

svn_read() {
  svn "$@" --non-interactive --no-auth-cache --config-dir "$temp_dir/svn-config" \
    --username "${SVN_AUTH%%:*}" --password "${SVN_AUTH#*:}"
}
url="$origin/svn/project"
svn_read checkout "$url/branches/example" "$temp_dir/wc"
grep -Fx 'New notes' "$temp_dir/wc/notes.txt"
cmp "$temp_dir/binary" "$temp_dir/wc/binary"
test ! -e "$temp_dir/wc/empty"
svn_read propget team:label "$temp_dir/wc" | grep -Fx primary
svn_read cat -r 1 "$url/branches/example/notes.txt@2" | grep -Fx 'Initial notes'
svn_read log -v -r 2 "$url" | grep -F '/branches/example (from /trunk:1)'
test "$(svn_read info --show-item repos-uuid "$url")" = "$(svnlook uuid "$temp_dir/source")"
test "$(curl -s -o /dev/null -w '%{http_code}' "$origin/_dump")" = 401

python3 scripts/svn-dump.py dump "$origin" "$temp_dir/export.dump"
svnadmin create "$temp_dir/restored"
svnadmin load -q "$temp_dir/restored" <"$temp_dir/export.dump"
svnadmin verify -q "$temp_dir/restored"
test "$(svnlook uuid "$temp_dir/restored")" = "$(svnlook uuid "$temp_dir/source")"
test "$(svnlook youngest "$temp_dir/restored")" = 3
for revision in 0 1 2 3; do
  diff -u <(svnlook tree -r "$revision" "$temp_dir/source") <(svnlook tree -r "$revision" "$temp_dir/restored")
  diff -u <(svnlook author -r "$revision" "$temp_dir/source") <(svnlook author -r "$revision" "$temp_dir/restored")
  diff -u <(svnlook date -r "$revision" "$temp_dir/source") <(svnlook date -r "$revision" "$temp_dir/restored")
done
svnlook propget --revprop -r 2 "$temp_dir/restored" team:note | grep -Fx 'release note'
svnlook changed --copy-info -r 2 "$temp_dir/restored" | grep -F '(from trunk/:r1)'
diff -u <(svnlook cat -r 2 "$temp_dir/source" branches/example/notes.txt) \
  <(svnlook cat -r 2 "$temp_dir/restored" branches/example/notes.txt)
cmp "$temp_dir/binary" <(svnlook cat -r 2 "$temp_dir/restored" branches/example/binary)
test "$(svnlook propget -r 2 "$temp_dir/restored" team:label branches/example)" = primary
diff -u <(svnlook changed -r 3 "$temp_dir/source" | sort) <(svnlook changed -r 3 "$temp_dir/restored" | sort)

svn_read copy "$url/branches/example" "$url/branches/live" -m 'Copy on CF SVN Hub'
svn_read checkout "$url/branches/live" "$temp_dir/live"
printf 'Changed after import\n' >"$temp_dir/live/notes.txt"
svn_read commit -m 'Edit on CF SVN Hub' "$temp_dir/live"
python3 scripts/svn-dump.py dump "$origin" "$temp_dir/live.dump"
svnadmin create "$temp_dir/live-restored"
svnadmin load -q "$temp_dir/live-restored" <"$temp_dir/live.dump"
svnadmin verify -q "$temp_dir/live-restored"
test "$(svnlook youngest "$temp_dir/live-restored")" = 5
svnlook changed --copy-info -r 4 "$temp_dir/live-restored" | grep -F '(from branches/example/:r3)'
svnlook cat -r 5 "$temp_dir/live-restored" branches/live/notes.txt | grep -Fx 'Changed after import'
if [[ ${SVN_TEST_LARGE_DUMP:-0} == 1 ]]; then
  cmp "$temp_dir/medium" "$temp_dir/wc/medium"
  cmp "$temp_dir/medium" "$temp_dir/live/medium"
  cmp "$temp_dir/large-property" <(svnlook propget -r 4 "$temp_dir/live-restored" team:padding branches/live/empty-105)
  for number in 1 2 3; do
    cmp "$temp_dir/large-$number" "$temp_dir/wc/large-$number"
    cmp "$temp_dir/large-$number" "$temp_dir/live/large-$number"
    cmp "$temp_dir/large-$number" <(svnlook cat -r 4 "$temp_dir/live-restored" "branches/live/large-$number")
  done
fi
