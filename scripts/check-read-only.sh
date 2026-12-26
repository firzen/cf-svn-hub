#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
temp_dir=$(mktemp -d)
export SVN_STATE_DIR="$temp_dir/storage"
remote_origin=${SVN_TEST_ORIGIN:-}
server_pid=
cleanup() {
  stop_server
  rm -rf "$temp_dir"
}
stop_server() {
  if [[ -n "$server_pid" ]]; then
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
    server_pid=
  fi
}
start_server() {
  : >"$temp_dir/url"
  node scripts/serve-read-only.mjs >"$temp_dir/url" &
  server_pid=$!
  for attempt in {1..100}; do
    if grep -q "^http:" "$temp_dir/url"; then break; fi
    sleep 0.1
  done
  origin=$(grep "^http:" "$temp_dir/url" | head -1)
  url="$origin/svn/project"
}
trap cleanup EXIT
if [[ -n "$remote_origin" ]]; then
  [[ "$remote_origin" == https://* ]] || { echo "SVN_TEST_ORIGIN must use HTTPS" >&2; exit 1; }
  : "${SVN_AUTH:?Set the deployed test Worker credential}"
  origin=${remote_origin%/}
  url="$origin/svn/project"
else
  export SVN_AUTH=demo:local-demo-only
  npx --no-install vite build
  start_server
fi

if [[ ${SVN_TEST_TREE:-0} == only || ${SVN_TEST_HISTORY:-0} == only ]]; then
  : "${remote_origin:?Scenario-only mode requires an initialized HTTPS test instance}"
  test "$(curl -s -o /dev/null -w '%{http_code}' "$url")" = 401
else
  svnadmin create "$temp_dir/source"
  svn checkout -q "file://$temp_dir/source" "$temp_dir/source-working-copy"
  source_file="$temp_dir/source-working-copy/仓库 & notes.txt"
  printf 'First version.\n' >"$source_file"
  svn add -q "$source_file"
  svn commit -q -m 'Import notes' "$temp_dir/source-working-copy"
  printf 'Second version.\n' >"$source_file"
  svn commit -q -m 'Update notes' "$temp_dir/source-working-copy"
  python3 scripts/export-snapshots.py "$temp_dir/source" >"$temp_dir/manifest.json"

  test "$(curl -s -o /dev/null -w '%{http_code}' "$url")" = 401
  if [[ ${SVN_TEST_RESUME:-0} != 1 ]]; then
    test "$(curl -s -u "$SVN_AUTH" -o /dev/null -w '%{http_code}' "$url")" = 404
  fi
  seed() {
    curl -sS -u "$SVN_AUTH" -X PUT --data-binary @"$temp_dir/manifest.json" \
      -o /dev/null -w '%{http_code}' "$origin/_seed"
  }
  if [[ ${SVN_TEST_RESUME:-0} != 1 ]]; then
    test "$(seed)" = 201
  fi
  test "$(seed)" = 409
  if [[ -z "$remote_origin" ]]; then
    stop_server
    start_server
  fi

fi

if [[ -n "$remote_origin" && -n ${SVN_TEST_PROXY:-} ]]; then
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

svn_read() {
  svn "$@" --non-interactive --no-auth-cache --config-dir "$temp_dir/svn-config" \
    --username "${SVN_AUTH%%:*}" --password "${SVN_AUTH#*:}"
}
if [[ ${SVN_TEST_TREE:-0} != only && ${SVN_TEST_HISTORY:-0} != only ]]; then
  working_copy="$temp_dir/working-copy"
  svn_read info --show-item revision "$url" | grep -Fx 2
  svn_read ls "$url" | grep -Fx '仓库 & notes.txt'
  svn_read cat "$url/%E4%BB%93%E5%BA%93%20%26%20notes.txt" | grep -Fx 'Second version.'
  svn_read checkout -r 1 "$url" "$working_copy"
  grep -Fx 'First version.' "$working_copy/仓库 & notes.txt"
  svn_read update "$working_copy"
  grep -Fx 'Second version.' "$working_copy/仓库 & notes.txt"
  svn_read update -r 0 "$working_copy"
  test ! -e "$working_copy/仓库 & notes.txt"
  svn_read update "$working_copy"
  grep -Fx 'Second version.' "$working_copy/仓库 & notes.txt"
  svn_read log "$url" | grep -Fx 'Update notes'
  test "$(curl -s -u "$SVN_AUTH" -o /dev/null -w '%{http_code}' -X PUT "$url/file")" = 405
  test "$(curl -s -u "$SVN_AUTH" -o /dev/null -w '%{http_code}' -X PUT "$url")" = 405

  if [[ ${SVN_TEST_WRITE:-0} == 1 ]]; then
    stale_copy="$temp_dir/stale-copy"
    svn_read checkout "$url" "$stale_copy"
    printf 'Third version.\n' >"$working_copy/仓库 & notes.txt"
    svn_read commit -m 'Modify notes' "$working_copy"
    svn_read cat "$url/%E4%BB%93%E5%BA%93%20%26%20notes.txt" | grep -Fx 'Third version.'
    printf 'Stale content.\n' >"$stale_copy/仓库 & notes.txt"
    if svn_read commit -m 'Stale edit' "$stale_copy" >"$temp_dir/conflict" 2>&1; then
      echo "Expected the stale commit to fail" >&2
      exit 1
    fi
    grep -Ei 'out of date|out-of-date' "$temp_dir/conflict"
    test "$(svn_read info --show-item revision "$url")" = 3

    printf '\000\377binary\000' >"$temp_dir/expected.bin"
    cp "$temp_dir/expected.bin" "$working_copy/added.bin"
    svn_read add --no-auto-props "$working_copy/added.bin"
    svn_read propdel svn:mime-type "$working_copy/added.bin"
    svn_read commit -m 'Add binary' "$working_copy"
    svn_read cat "$url/added.bin" >"$temp_dir/actual.bin"
    cmp "$temp_dir/expected.bin" "$temp_dir/actual.bin"
    svn_read delete "$working_copy/added.bin"
    svn_read commit -m 'Delete binary' "$working_copy"
    test "$(svn_read ls "$url")" = '仓库 & notes.txt'
    svn_read log "$url" | grep -Fx 'Delete binary'
    test "$(svn_read info --show-item revision "$url")" = 5

    if [[ -z "$remote_origin" ]]; then
      stop_server
      start_server
      test "$(svn_read info --show-item revision "$url")" = 5
      svn_read cat -r 4 "$url/added.bin@4" >"$temp_dir/actual.bin"
      cmp "$temp_dir/expected.bin" "$temp_dir/actual.bin"
      txn_id=$(curl -fsS -u "$SVN_AUTH" -D - -o /dev/null --data '( create-txn )' "$url/!svn/me" |
        awk 'tolower($1) == "svn-txn-name:" { gsub(/\r/, "", $2); print $2 }')
      test -n "$txn_id"
      curl -fsS -u "$SVN_AUTH" -X PROPPATCH -o /dev/null --data \
        '<D:propertyupdate xmlns:D="DAV:" xmlns:S="http://subversion.tigris.org/xmlns/svn/"><D:set><D:prop><S:log>Retry check</S:log></D:prop></D:set></D:propertyupdate>' \
        "$url/!svn/txn/$txn_id"
      curl -fsS -u "$SVN_AUTH" -X PUT -H 'Content-Type: text/plain' -o /dev/null --data 'retry check' \
        "$url/!svn/txr/$txn_id/retry.txt"
      merge="<D:merge xmlns:D=\"DAV:\"><D:source><D:href>/svn/project/!svn/txn/$txn_id</D:href></D:source></D:merge>"
      curl -fsS -u "$SVN_AUTH" -X MERGE --data "$merge" "$url" >"$temp_dir/first-merge"
      stop_server
      start_server
      curl -fsS -u "$SVN_AUTH" -X MERGE --data "$merge" "$url" >"$temp_dir/retried-merge"
      cmp "$temp_dir/first-merge" "$temp_dir/retried-merge"
      test "$(svn_read info --show-item revision "$url")" = 6
    fi
  fi

fi

if [[ ${SVN_TEST_TREE:-0} == 1 || ${SVN_TEST_TREE:-0} == only ]]; then
  tree_copy="$temp_dir/tree-copy"
  reader_copy="$temp_dir/reader-copy"
  svn_read checkout "$url" "$tree_copy"
  svn_read checkout "$url" "$reader_copy"
  svn_read mkdir "$tree_copy/目录" "$tree_copy/目录/nested"
  printf 'Nested contents.\n' >"$tree_copy/目录/nested/note.txt"
  svn_read add "$tree_copy/目录/nested/note.txt"
  svn_read propset team:label 'Team & notes' "$tree_copy/目录"
  svn_read propset svn:mime-type text/plain "$tree_copy/目录/nested/note.txt"
  svn_read propset team:label 'Original' "$tree_copy/目录/nested/note.txt"
  printf '\000\377property\000' >"$temp_dir/property.bin"
  svn_read propset -F "$temp_dir/property.bin" team:binary "$tree_copy/目录/nested/note.txt"
  svn_read commit -m 'Add nested tree and properties' "$tree_copy"
  first_tree_revision=$(svn_read info --show-item revision "$url")
  tree_url="$url/%E7%9B%AE%E5%BD%95"
  file_url="$tree_url/nested/note.txt"
  svn_read ls -R "$tree_url" | grep -Fx 'nested/note.txt'
  svn_read propget team:label "$tree_url" | grep -Fx 'Team & notes'
  svn_read propget team:label "$file_url" | grep -Fx 'Original'
  svn_read propget --strict team:binary "$file_url" >"$temp_dir/property-remote.bin"
  cmp "$temp_dir/property.bin" "$temp_dir/property-remote.bin"
  svn_read update "$reader_copy"
  grep -Fx 'Nested contents.' "$reader_copy/目录/nested/note.txt"
  svn_read propget svn:mime-type "$reader_copy/目录/nested/note.txt" | grep -Fx text/plain
  svn_read propget team:label "$reader_copy/目录" | grep -Fx 'Team & notes'
  svn_read propget --strict team:binary "$reader_copy/目录/nested/note.txt" >"$temp_dir/property-local.bin"
  cmp "$temp_dir/property.bin" "$temp_dir/property-local.bin"

  svn_read propset team:label 'Revised' "$tree_copy/目录/nested/note.txt"
  svn_read propdel team:label "$tree_copy/目录"
  svn_read commit -m 'Change file property and remove directory property' "$tree_copy"
  svn_read update "$reader_copy"
  svn_read propget team:label "$reader_copy/目录/nested/note.txt" | grep -Fx Revised
  if svn_read propget team:label "$reader_copy/目录"; then exit 1; fi
  svn_read propget -r "$first_tree_revision" team:label "$file_url" | grep -Fx Original

  # Normalize SVN bases before recursively deleting a directory changed in several commits.
  rm -rf "$tree_copy"
  svn_read checkout "$url" "$tree_copy"
  svn_read delete "$tree_copy/目录"
  svn_read commit -m 'Delete nested tree' "$tree_copy"
  svn_read update "$reader_copy"
  test ! -e "$reader_copy/目录"
  svn_read cat -r "$first_tree_revision" "$file_url@$first_tree_revision" | grep -Fx 'Nested contents.'
fi

if [[ ${SVN_TEST_HISTORY:-0} == 1 || ${SVN_TEST_HISTORY:-0} == only ]]; then
  history_copy="$temp_dir/history-copy"
  second_copy="$temp_dir/history-reader"
  svn_read checkout "$url" "$history_copy"
  svn_read checkout "$url" "$second_copy"
  svn_read mkdir "$history_copy/history-source"
  printf 'Original content.\n' >"$history_copy/history-source/note.txt"
  svn_read add "$history_copy/history-source/note.txt"
  svn_read propset team:label source "$history_copy/history-source/note.txt"
  svn_read commit -m 'Create copy history source' "$history_copy"
  source_revision=$(svn_read info --show-item revision "$url")
  svn_read update "$second_copy"
  svn_read copy "$history_copy/history-source" "$history_copy/history-copy"
  svn_read commit -m 'Copy directory with history' "$history_copy"
  copy_revision=$(svn_read info --show-item revision "$url")
  test "$(svn_read info --show-item revision "$history_copy/history-copy")" = "$copy_revision"
  test "$(svn_read info --show-item revision "$history_copy")" -lt "$copy_revision"
  svn_read update "$history_copy"
  test "$(svn_read info --show-item revision "$history_copy")" = "$copy_revision"
  svn_read propget team:label "$history_copy/history-copy/note.txt" | grep -Fx source
  svn_read cat -r "$source_revision" "$url/history-copy/note.txt@$copy_revision" | grep -Fx 'Original content.'
  svn_read log "$url/history-copy/note.txt" | grep -Fx 'Create copy history source'
  svn_read log --stop-on-copy "$url/history-copy/note.txt" >"$temp_dir/copy-log"
  grep -Fx 'Copy directory with history' "$temp_dir/copy-log"
  if grep -Fxq 'Create copy history source' "$temp_dir/copy-log"; then exit 1; fi
  svn_read log -v -r "$copy_revision" "$url" | grep -F "/history-copy (from /history-source:$source_revision)"

  printf 'New content.\n' >"$second_copy/history-source/note.txt"
  svn_read commit -m 'Modify source in mixed working copy' "$second_copy"
  source_change=$(svn_read info --show-item revision "$url")
  test "$(svn_read info --show-item revision "$second_copy/history-source/note.txt")" -gt \
    "$(svn_read info --show-item revision "$second_copy")"
  svn_read update "$second_copy"
  grep -Fx 'New content.' "$second_copy/history-source/note.txt"
  grep -Fx 'Original content.' "$second_copy/history-copy/note.txt"
  svn_read copy "$url/history-copy/note.txt" "$url/history-file.txt" -m 'Copy file with history'
  svn_read cat "$url/history-file.txt" | grep -Fx 'Original content.'
  svn_read log "$url/history-file.txt" | grep -Fx 'Create copy history source'

  svn_read update "$history_copy"
  svn_read move "$history_copy/history-file.txt" "$history_copy/history-moved.txt"
  svn_read commit -m 'Move file with history' "$history_copy"
  svn_read cat "$url/history-moved.txt" | grep -Fx 'Original content.'
  svn_read log "$url/history-moved.txt" | grep -Fx 'Create copy history source'
  svn_read blame "$url/history-moved.txt" | grep -E "^[[:space:]]*$source_revision[[:space:]]+demo[[:space:]]+Original content\."
  switch_copy="$temp_dir/switch-copy"
  svn_read checkout "$url/history-source" "$switch_copy"
  grep -Fx 'New content.' "$switch_copy/note.txt"
  svn_read switch "$url/history-copy" "$switch_copy"
  grep -Fx 'Original content.' "$switch_copy/note.txt"
  test "$(svn_read info --show-item url "$switch_copy")" = "$url/history-copy"
  svn_read merge -c "$source_change" "$url/history-source" "$switch_copy"
  grep -Fx 'New content.' "$switch_copy/note.txt"
  svn_read revert "$switch_copy/note.txt"

  svn_read update "$history_copy"
  svn_read propset svn:externals '^/history-copy external' "$history_copy/history-source"
  svn_read commit -m 'Set external' "$history_copy"
  svn_read checkout "$url/history-source" "$temp_dir/external-copy"
  svn_read propget svn:externals "$temp_dir/external-copy"
  grep -Fx 'Original content.' "$temp_dir/external-copy/external/note.txt"
  svn_read checkout --ignore-externals --depth immediates "$url" "$temp_dir/immediate-copy"
  test -d "$temp_dir/immediate-copy/history-copy"
  test ! -e "$temp_dir/immediate-copy/history-copy/note.txt"
  svn_read update --ignore-externals "$temp_dir/immediate-copy"
  test ! -e "$temp_dir/immediate-copy/history-copy/note.txt"
  svn_read update --ignore-externals --set-depth infinity "$temp_dir/immediate-copy"
  grep -Fx 'Original content.' "$temp_dir/immediate-copy/history-copy/note.txt"
  svn_read update --ignore-externals "$history_copy"
  svn_read delete "$history_copy/history-copy" "$history_copy/history-source" "$history_copy/history-moved.txt"
  svn_read commit -m 'Delete history test paths' "$history_copy"
  svn_read cat -r "$source_revision" "$url/history-copy/note.txt@$copy_revision" | grep -Fx 'Original content.'
fi

if [[ ${SVN_TEST_ACCESS:-0} == 1 ]]; then
  [[ -z "$remote_origin" ]]
  export SVN_MEMBERS
  SVN_MEMBERS=$(node --input-type=module - <<'JS'
import { createHash } from "node:crypto";
console.log(JSON.stringify([["demo", "admin", "local-demo-only"], ["reader", "read", "local-reader"],
  ["writer", "write", "local-writer"]].map(([username, role, token]) => ({
  username, role, tokenSha256: createHash("sha256").update(token).digest("hex"),
}))));
JS
)
  stop_server
  start_server
  SVN_AUTH=reader:local-reader svn_read ls "$url" | grep -Fx '仓库 & notes.txt'
  test "$(curl -s -u reader:local-reader -o /dev/null -w '%{http_code}' --data '( create-txn )' "$url/!svn/me")" = 403
  test "$(curl -s -u writer:local-writer -o /dev/null -w '%{http_code}' -X PUT "$origin/_seed")" = 403
  for member in reader:local-reader writer:local-writer; do
    test "$(curl -s -u "$member" -o /dev/null -w '%{http_code}' -X POST "$origin/_cleanup?mode=apply")" = 403
    test "$(curl -s -u "$member" -o /dev/null -w '%{http_code}' "$origin/_dump")" = 403
    test "$(curl -s -u "$member" -o /dev/null -w '%{http_code}' "$origin/_dump/object?key=unknown")" = 403
  done
  txn_id=$(curl -fsS -u writer:local-writer -D - -o /dev/null --data '( create-txn )' "$url/!svn/me" |
    awk 'tolower($1) == "svn-txn-name:" { gsub(/\r/, "", $2); print $2 }')
  test -n "$txn_id"
  test "$(curl -s -u "$SVN_AUTH" -o /dev/null -w '%{http_code}' -X DELETE "$url/!svn/txn/$txn_id")" = 404

  access_copy="$temp_dir/access-copy"
  SVN_AUTH=writer:local-writer svn_read checkout "$url" "$access_copy"
  printf 'Member content.\n' >"$access_copy/仓库 & notes.txt"
  SVN_AUTH=writer:local-writer svn_read commit -m 'Member commit' "$access_copy"
  test "$(svn_read info --show-item last-changed-author "$url")" = writer
  SVN_MEMBERS=$(printf '%s' "$SVN_MEMBERS" | python3 -c 'import json,sys; print(json.dumps([m for m in json.load(sys.stdin) if m["username"] != "writer"]))')
  stop_server
  start_server
  test "$(curl -s -u writer:local-writer -o /dev/null -w '%{http_code}' "$url")" = 401
  SVN_AUTH=reader:local-reader svn_read cat "$url/%E4%BB%93%E5%BA%93%20%26%20notes.txt" | grep -Fx 'Member content.'
fi

if [[ ${SVN_TEST_SPARSE:-0} == 1 ]]; then
  sparse_copy="$temp_dir/sparse-copy"
  svn_read checkout --depth empty "$url" "$sparse_copy"
  test ! -e "$sparse_copy/仓库 & notes.txt"
  svn_read update --set-depth files "$sparse_copy"
  test -f "$sparse_copy/仓库 & notes.txt"
  svn_read update --set-depth empty "$sparse_copy"
  test ! -e "$sparse_copy/仓库 & notes.txt"
  svn_read update --set-depth infinity "$sparse_copy"
  test -f "$sparse_copy/仓库 & notes.txt"
fi

if [[ ${SVN_TEST_LOCKS:-0} == 1 ]]; then
  lock_copy="$temp_dir/lock-copy"
  other_copy="$temp_dir/other-copy"
  svn_read checkout "$url" "$lock_copy"
  svn_read checkout "$url" "$other_copy"
  lock_file="$lock_copy/仓库 & notes.txt"
  svn_read lock -m 'Exclusive edit' "$lock_file"
  svn_read info "$url/%E4%BB%93%E5%BA%93%20%26%20notes.txt" | grep -Fx 'Lock Comment (1 line):'
  printf 'Unowned lock edit.\n' >"$other_copy/仓库 & notes.txt"
  if svn_read commit -m 'Blocked by lock' "$other_copy" >"$temp_dir/lock-conflict" 2>&1; then
    echo "Expected commit without lock token to fail" >&2
    exit 1
  fi
  printf 'Owner edit.\n' >"$lock_file"
  svn_read commit --no-unlock -m 'Edit while retaining lock' "$lock_copy"
  svn_read unlock "$lock_file"
  svn_read cat "$url/%E4%BB%93%E5%BA%93%20%26%20notes.txt" | grep -Fx 'Owner edit.'
fi

if [[ ${SVN_TEST_CLEANUP:-0} == 1 ]]; then
  [[ -z "$remote_origin" ]]
  new_transaction() {
    curl -fsS -u "$SVN_AUTH" -D - -o /dev/null --data '( create-txn )' "$url/!svn/me" |
      awk 'tolower($1) == "svn-txn-name:" { gsub(/\r/, "", $2); print $2 }'
  }
  report_cleanup() {
    curl -fsS -u "$SVN_AUTH" -X POST "$origin/_cleanup$1" |
      python3 -c 'import json,sys; print(len(json.load(sys.stdin)["objects"]))'
  }
  existing_orphans=$(report_cleanup '')
  abandoned=$(new_transaction)
  active=$(new_transaction)
  test -n "$abandoned" && test -n "$active"
  for txn_id in "$abandoned" "$active"; do
    curl -fsS -u "$SVN_AUTH" -X PUT -H 'Content-Type: text/plain' --data 'Unique staged content' \
      -o /dev/null "$url/!svn/txr/$txn_id/staged.txt"
  done
  curl -fsS -u "$SVN_AUTH" -X DELETE -o /dev/null "$url/!svn/txn/$abandoned"
  test "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$origin/_cleanup?mode=apply")" = 401
  test "$(curl -s -u wrong:invalid -o /dev/null -w '%{http_code}' -X POST "$origin/_cleanup?mode=apply")" = 401
  test "$(report_cleanup '')" = "$((existing_orphans + 1))"
  test "$(report_cleanup '')" = "$((existing_orphans + 1))"
  test "$(report_cleanup '?mode=apply')" = "$((existing_orphans + 1))"
  test "$(report_cleanup '')" = 0

  curl -fsS -u "$SVN_AUTH" -X PROPPATCH -o /dev/null --data \
    '<D:propertyupdate xmlns:D="DAV:" xmlns:S="http://subversion.tigris.org/xmlns/svn/"><D:set><D:prop><S:log>Protected staged file</S:log></D:prop></D:set></D:propertyupdate>' \
    "$url/!svn/txn/$active"
  curl -fsS -u "$SVN_AUTH" -X MERGE -o /dev/null --data \
    "<D:merge xmlns:D=\"DAV:\"><D:source><D:href>/svn/project/!svn/txn/$active</D:href></D:source></D:merge>" "$url"
  svn_read cat "$url/staged.txt" | grep -Fx 'Unique staged content'
  svn_read cat -r 1 "$url/%E4%BB%93%E5%BA%93%20%26%20notes.txt@1" | grep -Fx 'First version.'
  test "$(report_cleanup '?mode=apply')" = 0
fi
