# Are.na Bridge

An Obsidian plugin that connects your vault with [Are.na](https://www.are.na). It lets you import channels and blocks, publish notes to Are.na, and keep a lightweight sync flow between both sides.

This plugin was built out of my own need to keep an Obsidian vault and Are.na working together without adding a heavy workflow on top.

> Beta note: mobile support is currently beta. Core flows work, but the mobile UI is still being validated and may have rough edges.

## Features

- Import blocks from an Are.na channel into your vault.
- Import a single block by ID or URL.
- Browse your Are.na channels from Obsidian with local cache and paginated loading.
- Pull an Obsidian note from its original Are.na block.
- Push a new or existing note to an Are.na channel.
- Create new Are.na channels without leaving Obsidian.
- Upload an Obsidian folder as a new Are.na channel.
- Optionally download images and attachments into the vault.

## Status

Current version: `1.0.1-beta.8`

On mobile, if the file explorer context menu does not expose plugin items reliably, use the Command Palette actions for the current note and the current note folder as a fallback.

This version uses the Are.na `v3` API with a Personal Access Token.

This project independently continues the original idea behind [`javierarce/arena-manager`](https://github.com/javierarce/arena-manager), released under the MIT license. It is not intended to track that upstream as an active fork.

## Network Use and Privacy

- The plugin needs an Are.na account and a Personal Access Token. It only connects when you run one of its actions.
- It sends requests to the Are.na API (`api.are.na`) to read and write channels and blocks. A push or folder upload sends the title and text of the notes you chose, without the parts you set to skip on publish.
- If `Download attachments` is enabled, imports also download images and files from the addresses Are.na returns for them, and save them in your vault.
- The token is stored unencrypted in `.obsidian/plugins/arena-bridge/data.json`. If you sync, back up or share that folder, the token goes with it.
- `Open block in Are.na` opens the block in your browser.
- There is no telemetry, advertising or tracking.

## Installation

Requires Obsidian 1.4.10 or later.

Installation is currently manual:

1. Copy `manifest.json` and `main.js` into `.obsidian/plugins/arena-bridge/` inside your vault.
2. If present, also copy `styles.css` into `.obsidian/plugins/arena-bridge/`.
3. Restart Obsidian or reload community plugins.
4. Enable `Are.na Bridge` in `Settings -> Community plugins`.

For public GitHub releases, publish beta builds as GitHub `Pre-release` versions until the mobile flow is fully validated.

## Configuration

Configure the plugin in Obsidian settings:

- `Personal Access Token`: get it from [are.na/settings/oauth](https://www.are.na/settings/oauth). For channel creation and note push, use a token with `write` scope.
- `Username (slug)`: your Are.na username, for example `marco-noris`.
- `Folder`: base vault folder where imported blocks will be stored. Default: `arena`.
- `Excluded folders`: vault folders the plugin must never touch, one path per line, subfolders included. Case is ignored, and the setting warns about paths that do not exist. See [Excluded Folders](#excluded-folders).
- `Ask for folder when downloading a channel`: on by default. See [Get Blocks From a Channel](#get-blocks-from-a-channel).
- The plugin remembers the folder of each channel you import or upload, and offers it again on later syncs. Pushing or pulling a single note does not change it.
- `Download attachments`: when enabled, only allowed attachment types are downloaded into the vault. Unsupported or ambiguous types stay linked remotely.
- `Attachments folder`: local subfolder name for downloaded files. Default: `_assets`.
- `Skip code block languages on publish`: comma-separated list of fenced code block languages to strip before sending Markdown to Are.na. Example: `dataview, mermaid`.
- `Skip callouts on publish`: removes Obsidian callout blocks like `> [!note]` before sending Markdown to Are.na.

The settings panel also includes cache diagnostics and buttons to clear channel cache, block cache, or the full persisted cache state.

> TODO: Revisit the publish-filter flow for `Pull` and channel re-import. The current safe behavior is to avoid overwriting local notes when they contain Markdown that is excluded from publishing, but a future version may need a proper merge strategy for local-only sections.

## Usage

### Browse My Channels

Opens a modal listing your Are.na channels. Loading is paginated and backed by a local cache revalidated with `ETag`, so repeated browsing does not re-fetch everything unnecessarily.

### Get Blocks From a Channel

Accepts either a channel slug or a full channel URL, for example:

```text
my-channel
https://www.are.na/marco-noris/my-channel
```

Before importing, the plugin asks where to save the notes. You can choose:

- the default folder, `{configured-folder}/{channel}`
- the last folder used for that channel or, if you moved its notes, the folder where they are now. A folder that belongs to another channel is not offered, even if it holds some blocks that are in both
- any other folder: type part of its name to search, or a new path to create it

The plugin imports the first page and asks for confirmation before loading more pages.

### Get Block by ID or URL

Imports a single block from Are.na.

### Update Note From Are.na (Pull)

If the active note has `blockid` in frontmatter, the plugin refreshes its content from Are.na without overwriting unrelated custom frontmatter keys. If the note may have changes that were not sent to Are.na, it asks before replacing them.

### Send Note to Are.na (Push)

If the note already has `blockid`, the existing Are.na block is updated, asking first if the block was edited on Are.na after the last sync. Otherwise, the plugin lets you choose a channel and creates a new block.

### Create Channel in Are.na

Creates a new channel from Obsidian with one of these visibility modes:

- `public`
- `closed`
- `private`

### Upload Folder as Are.na Channel

From the context menu of a vault folder, create a new Are.na channel and upload its `.md` notes as text blocks.

- Notes that already have `blockid` are updated instead of duplicated.
- Notes whose block was edited on Are.na after the last sync are left out and listed at the end. Push or pull them one by one.
- New notes receive `blockid` and `channel` in frontmatter.
- If the folder is already linked to a channel, the same context menu can resync it or pull updates from the linked Are.na channel.

### Context Menu on Desktop

The desktop file explorer context menu now exposes direct actions for both folders and notes:

- Folders: sync the folder with its Are.na channel, or update the folder from the linked channel.
- Markdown notes: pull the linked block, push the note, or open the block in Are.na.

### Open Block in Are.na

Opens the Are.na block associated with the active note in your browser.

## How Notes Are Stored

Imported blocks are stored under:

```text
{configured-folder}/{channel-slug}/
```

Each imported note includes frontmatter similar to this:

```yaml
---
blockid: 12345
class: Text
title: "Block Title"
user: marco-noris
channel: my-channel
created_at: 2024-01-01
updated_at: "2024-03-01T10:00:00Z"
arena_synced_hash: "h1a2b3c4d"
---
```

Important details:

- `blockid` is the reference used for future pull and push operations.
- Existing notes are matched by `blockid`, not by filename.
- When a block has a new title, the next import, pull or push also renames the note, as long as the file is still named after the block (its previous title or the generic `Block 12345`). A name you chose yourself is kept.
- Folder names ignore capitals: if the vault has `Docs/Are.na` and the setting says `Docs/are.na`, the existing folder is used.
- A block can be in several channels, but there is only one note per block. The note keeps the channel of the folder it lives in: importing another channel updates its text and leaves its `channel` alone.
- If you move imported channel notes to another folder inside the vault, future channel syncs will prefer that new location.
- Non-Are.na frontmatter keys are preserved.
- If a note has `arena_skip_sync: true`, it is excluded from pull, push, and folder upload operations.

## Sync Safety

### Local Changes

Every pull and push records a short hash of the note body in `arena_synced_hash`. If the body no longer matches it, the note has changes that were never sent:

- Importing or updating a channel, or getting a block by ID, does not overwrite the note. Channel imports list the notes they left alone.
- Pulling a single note asks for confirmation.

Things to know:

- Notes synced by earlier versions have no hash. They are only overwritten if their body already matches the block; otherwise they are treated as edited until you push or pull them once.
- Only the body is compared. Changing the title or other frontmatter does not protect a note, and an import still replaces the title.
- Anything else that rewrites the body counts as a change, including formatters.

#### Local Copies of Images

If the first line of an Image or Attachment note is a wikilink to a file in the vault, such as `![[files/photo.jpg]]`, it is treated as a local copy of the Are.na file. It does not count as a change, and imports and pulls keep it and only update the text below. Files that are already in the vault are not downloaded again. If the file is missing, the link counts as any other edit.

### Remote Changes

Before updating an existing block, a push or folder upload fetches it and compares it with the last sync. This adds one request per note that already has a block. A newer `updated_at` alone is not treated as a conflict when the title and text are still the synced ones, because Are.na can move that date without an edit. Notes without `updated_at` cannot be checked and are pushed as before.

### Excluded Folders

Notes in an excluded folder are never matched by `blockid`, do not influence where a channel is saved, and cannot be pulled, pushed, or used as an import destination. A note linked from an excluded folder is not renamed when its block gets a new title, because Obsidian would edit that link. If a channel contains a block whose only note is in an excluded folder, the import creates a separate note in the channel folder.

## Supported Block Types

| Type | Import behavior |
| --- | --- |
| Text | Markdown content |
| Link | Link with title and description |
| Image | Embedded image |
| Attachment | Link or downloaded local file |
| Media | Textual content when available |

## Limits and Behavior

- The plugin uses the Are.na `v3` API and only accesses content visible to your token.
- It paces requests and retries automatically when Are.na returns `429`.
- Channel browsing and some imports are intentionally paginated instead of bulk-loading everything.
- If attachment download is enabled, the plugin enforces a per-run cap and only saves allowed MIME/extension types to avoid pulling unexpected files into the vault.
- Are.na forbids scraping and bulk harvesting; this plugin is designed for interactive use inside Obsidian.

## Development

Obsidian loads `main.js`, but the source code lives in `src/`.

```bash
npm install
npm run build
```

For watch mode during development:

```bash
npm run dev
```

Edit `src/`. `main.js` is the generated bundle.

Run the tests against simulated notes and a simulated Are.na API:

```bash
npm test
```

They load `src/` by default. Use `ARENA_BRIDGE_ENTRY=main.js npm test` to check the bundle.

Additional API and implementation notes are documented in [`docs/arena-api-notes.md`](docs/arena-api-notes.md).

Public launch preparation is tracked in [`docs/release-checklist.md`](docs/release-checklist.md).

Mobile beta validation is tracked in [`docs/mobile-acceptance-checklist.md`](docs/mobile-acceptance-checklist.md).

## License

MIT. See [LICENSE](./LICENSE).
