# Migrate an SVN repository

## Prepare the destination

In the dashboard, choose **Repositories → New repository → Wait for dump import**. **Create empty repository** publishes r0 immediately and prevents a later history import.

Copy the import command from **Settings**. The examples below use a repository named `team`. Replace the host and repository name with your own. The migration tool uses `/_repos/team`, while SVN clients use `/svn/team`. Omitting the repository path targets the default `project` repository.

## Import a full dump

Install Python 3 and Subversion, including `svnadmin`. Run the commands from the project root. Set the local environment variable `SVN_AUTH` to an admin's `username:personal-token`. Skip the first command if you already have a complete dump.

```sh
svnadmin dump /path/to/source-repository > source.dump
python3 scripts/svn-dump.py load https://your-worker.example/_repos/team source.dump
```

The source path must point to a native SVN repository on disk. Keep the original repository until you have checked the latest revision and folder contents, configured member permissions, and verified a checkout and several historical revisions with a standard SVN client.

## Resume an interrupted import

Use the same dump file and the import ID printed by the script. Replace `IMPORT_ID` with that ID.

```sh
python3 scripts/svn-dump.py load https://your-worker.example/_repos/team source.dump --import-id IMPORT_ID
```

The tool skips objects already uploaded and resumes from the last batch acknowledged by the server.

## Export and restore

Choose a new output file. The export command refuses to overwrite an existing dump. To restore it to a new native SVN repository, run the remaining commands.

```sh
python3 scripts/svn-dump.py dump https://your-worker.example/_repos/team exported.dump
svnadmin create restored
svnadmin load restored < exported.dump
svnadmin verify restored
```

## Format and limits

- Import requires a full dump starting at r0. The tool normalizes input locally with `svnadmin load` and `svnadmin dump`, including dumps created with `--deltas`.
- Each file object can be up to 16 MiB. The tool uploads objects individually and stores revision metadata separately from batches of up to 100 path changes. The server publishes the repository after validation.
- Imports and exports preserve the repository UUID, revision numbers and properties, directories, binary data, node properties, and copy history. Manage member credentials, server locks, and pending transactions separately.
- Imported history can contain files larger than 4 MiB. Regular SVN commits still have a 4 MiB limit per reconstructed file.
- Large migrations can consume significant storage and operations. Check the [Cloudflare free allowances](operations.md#cloudflare-free-allowances) before starting.

## Legacy flat repositories

For small, flat test repositories only, run `python3 scripts/export-snapshots.py /path/to/local/svn-repository > manifest.json`. This exporter rejects subdirectories and SVN properties.

Send the JSON file to `/_seed` with an authenticated HTTPS PUT using admin credentials. Initialization is a one-time operation. After publication, use the same credentials at `/svn/project`.
