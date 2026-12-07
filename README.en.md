# Sync configuration

Sync a profile's plugin configuration and this device's credentials between devices over WebDAV. For
configuration the unit is each entry's `config` block in the profile patch file (`cordis.patch.yml`);
credentials are listed by name. Both sync by default, and you can keep an entry, a key or a credential
on one device by marking it "this device only" after picking it in Sync scope. The remote holds one
snapshot encrypted with AES-256-GCM, and the web UI previews changes before you confirm.

## Install

Requires DSH `0.2.3-alpha.3` or newer; install it on both devices.
The official `storageDomain` service must be enabled (included in the default base composition);
custom compositions must provide it too.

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
`DSH_SETTINGS_SYNC_PASSWORD`. `sync.keyEnv` names the credential for the encryption key. Both devices need the same folder and the same
encryption key.

## Usage

- Every entry in this device's patch file syncs by default. Upload once by hand first; automatic
  sync needs a snapshot on the remote side.
- Automatic sync is off by default. After you enable and save "Automatic sync", DSH checks once a
  minute while it runs. One-sided edits, deletions and new keys in known entries sync automatically;
  when both sides change the same key differently, confirm manually. The comparison baseline is stored
  locally and survives restarts. On first sync, when the target or scope changes, or when the baseline
  is unavailable, unknown differences still need manual confirmation.
- With the plugin enabled, open **Plugins → Sync settings** in the web UI and find "Sync settings".
  From "Sync now", choose "Preview upload" or "Preview download", then scroll through every configuration key that would
  be added, changed or deleted and the credential change counts in the dialog, then click "Confirm upload" or "Confirm download".
  "Cancel" discards the preview.
  If neither configuration nor credentials need to sync, the result is shown without confirmation.
- Select "Sync selected differences" to keep the local or remote value for each configuration
  difference, or leave it alone. Searching by configuration path retains existing choices.
  Preview and confirm to upload and download selected keys in the
  same operation. Credentials still use manual upload or download.
## What gets synced

Open "Edit scope" to choose items in a dialog. After choosing, use Save settings on the detail page;
canceling the dialog leaves previous choices unchanged. Sync scope lists the syncable entries, keys and credentials from this device's patch file, local
credentials and the remote snapshot, expanded by entry and key. It shows whether each item exists
locally, remotely or on both sides. If the remote list could not be read, local items are not marked
as local-only in origin; if the local credential list is incomplete, the same applies to credentials
found on the remote.
Keys not yet on this device are visible too; entries from the remote whose plugins are not installed
on this device are marked as currently unavailable for download. Everything syncs by default.
The host reads the encrypted snapshot using the saved connection settings, without writing anything.
If the URL or key has not been set up, no remote snapshot exists, or reading it fails, the local
list is still shown. The page indicates the remote status; click "Refresh list" after saving the
settings or resolving the problem to try again. Having no snapshot is not an error.

Unchecking an entry, a key or a credential marks it "this device only": this device neither uploads
nor accepts a download of that item, even when it currently exists only on the remote. This rule
applies only to this device and does not delete anything already on the remote. A group row shows
"device-only / total".

Local configuration rows show that item's current value from the patch file on the right: one line,
truncated when long, with the full text in the tooltip; arrays read "N items: …". It is the value
written in the local patch, not the plugin default; Sync scope does not display remote configuration
values. Secret paths and `!!js` expressions remain excluded from syncing and the list.
Credentials from either side show only names and sources, never their contents.

Rows marked "this device only" stay in the tree, just unchecked; re-checking one key under them puts
only that key back. Rules that name an entry or key not found in the current list are shown at the
end of the tree, and unchecking them removes the rule. If the lists from both sides are incomplete,
you cannot tell whether such a rule is stale.

These never sync:

- the plugin's own `settings-sync` entry (URL, username, and scope differ per device);
- configuration that contains `!!js` expressions (they may reference local paths or environment);
- fields the DSH settings interface marks as secret.

Entries whose plugin is missing on the target device are skipped during a download and reported;
the other entries are still written.
For manual sync, the source is authoritative for configuration entries it contains: uploads use
local configuration, downloads use remote configuration, and a missing in-scope key is deleted
on the target. For example, removing a model provider on one device and uploading also removes it
on the other device when it downloads. Deleting the last key leaves an empty entry in the snapshot
to indicate that its configuration has been cleared. If an entire entry is absent from the source
(for example, an uninstalled plugin or an older snapshot that never contained it), manual sync keeps
the target entry. A missing remote snapshot does not trigger local deletions either.

Device-only keys, secret paths, and configuration containing `!!js` expressions remain protected.
Marking an entry this-device-only does not delete the copy already in the remote snapshot. The
encrypted snapshot can be up to 256 KiB.

### Credentials

Credentials ride along with a manual configuration sync; you pick them in Sync scope, where local
and remote credentials are listed by name and source under a Credentials group. Unchecking one excludes
it from both uploads and downloads. Preview upload or Preview download lists the configuration entries
and the credentials that would change (credentials report only how many are added or overwritten),
and one confirmation writes both. If either side changed before you confirm, preview again.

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

### Backups and recovery

Before a sync writes anything, it saves a local encrypted backup: the previous remote snapshot for
uploads, or affected local configuration and credentials for downloads. A failed backup blocks its
write. From "History & backups", choose "Backups and recovery" to preview and confirm recovery;
recovery also backs up the current values. Later changes, excluded items, and changes that cannot
be safely previewed prevent recovery. The first upload has no previous snapshot to restore;
recovery does not delete the entire remote file. A first-created credentials file is restored to an
empty credentials document.

Backups use the sync key and stay in the local official domain storage. Up to 20 recent backups
are kept, with a 16 MiB total limit (encrypted bytes) and a 2 MiB per-record limit. An older key is
needed to open backups encrypted with it. Recovery clears the automatic sync baseline; consider
turning off automatic sync first.

### Sync history

Choose "Sync history" from "History & backups" to open a dialog with separate tabs for local operations
and uploads recorded in the encrypted remote snapshot. Expand a record to see details. Records include time, device name, direction, result, and
configuration keys actually added, changed, or deleted. Credentials are represented by counts only.
The device uses a locally stored random identifier and the hostname. Local and remote history for
each target are each limited to 100 recent records or 64 KiB. When snapshot space runs low, history
is trimmed before configuration or credentials are affected. Older snapshots may not contain history,
and older clients may discard remote history when uploading. Local history contains metadata only,
never configuration values or credential names or contents. Failures to save history do not change
the sync result and are reported.

### Local state storage

The baseline, backups, device identity and history use DSH's official `storageDomain` service.
The domains are independent and isolated by a digest of the profile configuration path. With
the default JSON backend, DSH stores them under `${DSH_HOME}/storages/` (`~/.dsh/storages/` if
`DSH_HOME` is unset), as `settings_sync_baseline_<digest>.json`,
`settings_sync_backups_<digest>.json` and `settings_sync_history_<digest>.json`. Another configured
backend determines its own physical location. If the baseline or backups cannot be stored, the
corresponding sync writes stop; unavailable history only produces a warning. A different profile
path uses independent state and does not reuse the old baseline. The remote snapshot, local settings
and credential formats remain unchanged.

## Development

Use Node.js 24.22.3 and pnpm 12.23.0. Run `pnpm install` in the repository to install dependencies,
and `pnpm check` to check types, build, tests, and the installation package. The source entry
points, individual commands, and local verification steps are in [Development](docs/development.md).

## License

MIT, see [LICENSE](LICENSE).
