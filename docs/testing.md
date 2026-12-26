# Local development and testing

## Run the dashboard locally

Install Node.js, npm, and the SVN command-line client. Run these commands from the project root.

```sh
npm ci
npx vite build
PORT=8787 SVN_REPOSITORIES='{}' SVN_STATE_DIR=.cloudflare/local-data node scripts/serve-read-only.mjs
```

Open the [local dashboard](http://127.0.0.1:8787/admin/). If neither `SVN_AUTH` nor `SVN_MEMBERS` is set, the local server accepts username `demo` and token `local-demo-only`. Use these credentials only for local testing. The command above persists state in `.cloudflare/local-data`. Omit `SVN_STATE_DIR` for temporary state.

In **Repositories**, create an empty repository named `team`. In another terminal, run the following commands. Enter the token when SVN asks for a password.

```sh
svn checkout http://127.0.0.1:8787/svn/team team --username demo --no-auth-cache
cd team
echo 'Hello SVN' > hello.txt
svn add hello.txt
svn commit -m "First commit" --username demo --no-auth-cache
svn log -l 1 --username demo --no-auth-cache
```

## Verify the SVN protocol

Install Node.js, Python 3, Subversion tools, and curl. Run `npm ci` and then `npm run check` from the project root. The local suite uses persistent Durable Objects and R2 in a local Workers runtime. It restarts the runtime to verify that the standard SVN client can still read published history.

Use these environment variables with `npm run check`. Combine flags to exercise several features in one run.

| Flag | Coverage |
| --- | --- |
| `SVN_TEST_WRITE=1` | SVN 1.14 commits, text edits, binary additions, deletion, stale commits, and historical reads after restart |
| `SVN_TEST_TREE=1` | Nested folders, versioned properties, recursive listings, updates, and historical reads after property changes or deletion |
| `SVN_TEST_HISTORY=1` | Mixed-revision updates and same-repository copies of files and folders, including history across copies |
| `SVN_TEST_ACCESS=1` | Local member roles and token revocation |
| `SVN_TEST_SPARSE=1` | Sparse checkout and working copy depth changes |
| `SVN_TEST_LOCKS=1` | File locks, blocked commits, and unlocks |
| `SVN_TEST_CLEANUP=1` | Local cleanup of unused data |

The server accepts basic SVN HTTP v2 commit transactions and svndiff0. After writing content to R2, it checks conflicts and publishes the revision in one Durable Object transaction. Retrying a published transaction returns the existing result.

Client coverage includes working copy moves, switching an entire directory working copy, merging a specific revision, basic blame, and same-repository directory externals. Merge tracking and automatic reintegration are pending. Blame limits each file history report to 8 MiB of cumulative fulltext and excludes attribution through merges.

## Run tests against a deployment

**Use an isolated test instance. These tests write data and leave revisions in history.** Set `SVN_TEST_ORIGIN` to its HTTPS origin and `SVN_AUTH` to the test admin's `username:token`. If needed, use `SVN_TEST_PROXY` for the SVN client's HTTP proxy.

- Start with an uninitialized test repository. The default `npm run check` imports a temporary SVN fixture. A published repository rejects another initialization.
- For an existing standard fixture at r2, set `SVN_TEST_RESUME=1` with `SVN_TEST_WRITE=1` to run commit checks.
- For an initialized HTTPS instance, use `SVN_TEST_TREE=only` or `SVN_TEST_HISTORY=only` to run individual scenarios. These create test paths and commit their removal at the end.

## Dashboard and repository isolation

| Command | Coverage |
| --- | --- |
| `npm run check:panel` | Browser regression tests on a temporary local instance. Uses Chrome by default. Set `CHROME_BIN` to select another Chromium executable. |
| `bash scripts/check-admin.sh` | Dashboard responses, member and repository APIs, and configuration changes verified with SVN commands |
| `bash scripts/check-repositories.sh` | Repository isolation, folder permissions, historical access, recursive deletion protection, and separate exports |
| `node scripts/check-cleanup.mjs` | Protection of referenced files during cleanup |

## Migration tests

Run `bash scripts/check-dump.sh` to round-trip a native SVN repository through CF SVN Hub and back. Add `SVN_TEST_LARGE_DUMP=1` to exercise a repository larger than 16 MiB, more than 100 path changes in a revision, and byte comparisons for mixed file sizes.

Remote round-trip tests require an empty instance. Set `CF_SVN_DUMP_TEST=1` when deploying to select the separate `cf-svn-hub-dump-test` Worker and `cf-svn-hub-dump-test-files` bucket. Configure a test admin token, set `SVN_TEST_ORIGIN` and `SVN_AUTH`, and run the dump test. Use `SVN_TEST_PROXY` if needed.

## Performance tests

```sh
npx vite build
node scripts/check-performance.mjs
python3 scripts/bench-svn.py
SVN_BENCH_MS=230 SVN_BENCH_SIZES=100,500 python3 scripts/bench-svn.py
```

The benchmark uses temporary local repositories with distinct file contents. A local proxy delays each HTTP request by 40 ms by default. The script measures elapsed time and request counts for repository information, first checkout, an update with no changes, and a second checkout. It verifies every file in both working copies.

Rebuild each version before comparing results. The proxy buffers responses and the measurements include client disk writes. Measure a real deployment separately.

- **Bulk transfer.** The server returns properties and svndiff data in order in one REPORT. It reads up to five files of 64 KiB or less concurrently. Larger files stream in windows of up to 64 KiB, then batching resumes. Separate GET requests handle transfers above 1,000 files or clients that decline bulk delivery. These thresholds affect transport only.
- **File cache.** Each repository caches up to 4,096 files of at most 64 KiB each, capped at 4 MiB total. The server checks authorization before serving cached data. Cache misses require individual R2 reads.
- **Revision cache.** The server reads metadata and path changes in pages of 256 records and retains eight recently built trees. It attempts a checkpoint on initial publication or import and every 64 revisions thereafter. If the tree exceeds 1 MiB, the server replays changes from a previous checkpoint or from the revision log. Existing repositories need no reimport.
