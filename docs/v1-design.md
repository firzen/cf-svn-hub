# CF SVN Hub initial design

This document records the original single-repository proposal. The current implementation supports multiple repositories, a web dashboard, folder permissions, file locks, and cleanup. See [Deployment and operations](operations.md) for the current architecture and setup.

## Goals

Serve one organization and one private SVN repository per deployment using only Cloudflare Workers, Durable Objects, and R2. Members should be able to check out, update, commit, and inspect history over HTTPS with standard SVN 1.14 clients. Include StoneSVN in compatibility testing.

## Members and administrators

- Admins initialize the repository, grant access, and revoke tokens using deployment tools.
- Members connect with a repository URL, an individual username, and a personal token entered as the SVN password. The service uses HTTP Basic authentication over HTTPS and records the username as the revision author.
- Support read-only and read/write roles. Read-only members can check out, update, and inspect history. Verify credentials on every request and check transaction ownership for transaction operations.
- Defer the dashboard, self-service repository creation, path permissions, file locking, and legacy HTTP protocol support to later releases.

## Services and storage

| Service | Original responsibility |
| --- | --- |
| Worker | Accept HTTPS connections, route SVN operations, and stream requests and responses. |
| SQLite-backed Durable Object | Store the repository UUID, member permissions, token digests, revisions, path and property changes, transactions, and commit results in one instance per repository. |
| Private R2 bucket | Store immutable full file contents and retain all objects referenced by history. |

Keep path history and current state in SQLite. Record only the changes in each commit. When a client sends a delta, reconstruct the full file from the base content before writing it to R2. Validate recovery before enabling archival or garbage collection.

## SVN protocol scope

Implement Subversion's HTTP v2 protocol using standard client requests and Apache Subversion responses as references. Advertise only verified capabilities.

| Operation | Scope |
| --- | --- |
| Discovery | OPTIONS, repository root URL, UUID, youngest revision, and required property queries |
| Checkout and update | REPORT, file reads, mixed base revisions, and directory deletion |
| History | Logs, revision selection, and historical file reads required by the initial clients |
| Commit | Create a transaction, stage additions, modifications, deletions, properties, and file deltas, then publish with HTTP MERGE |

Moves and tags that retain history depend on copy operations that preserve ancestry. Include copy semantics in initial acceptance testing if early adopters need them. Return recognizable SVN errors for unsupported operations.

## Commit and recovery

1. Create a durable transaction with the member identity, base revision information, and expiration time.
2. Stage changes and write content to R2. Confirm successful uploads before recording the final object references.
3. In a single SQLite transaction, recheck permissions and detect stale paths. If the checks pass, allocate a revision number and store the revision, path changes, and transaction result.
4. Return success only after SQLite commits. If the client retries a published transaction, return the original result.
5. Let clients check the log after a lost response. Recover from durable state after a restart. A failed transaction must never publish a partial revision.

Serialize independent commits. Return an SVN out-of-date error for conflicting path or directory changes so members can update and retry. Remove expired transactions only when safe. Before reclaiming an R2 object, verify that no published revision or resumable transaction references it.

## Free allowances and acceptance criteria

All three services offer [free usage allowances](operations.md#cloudflare-free-allowances). Keep the Worker lightweight and handle protocol parsing, delta reconstruction, and transaction checks inside the Durable Object. Use prototype measurements to set file and batch limits.

Measure representative checkouts, updates, and batch commits. Track Worker requests and CPU time, Durable Object requests and duration, SQLite rows read and written, R2 operations, and storage growth over time. Compare usage with current Cloudflare allowances and account for R2 overage charges.

- Exercise checkout, update, commit, and log operations with the SVN 1.14 CLI and StoneSVN.
- Use two working copies to test mixed revisions, conflicting edits, and independent commits.
- Test Chinese paths, binary deltas, directory deletion, and property changes.
- Verify that read-only accounts cannot commit and revoked tokens cannot read or write.
- Simulate lost commit responses and restarts. Confirm published revisions remain complete and retries do not duplicate them.
- Restore a backup and check out both the latest revision and a specific historical revision.

Start with read-only protocol verification, then implement commits. Validate compatibility, recovery, and resource usage before adopting the service for daily work.

## References

- [Apache Subversion HTTP server implementation](https://github.com/apache/subversion/tree/trunk/subversion/mod_dav_svn)
- [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
- [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- [R2 pricing](https://developers.cloudflare.com/r2/pricing/)
