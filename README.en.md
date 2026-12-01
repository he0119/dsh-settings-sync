# Sync settings

Upload and download selected DeepSeek Harness (DSH) settings between two devices over WebDAV. Review
the changes and confirm the write in the plugin detail page in the web UI. The remote file is
encrypted with AES-256-GCM.

## Install

Requires DSH `0.2.3-alpha.3` or newer; install it on both devices.

```sh
npx @deepseek-ai/dsh@alpha plugin --profile web add @he0119/dsh-settings-sync
```

`web` is the profile name; use yours, then restart it (`npx @deepseek-ai/dsh@alpha web`).

## Configure

Create a directory for the snapshots on the WebDAV server. Generate a key once in a terminal with
`openssl rand -hex 32` and enter the same "sync encryption key" in the plugin detail page on both
devices. You can also provide it through the local credential store or the
`DSH_SETTINGS_SYNC_KEY` environment variable at startup.

In the plugin detail page on both devices, find "Sync settings" and enter an HTTPS WebDAV
directory URL ending in `/`. The plugin uses `dsh-settings.bin` inside that directory; you can also
keep using the full URL of an existing file. When the server needs a login, fill in the user name
and password, then click "Save settings". The password is stored in the DSH credential store;
leaving it blank keeps the saved password. With the startup environment you can keep providing the
password through `DSH_SETTINGS_SYNC_PASSWORD`. The synced fields `fields` can be set in the
configuration patch `cordis.patch.yml` as in the example below.

```yaml
- id: settings-sync
  config:
    sync:
      url: https://dav.example.com/dsh/settings.bin
      username: alice
      fields:
        - agent-loop:maxParallelToolCalls
```

`sync.passwordRef` names the credential reference for the WebDAV password; the default is
`DSH_SETTINGS_SYNC_PASSWORD`. The existing `sync.passwordEnv` setting is still read. `sync.keyEnv`
names the credential for the encryption key. Both devices need the same file URL and the same
encryption key.

## Usage

- - Automatic sync is off by default. Do a manual upload or download first. After you enable and
  save "Automatic sync", DSH checks once a minute while it runs. Changes on one side sync
  automatically; when both sides changed the same field, confirm manually. After DSH restarts, the
  comparison baseline is rebuilt from the fields that are the same on both sides, and fields that
  still differ need manual confirmation. - With the plugin enabled, open **Plugins → Sync settings**
  in the web UI and find "Sync settings". Click "Preview upload" or "Preview download", review the
  fields that would change, then click "Confirm upload" or "Confirm download". "Cancel" discards the
  preview. - You can also work from chat. - On the source device, say "preview upload of DSH
  settings to WebDAV". After checking the displayed fields, say "apply this upload". - On the other
  device, say "preview download of DSH settings from WebDAV". After checking the fields, say "apply
  this download". - The `sync_settings` tool uploads with `direction: push` and downloads with
  `direction: pull`. Omit `confirmation` on the first call; after the user confirms, the assistant
  repeats the same direction and passes the `confirmation` value from the preview result. The tool
  uses that value to check that the local settings and the remote file still match the preview. The
  user confirms through chat.

## What gets synced

In Sync scope, expand plugins and setting groups, select fields, and click Save settings. Manual
and automatic sync use the saved selection. Checking a group includes future syncable fields in it.
Checking fields individually saves only those fields, even if you check every current field. You can
uncheck a field or subgroup to exclude it from a selected group. You can also set `sync.fields` in
the configuration patch to select specific fields.
The encrypted settings snapshot can be up to 256 KiB. Update the plugin on both devices before
syncing a snapshot with more than 128 fields.

In the Credentials sync section, choose upload or download, then expand the source groups and select
entries for this operation. The list displays names and starts with no entries selected. The preview reports how many
entries will be added or overwritten. Confirmation writes the selected entries. WebDAV stores a
separate encrypted file by appending `.credentials.bin` to the settings snapshot name. The local
WebDAV password and encryption key stay on the device. Automatic sync covers regular settings.
The chat tool takes `scope: credentials` and a `selection` of `ref:NAME` or `record:scope/id` IDs.

- - A field is written as `plugin entry ID:field name`, with dots separating nested fields. The
  entry ID can be found in the DSH Cordis configuration or the plugin information. Both devices must
  enable the corresponding plugin. Live values that the DSH settings interface provides can be
  synced; a value can be a boolean, a number, or short text. After you select a field, the tool
  checks whether its current value can be synced. - The plugin syncs only the selected fields. An
  upload keeps the other fields in the snapshot; a download keeps local values for fields missing
  from the snapshot. The preview shows before and after values for booleans and numbers. For text it
  shows only the field name, so the content does not end up in the chat log. Fields DSH marks as
  secret cannot be synced. Before selecting a text field by hand, check that its content is suitable
  for sharing between devices. - A download is saved per plugin entry. If writing one of them fails,
  the tool lists the fields that were saved. After fixing the error, preview the remaining changes
  again. - WebDAV must support conditional `PUT` requests; updating an existing file also needs a
  strong ETag (used to mark the file version). When the server redirects, use the final file URL
  instead.

## Development

Use Node.js 24.22.3 and pnpm 12.23.0. Run `pnpm install` in the repository to install dependencies, and `pnpm
check` to check types, build, tests, and the installation package. The source entry points,
individual commands, and local verification steps are in [Development](docs/development.md).

## License

MIT, see [LICENSE](LICENSE).
