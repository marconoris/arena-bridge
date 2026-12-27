# Release Checklist

Checklist for preparing `Are.na Bridge` for a public launch in the Obsidian community plugins directory.

## Blocking

- [x] Replace direct `fetch` usage with Obsidian `requestUrl` for API calls and attachment downloads.
- [x] Move modal/UI inline styles out of JavaScript into a dedicated `styles.css`.
- [x] Hide the Personal Access Token in settings by using a password-style input instead of plain visible text.
- [ ] Verify mobile support end to end or, if mobile is not reliable enough yet, change `manifest.json` to `isDesktopOnly: true`.

## Review Readiness

- [x] Remove review friction items from the codebase: load/unload `console.log` noise and ad hoc settings headings where Obsidian expects native settings UI.
- [ ] Re-check the plugin against the official [plugin guidelines](https://docs.obsidian.md/Plugins/Releasing/Plugin+guidelines).
- [x] Add an explicit disclosures section to the README (`Network Use and Privacy`) covering network access to Are.na, required token/account, optional attachment downloads into the vault, and whether the plugin does or does not send telemetry.
- [ ] Use a plain `x.y.z` version for the directory submission, with a release tag identical to it: `1.0.1`, not `v1.0.1`. Beta versions are not accepted.
- [ ] Prepare the release artifacts cleanly: final version bump, committed `manifest.json`, built `main.js`, GitHub release, and attached plugin assets required by Obsidian submission.

## Launch Strategy

- [ ] Run a short beta through BRAT before submission so external users can catch real vault/API edge cases.
- [ ] Complete the mobile beta exit criteria in [`docs/mobile-acceptance-checklist.md`](./mobile-acceptance-checklist.md) before removing the beta label.
- [x] Decide whether `versions.json` is needed. Not for now: it would point older Obsidian versions to an earlier plugin release, and none of them works below 1.4.4, and the folder search needs 1.4.10.
