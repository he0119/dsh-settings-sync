# Sync configuration

Sync a profile's plugin configuration and this device's credentials between devices over WebDAV. For
configuration the unit is each entry's `config` block in the profile patch file (`cordis.patch.yml`);
credentials are listed by name. Both sync by default, and you can keep an entry, a key or a credential
on one device by marking it "this device only" after picking it in Sync scope. The remote holds one
snapshot encrypted with AES-256-GCM, and the web UI previews changes before you confirm.

## Install

Requires DSH `0.2.3-alpha.3` or newer; install it on both devices.

```sh
npx @deepseek-ai/dsh@alpha plugin --profile web add @he0119/dsh-settings-sync
```

`web` is the profile name; use yours, then restart it (`npx @deepseek-ai/dsh@alpha web`).

## Configure

Have a WebDAV account ready and pick the directory that should hold the sync file. Missing folders
are created on the first upload. Generate a key once in a terminal with
`openssl rand -hex 32` and enter the same "sync encryption key" in the plugin detail page on both
devices. You can also provide it through the local credential store or the
`DSH_SETTINGS_SYNC_KEY` environment variable at startup.

In the plugin detail page on both devices, find "Sync settings" and enter an HTTPS WebDAV
directory URL. The plugin creates a `dsh-settings-sync` folder inside it and keeps `dsh-settings.bin`
there; the folder is created on the first upload, so you do not have to make it by hand. A URL
without a trailing slash counts as a directory too, so `…/dav` and `…/dav/` mean the same place. When the server needs a login, fill in the user name
and password, then click "Save settings". The password is stored in the DSH credential store;
leaving it blank keeps the saved password. With the startup environment you can keep providing the
password through `DSH_SETTINGS_SYNC_PASSWORD`.

The device-only list can also live in the configuration patch:

```yaml
- id: settings-sync
  config:
    sync:
      url: https://dav.example.com/dsh/
      username: alice
      localOnly:
        - session-manager:sync.machineId
        - tailnet-admin
```

`sync.passwordRef` names the credential reference for the WebDAV password; the default is
`DSH_SETTINGS_SYNC_PASSWORD`. The existing `sync.passwordEnv` setting is still read. `sync.keyEnv`
names the credential for the encryption key. Both devices need the same folder and the same
encryption key.

## Usage

- Every entry in this device's patch file syncs by default. Upload once by hand first; automatic
  sync needs a snapshot on the remote side.
- Automatic sync is off by default. After you enable and save "Automatic sync", DSH checks once a
  minute while it runs. Keys changed on one side sync automatically; when both sides changed the
  same key, confirm manually. After DSH restarts, the comparison baseline is rebuilt from the keys
  that are the same on both sides, and keys that still differ need manual confirmation.
- With the plugin enabled, open **Plugins → Sync settings** in the web UI and find "Sync settings".
  Click "Preview upload" or "Preview download", review the entries, keys and credentials that would
  change, then
  click "Confirm upload" or "Confirm download". "Cancel" discards the preview.
## What gets synced

Sync scope lists every syncable entry in this device's patch file together with this device's
credentials, expanded by entry and key, and all of them sync by default. Unchecking an entry, a key
or a credential marks it "this device only": it is not uploaded and is never overwritten by a
download. A group row shows "device-only / total".

Each row shows that item's current value from the patch file on the right: one line, truncated when
long, with the full text in the tooltip; arrays read "N items: …". It is the value written in the
patch, not the plugin default, and secret paths never appear here.

Rows marked "this device only" stay in the tree, just unchecked; re-checking one key under them puts
only that key back. Rules that name an entry or key no longer present in this device's patch are
listed at the end of the tree, and unchecking them removes the rule.

These never sync:

- the plugin's own `settings-sync` entry (URL, username, and scope differ per device);
- configuration that contains `!!js` expressions (they may reference local paths or environment);
- fields the DSH settings interface marks as secret.

Entries whose plugin is missing on the target device are skipped during a download and reported.
Downloads merge per entry: keys in the snapshot but not on this device are added, and keys on this
device but not in the snapshot keep their value. Uploads replace only the entries this device has
and leave the rest of the remote snapshot alone. Marking an entry this-device-only does not delete the copy already in the remote snapshot;
remove or rewrite that snapshot first if you need the copy gone. The encrypted snapshot can be up
to 256 KiB.

### Credentials

Credentials ride along with a manual configuration sync; you pick them in Sync scope, where they are
listed by name under a Credentials group, and unchecking one keeps it on this device. Preview upload
or Preview download lists the configuration entries and the credentials that would change (credentials
report only how many are added or overwritten), and one confirmation writes both. If either side
changed before you confirm, preview again.

Credentials and configuration share one encrypted snapshot, so the remote holds a single file.
Whether a credential syncs depends entirely on Sync scope: everything is in by default, unchecking one
keeps it on this device, and the plugin keeps no exclusion list of its own, so the WebDAV password and
encryption key used for syncing are listed too; uncheck them if you do not want them moved.
Automatic sync covers configuration only; when credentials in scope have changed, its result mentions
how many, and you sync them by hand.

- The host identifies entries as `ref:NAME` (credential reference) or `record:scope/id`
  (credential record).
- A download merges per entry and keeps entries that exist only on the target. Only the names checked
  in Sync scope move.
- WebDAV must support conditional `PUT` requests; updating an existing file also needs a strong
  ETag (used to mark the file version). When the server redirects, use the final file URL instead.

## Upgrading

The snapshot now carries "entry → config subtree" instead of "settings field → value", and the file
header moved to `DSH-settings-sync/2`. Old snapshots are rejected with a clear error; upgrade both
devices and upload again. The file also moved: it used to sit directly in the folder you entered and
now lives in a `dsh-settings-sync` folder the plugin creates, at `dsh-settings-sync/dsh-settings.bin`.
The address you enter is now only the parent directory, so an old value that ends in `settings.bin` has
to become a directory. The old `dsh-settings.bin` in the previous location is no longer read and can
be deleted. `sync.fields` and `sync.groupRules` are no longer read; the scope comes from
`sync.localOnly` after a restart.

## Development

Use Node.js 24.22.3 and pnpm 12.23.0. Run `pnpm install` in the repository to install dependencies,
and `pnpm check` to check types, build, tests, and the installation package. The source entry
points, individual commands, and local verification steps are in [Development](docs/development.md).

## License

MIT, see [LICENSE](LICENSE).
