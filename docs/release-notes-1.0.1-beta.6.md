# Are.na Bridge 1.0.1-beta.6

This beta release fixes two problems found while testing on a phone. Updating is recommended on every device that syncs the same vault, phones first.

## Fixes

- Folder names ignore capitals. If the vault has `Docs/Are.na` and the setting says `Docs/are.na`, the existing folder is used. Before, a phone created a second folder, and the two collided when the vault was synced with a computer.
- A block can be in several channels. Its note now keeps the channel of the folder it lives in when you import another channel that shares the block. Before, the note was reassigned to the last imported channel.
- An import that fails halfway no longer changes the folder linked to the channel.

## Notes

- If an earlier version reassigned some notes, import their original channel again into its folder to restore them.
- If your vault already has two folders that differ only in capitals, wait until sync finishes on all devices before deleting or renaming either one.
- Mobile support remains beta. These fixes have been tested with simulated data, not yet on a real device.
- To confirm the update, check that the installed version is `1.0.1-beta.6`.
