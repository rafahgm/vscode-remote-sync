# SFTP File Sync

Upload, download and compare project files with remote servers over SFTP, with conflict detection. Inspired by the deployment feature of JetBrains IDEs.

> **Preview.** Keep your project under version control, and read [the first transfer warning](#first-transfer) before using it on a server you care about.

## Features

From the Explorer menu, the editor menu or the Command Palette:

- **Upload** and **Download** files, folders and multiple selections, using the default server.
- **Upload to…** and **Download from…** to pick a server.
- **Compare with Remote**: a diff between a local file and the one on the default server.

Only what differs is transferred, and nothing is ever deleted at the destination. The interface is available in English and Brazilian Portuguese.

Not yet supported: browsing the server, `ProxyJump` / `ProxyCommand`, and password authentication.

## Requirements

- Tested on Linux (including WSL). Native Windows and macOS are untested; `ssh-agent` is only used when `SSH_AUTH_SOCK` is set.
- The OpenSSH client (`ssh` and `ssh-keygen`) on the machine where the extension runs.
- Authentication with `ssh-agent` or a private key.
- On WSL, the extension uses the Linux `~/.ssh` and `ssh-agent`, not the Windows ones.

## Configuration

Create `.vscode/sftp-file-sync.json` in your project. If it does not exist, the first Upload offers to create it. It holds no passwords, so it can be committed.

```jsonc
{
  "exclude": ["*.log"],
  "servers": [
    {
      "name": "staging",
      "default": true,
      "sshHost": "my-ssh-alias",
      "root": "/var/www",
      "mappings": [{ "local": ".", "remote": "site" }]
    },
    {
      "name": "production",
      "host": "203.0.113.10",
      "username": "deploy",
      "privateKey": "~/.ssh/id_ed25519",
      "root": "/var/www",
      "mappings": [{ "local": "public", "remote": "html" }]
    }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `exclude` | Globs that are never transferred. Can be set globally and per server. |
| `name` | Name of the server. |
| `default` | Marks the server used by Upload, Download and Compare. |
| `sshHost` | An alias from `~/.ssh/config`. Use it instead of the four fields below. |
| `host`, `port`, `username`, `privateKey` | Inline connection settings. |
| `root` | Absolute path on the server. |
| `mappings` | Which local folder (relative to the project) corresponds to which remote folder (relative to `root`). |

`.git`, `.vscode`, `node_modules`, `.DS_Store`, `.env` and `.env.*` are always excluded.

## Conflicts

After transferring a file (or finding it identical), the extension keeps a transfer record on your machine. If the **destination** changes after that (the server on Upload, your file on Download), it is not overwritten: it appears under **Conflicts (SFTP File Sync)** in the Explorer, where you can see the diff, overwrite or skip. For a single file, you are asked right away. On Download, unsaved files are saved first and count as your changes.

## First transfer

Without a record, there is a conflict **only when the destination is newer** than the source.

- On Upload: after a `git clone` or `checkout`, your files are dated now and **overwrite, without asking,** everything that differs on the server.
- On Download: a local file that differs and is older than the server one is **overwritten without asking**. Commit first.

## How files are compared

- By size and modification time, in seconds. Contents are not compared.
- A file deleted at the destination is created again.

## License

[MIT](LICENSE). Bundled packages are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
