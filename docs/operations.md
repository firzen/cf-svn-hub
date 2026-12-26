# Deployment and operations

Deploy once per organization. The Worker handles HTTPS requests. One SQLite-backed Durable Object stores organization settings, and each repository gets its own SQLite-backed Durable Object on demand. All repositories share a private R2 bucket. Admins can create repositories in the dashboard without redeploying or signing in to Cloudflare.

## Cloudflare free allowances

**Workers, SQLite-backed Durable Objects, and R2 Standard all include free usage.** These allowances apply across the account. Creating another repository does not give it a separate quota.

| Service | Included usage | What to watch |
| --- | --- | --- |
| [Workers Free](https://developers.cloudflare.com/workers/platform/pricing/) | 100,000 requests per day and 10 ms of CPU time per invocation | A single SVN command can make several HTTP requests. |
| [Durable Objects on Workers Free](https://developers.cloudflare.com/durable-objects/platform/pricing/) | 100,000 requests and 13,000 GB-s of duration per day | Both the organization and repository objects handle requests. |
| [Durable Objects SQLite storage](https://developers.cloudflare.com/durable-objects/platform/pricing/) | 5 million row reads and 100,000 row writes per day, with 5 GB of total storage | Large imports can write many rows in one revision. |
| [R2 Standard](https://developers.cloudflare.com/r2/pricing/) | 10 GB-months of storage, 1 million Class A operations and 10 million Class B operations per month | Historical file versions use storage. Uploads and downloads count toward operation totals. |

A small team can stay within these allowances, but usage depends on repository history, file counts, and activity. Requests can fail when Workers Free or Durable Objects limits are reached. **R2 bills usage above its free tier.** The R2 allowance applies only to Standard storage. Check Cloudflare's linked pricing pages and account usage before a large migration.

## Deploy to Cloudflare

1. Enable R2 in the target account. Create a dedicated private bucket named `cf-svn-hub-files`. If you choose another name, update [cloudflare.config.ts](../cloudflare.config.ts).
2. Run the following commands from the project root. Confirm the account, Worker name, and bindings before the final deploy.

   ```sh
   npm ci
   npx cf auth login
   npx cf deploy --dry-run
   npx cf deploy
   ```

3. In the Cloudflare dashboard, open the variables and secrets for the `cf-svn-hub` Worker. Add an encrypted secret named `SVN_AUTH` with the value `username:random-token`. Use a long random ASCII token. Keep credentials out of source control.
4. For a new organization, set the text variable `SVN_REPOSITORIES` to `{}`. Save and deploy the settings. Omitting this variable creates a default configuration for `project` with a root write rule for all members, subject to their global roles.
5. Open `/admin/` on the deployed host and sign in with the admin username and token. Follow the [dashboard guide](../README.md#get-started). To migrate history, select **Wait for dump import**. Creating an empty repository publishes r0 and prevents a later dump import.

## Configure members and repositories

**After the first dashboard save, manage access in the dashboard.** That save copies the initial members, repositories, and rules into the `Management` object. Later changes to the bootstrap secrets do not reset existing accounts.

Before that first save, you can supply a JSON array in the `SVN_MEMBERS` secret instead of using `SVN_AUTH`. Each entry needs a `username`, a `role`, and a `tokenSha256` containing the lowercase hexadecimal SHA-256 digest of a unique random token. Give the original token to the member privately. Setting `SVN_MEMBERS` disables the bootstrap login from `SVN_AUTH`.

| Role | Access |
| --- | --- |
| `admin` | Manage repositories and members, read and write all repositories, and override locks. |
| `write` | Commit to authorized paths and manage personal file locks. |
| `read` | Check out, update, and read permitted history. |

To define repositories before the first save, set `SVN_REPOSITORIES` to a JSON object such as the following.

```json
{
  "project": [
    {"user":"*","path":"","access":"read"}
  ],
  "team": [
    {"user":"*","path":"","access":"read"},
    {"user":"alice","path":"docs","access":"write"},
    {"user":"*","path":"private","access":"none"}
  ]
}
```

- Repository names use lowercase letters, digits, and hyphens. New repositories have distinct R2 prefixes. The original `project` repository keeps its existing URL and storage location.
- A path is relative to the repository. An empty string means the root. The most specific rule wins. At the same path, an individual rule takes precedence over `*`. Members must be able to read every parent folder.
- Access levels are `none`, `read`, and `write`. A global role caps access. Undeclared repositories and paths without an applicable grant are inaccessible to ordinary members.
- Folder restrictions filter listings, checkouts, updates, and historical file reads. Repository logs and blame are unavailable to members with restricted visibility. Revocation cannot remove local copies.
- For `team`, use `/svn/team` in SVN clients and `/_repos/team` for [migration](migration.md). Root-level import, export, and cleanup endpoints target `project`.

## Use the dashboard

Sign in at `/admin/` with an admin account and personal token. Choose English or Simplified Chinese in the top right.

### Browse files and share URLs

Select a repository to see the latest revision in **Files**. A repository awaiting import opens **Settings** instead. Use the folder tree or breadcrumbs to navigate. Search filters only the current folder.

- **Copy URL** copies the SVN address for the current path without credentials or a pinned revision. The recipient still needs access. The browser address links to the dashboard view and can be bookmarked.
- For paths containing `@`, **Copy SVN command** appends a final `@` so SVN does not interpret part of the name as a peg revision.
- Preview UTF-8 text up to 512 KiB and PNG, JPEG, GIF, or WebP images up to 4 MiB. Download other files or larger previews. The browser is read-only.
- Right-click a row or select **···** to copy a path or URL, download a file, or inspect permissions. Browser navigation restores filters and scroll position within the session.

### Review access and rotate tokens

**Files** and **Permissions** share a folder tree. Select a folder to compare global roles, direct or inherited rules, and effective access. The dashboard blocks individual grants that cannot take effect. Check the preview for inherited changes before saving.

Select a member to review access across repositories. Creating a member from a repository adds them to the organization. Rules for all members in other repositories apply immediately.

In **Members**, select **Add member** or **Reset token**. Generated tokens appear once. For **Custom token**, enter the same 6–128 printable ASCII characters twice, without spaces. Prefer a long random token. The dashboard stores only the SHA-256 digest. A reset invalidates the old token immediately. Update the SVN client's saved password. Another admin must handle your own demotion, revocation, or token reset.

### Delete or restore a repository

1. In **Repositories**, select **Delete**, verify the name, and select **Move to Trash**.
2. SVN, import, and export stop accepting new requests. Trash retains the name, history, and rules indefinitely. Revoking a member also removes their individual rules from trashed repositories.
3. Choose **Restore** in **Trash** to bring back the original URL and history.

**Stop commits and imports and [export a backup](migration.md#export-and-restore) before permanent deletion.** In **Trash**, choose **Delete permanently** and type the full repository name. Deletion is irreversible once it starts. The dashboard removes R2 files and metadata in batches. If interrupted, refresh Trash and select **Resume deletion**. Reusing the name creates a new UUID and fresh history and permissions. Members need a new checkout.

## Clean up unused data

As an admin, send an HTTPS POST to `/_repos/team/_cleanup` to preview cleanup for `team`. Review the results before posting to `/_repos/team/_cleanup?mode=apply`. Each call scans up to 100 R2 objects and handles up to 100 expired transaction or import records. Pass `nextCursor` as the next request's `cursor`. Continue if `moreExpired` is true.

Staging records expire after 24 hours. Cleanup protects active uploads, valid transactions, and every published revision. A file deleted from the latest revision stays in R2 while any historical revision references it. Use a dedicated bucket.

Test locally with `node scripts/check-cleanup.mjs` and `SVN_TEST_CLEANUP=1 npm run check`.

## Troubleshoot checkout

Copy the SVN URL from **Files** and test with your own host, repository, and username.

```sh
svn info https://your-worker.example/svn/team --username alice --no-auth-cache
```

- **E170013 with E120108** indicates an interrupted connection. Check whether the dashboard opens on the same computer, then verify the hostname, HTTPS connection, and client network settings. The service does not require a proxy.
- **Repeated sign-in prompts** can indicate stale credentials. Use the member's username and current personal token. Update the saved password after a reset.
- **Access denied after sign-in** can indicate a missing grant. Confirm the repository is initialized and outside Trash. Check read access to the target and all parent folders.
