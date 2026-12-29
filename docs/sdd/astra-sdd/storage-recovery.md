# Recovering an unavailable JSON store

When an API returns `STORE_UNAVAILABLE`, the response identifies the failing store. Further operations that depend on that file require a valid on-disk copy. The application leaves the failed file in place.

Stop the yt2gd process before restoring files or using the account CLI. Keep a private copy of the current data directory, including the failed file, any staging files and `.astra-stores.json`. The backups in `.astra-backups/` are private copies of the previous complete file. Check the backup against the application's expected schema and compare it with any newer receipts or paused transfer records. Restore the appropriate validated file with mode `0600` at its original path.

Preserve `.astra-stores.json` so the app can detect a missing initialized file. The manifest and backup directory live alongside their stores. Backup contents can include settings credentials and encrypted account records. Keep them accessible only to the installation owner. A local copy cannot reconcile Drive uploads or published posts that happened after it was made.

Start a single process after restoring the file. Verify the recovered records and allow new work only after reviewing any interrupted transfers or publications.
