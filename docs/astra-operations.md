# Astra operations

## yt-dlp release and recovery

Application installs, scheduled checks and Settings use the same checked-in [release manifest](../scripts/yt-dlp-release.json). Scheduled checks install that pinned version when it differs from the current binary. The Unix asset requires a supported Python installation. The Windows assets cover x64 and ARM64.

When advancing the pin, start from an immutable [yt-dlp release](https://github.com/yt-dlp/yt-dlp/releases). Verify the release's signed `SHA2-256SUMS` with the upstream release signing key, then match each named asset to its digest. The current pin comes from the [2026.12.12 release](https://github.com/yt-dlp/yt-dlp/releases/tag/2026.12.12). Update the version and all asset digests in one reviewed commit. Run the offline binary updater tests before promoting the application revision.

Settings shows the installed version and enables Restore when the previous executable passes its version check. For shell access, use the same `YT2GD_RUNTIME_ROOT` as the running application.

```sh
node scripts/download-yt-dlp.js --force
node scripts/download-yt-dlp.js --restore
```

If an installer was forcibly terminated, read the PID in `bin/.yt-dlp-update.lock` and check for an active installer or restore before removing the stale lock. The installed binary and any `yt-dlp.previous` or `yt-dlp.previous.exe` are the normal recovery choices. If the process died mid-activation, inspect the version of the saved `.yt-dlp-backup-*` file before replacing the installed binary. Keep its executable mode. Discard leftover candidate files after confirming the installed and backup versions.
