# Are.na Bridge 1.0.1-beta.8

This beta release fixes which folder is proposed when you import a channel.

## Fixes

- A block can be in several channels, so a few notes of one channel may live in the folder of another. The plugin no longer proposes that other folder: it only does so when most of the notes in it are from the channel you are importing.
- With `Ask for folder when downloading a channel` disabled, new notes could be saved in the other channel's folder for the same reason. They now go to the default folder.

## Notes

- If you moved a channel to a folder where most notes are not from that channel, choose it once with the folder search. The plugin remembers it as long as most of the channel's notes are not in a folder of their own.
- The folder dialog introduced in `1.0.1-beta.7` has now been used on an iPhone. Mobile support remains beta.
- To confirm the update, check that the installed version is `1.0.1-beta.8`.
