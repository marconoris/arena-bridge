# Are.na Bridge 1.0.1-beta.4

This beta release protects your notes and your Are.na blocks from being overwritten during a sync. Earlier versions replaced the body of an existing note on every import or pull, even if it had changes that were never sent. Updating is recommended on every device that syncs the same vault.

The last release published on GitHub was `1.0.1-beta.1`, so these notes also cover what was added in between.

## Sync safety

- New `Excluded folders` setting: vault folders the plugin never imports into, pulls or pushes.
- Channel imports skip notes edited since the last sync and list them. Pulling a single note asks first.
- Pushes ask before overwriting a block that was edited on Are.na. Folder uploads leave those notes out and list them.
- Local copies of images are kept when a note is updated from Are.na.

## Other changes

- Notes are renamed when their block gets a new title, unless you chose the file name yourself.
- Pushing a Link block no longer copies its own link into the description.
- Importing a channel asks for the destination folder. This can be turned off in the settings.
- Channel search loads more results on its own and pauses to respect Are.na rate limits.
- Command Palette actions to sync or update the folder of the current note, useful on mobile.
- `Test connection` button in the settings.

## Notes

- Each synced note gets a new `arena_synced_hash` property. Notes synced by earlier versions do not have it yet: if their text differs from the block, they are skipped until you push or pull them once.
- Folder uploads make one more request per note that already has a block.
- Mobile support remains beta and has not been validated for this release on a real device.
- To confirm the update, check that the installed version is `1.0.1-beta.4` and that the settings show `Excluded folders`.
