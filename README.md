# CF SVN Hub

Host private Subversion (SVN) repositories for your team on Cloudflare Workers, Durable Objects, and R2. Manage repositories, members, and folder permissions in a web dashboard. Your team can check out, update, and commit over HTTPS with standard SVN clients.

**All three Cloudflare services include free usage.** A small team can run CF SVN Hub at no cost within the [Workers, Durable Objects, and R2 allowances](docs/operations.md#cloudflare-free-allowances). R2 charges for usage above its free tier.

![Browse the Atlas repository and copy SVN URLs for files and folders](docs/images/files.png)

<details>
<summary>View repositories and folder permissions</summary>

![Repository list with revision numbers and quick actions](docs/images/repositories.png)

![Effective access and inherited rules for the docs folder](docs/images/permissions.png)

</details>

## Get started

[Deploy CF SVN Hub](docs/operations.md) once per organization. Open `https://your-domain.example/admin/` and sign in with your admin username and personal token. Choose **English** or **Simplified Chinese** in the top right. Your browser remembers the selection.

1. **Create a repository.** Go to **Repositories → New repository**. Choose **Create empty repository** for a new project. To preserve existing history, choose **Wait for dump import** and follow the [migration guide](docs/migration.md).
2. **Add a member.** Under **Members → Add member**, choose **Read only** or **Read/write**. Set a custom token or generate one. Generated tokens appear only once, so save and share them securely.
3. **Grant access.** New repositories are private to admins by default. Open **Permissions**, select the repository root or a folder, and choose **Grant access**. Check **Effective access** to confirm what the member can do.
4. **Share the checkout URL.** In **Files**, select **Copy URL** for the repository or folder. Members paste that URL into their SVN client and use their personal token as the password.

## Manage access and files

Folder permissions flow down the directory tree. To let Alice edit only `/docs`, give her the **Read/write** global role, **Read only** at the repository root, and **Read/write** on `/docs`. She can still read other folders. Set **No access** on any folder she should not see.

| Task | Where to go |
| --- | --- |
| Browse files | Open a repository to see the latest revision. Filter the current folder, preview text and images, or download files. |
| Review access | Select a member to see their repositories. Open **Permissions** to see which rules apply to each folder. |
| Rotate a token | Choose **Reset token** under **Members**. The old token stops working immediately. Update the saved password in the SVN client. |
| Remove a repository | Choose **Delete** to move it to **Trash** and stop SVN access. Restoring it keeps the original URL, history, and permissions. [Export a backup](docs/migration.md) before permanent deletion. |

## Current limits

CF SVN Hub is a prototype. The file browser is read-only. Use an SVN client to commit changes. Each file in a commit can be up to **4 MiB**, measured after the server reconstructs the full file from the delta.

## Documentation

[Deployment and troubleshooting](docs/operations.md) · [Data migration](docs/migration.md) · [Development and testing](docs/testing.md) · [Initial design](docs/v1-design.md)
