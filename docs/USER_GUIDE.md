# BackThought User Guide

BackThought is an offline personal databank that encrypts your archives locally,
lets you search them without uploading anything, and seals a tamper-evident
second copy onto an external drive you control.

Before you start, read [LIMITS.md](LIMITS.md) to understand what BackThought does
and does not protect against.

## 1. Install and verify

BackThought installers **never download files from the internet**. Download the
files for your platform and `SHA256SUMS` from the release page into the same
folder:

- **Windows, setup wizard:** `BackThought-<version>-win32-x64-setup.exe`
- **Windows, portable:** `backthought-<version>-win32-x64.zip` and `install.ps1`
- **Linux:** `backthought-<version>-linux-x64.tar.gz` and `install.sh`

Verify integrity and origin before you run anything:

- **Integrity:** Check your files against `SHA256SUMS`. Each released
  `install.ps1` and `install.sh` also embeds the expected SHA-256 of its
  matching archive and refuses to extract if even one byte differs.
- **Origin (build provenance):** Verify each file you downloaded, for example:
  ```sh
  gh attestation verify BackThought-<version>-win32-x64-setup.exe -R Dysfunction-Junction/backthought
  ```
  A checksum proves the file was not modified after download; build provenance
  attestation proves which repository and workflow built it.

### Windows (x64, per-user, no administrator rights)

#### Recommended: Double-clickable installation wizard

After you verify `BackThought-<version>-win32-x64-setup.exe`, double-click it to
run the standard Windows installation wizard:

- Installs per-user into `%LOCALAPPDATA%\Programs\BackThoughtApp` (or a new or
  empty folder you choose) with **no administrator prompt (UAC)**. It refuses a
  folder that already holds other files, so it cannot overwrite them.
- Extracts the exact unmodified OpenJS-signed `node.exe`, app files, and native
  encrypted-index module as normal files on disk (never downloads anything from
  the internet).
- Adds a **BackThought** icon to your desktop and to the Start Menu. Both open
  BackThought in your browser: the setup the first time, and your vault after that. The desktop icon is optional: clear
  "Create a desktop shortcut" during setup if you do not want it. If you already
  have a shortcut named BackThought that setup did not create, setup leaves it alone.
- Offers an optional checkbox to open BackThought right away, and
  optionally adds `<install folder>\bin` to your user `PATH` (preserving every
  other entry and leaving system `PATH` untouched).
- Uninstall cleanly from **Windows Settings -> Apps -> Installed apps**.
  Uninstall removes only installed program files and never deletes your vault
  folder or configuration folder.

*Unsigned build note:* Until SignPath Foundation code signing is active,
Windows SmartScreen will display an "Unknown publisher" prompt ("More info" ->
"Run anyway").

*If you already installed with `install.ps1`:* Both installations can stay. They
use separate folders and share your vault. The BackThought shortcuts open the
wizard installation, but a terminal may keep running the older one until you run
`install.ps1 -Uninstall`.

#### Portable / PowerShell fallback

With the verified `backthought-<version>-win32-x64.zip` and `install.ps1` in the
same folder, run:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

This versioned layout installs into `%LOCALAPPDATA%\Programs\BackThought\versions\<version>\`,
places the `backthought` launcher in `%LOCALAPPDATA%\Programs\BackThought\bin\`, and
adds that folder to your user `PATH` (without modifying the system `PATH` or
expanding existing `%VAR%` entries). Open a new terminal and run `backthought check`.

> **Windows 11 Smart App Control: untested and not supported in unsigned builds (`D-25`).** GitHub runners do not enforce Smart App Control, and passing CI is not evidence that BackThought runs with it enabled. Never disable Windows Smart App Control to run BackThought; Smart App Control verification (`O-2`) moves to the first SignPath-signed build after public release.

WinGet packaging follows after the first Inno Setup wizard release and code signing.

### Linux (x86_64, glibc 2.35+, per-user, never run as root)

With the verified `backthought-<version>-linux-x64.tar.gz` and `install.sh` in the
same folder, run:

```sh
sh ./install.sh
```

BackThought installs into `${XDG_DATA_HOME:-$HOME/.local/share}/backthought-app/versions/<version>/`
and links `$HOME/.local/bin/backthought`. The installer never edits your shell
startup files; if `$HOME/.local/bin` is not on your `PATH`, add:

```sh
export PATH="$HOME/.local/bin:$PATH"
```

## 2. First setup and first import

Run the guided local setup wizard:

```sh
backthought wizard
```

The wizard runs on `127.0.0.1` on a random port, opens in your browser with a
one-time link, and exits when you close the tab. It walks through six steps:

1. **Machine check (`backthought check`):** Checks memory, disk, and encrypted index support.
2. **Vault folder (`backthought init`):** Choose a local folder outside cloud-sync
   folders and outside the BackThought install directory.
3. **Passphrase and recovery key:** Choose a strong passphrase and record the
   printable 14-group recovery key. You must confirm four groups before
   continuing.
4. **Second copy (optional now, recommended):** Configure an external drive
   (exFAT, NTFS, or ext4; FAT32 is refused) and reminder schedule.
5. **People and consent:** Keep the default `me` profile or add `partner`,
   `child`, or `other` with a plain-language consent basis.
6. **First import (`backthought import`):** Paste the full local path to a Google
   Takeout `.zip` file or folder of numbered `.zip` parts.

Command-line equivalent for creating a vault and importing directly:

```sh
backthought init
backthought import /path/to/takeout.zip
```

## 3. Search

### In your browser

Double-click the BackThought icon, or run:

```sh
backthought open
```

Enter your passphrase. Then you can search, scroll the timeline, read an item, and import another
Takeout export. The page is served by your own computer (`127.0.0.1`) and loads nothing from the internet.
Mail and other items are shown as plain text, so nothing in them can run or load.

- **Show only** limits the search and the timeline to mail, calendar or contacts. A whole calendar is one item.
- **Lock now** clears the page and forgets the passphrase. BackThought also locks itself after 15 minutes without
  use, and when you close the tab. A lock in one tab locks the others.
- **An import goes on after a lock** and when you close the tab, and stops by itself when it is done. Unlock again
  after it. **Stop import** on the lock screen ends it early; you can run the same import again later.
- While an import runs, search and reading wait until it is finished.
- Other programs that run under your user account can see the path of an import, and the source and dates that you
  filter by, but not your search words. See [LIMITS.md](LIMITS.md) for what BackThought cannot protect.

### In a terminal

Search everything in your encrypted working index locally:

```sh
backthought search "quarterly invoice"
backthought search "dentist" --profile me --from 2025-01-01 --until 2026-01-01
```

Type plain words. A result holds all of them, and the last word also finds longer words that
start with it (`kay` finds "kayak"). Punctuation does not matter. For a raw SQLite FTS5
expression, add `--fts`: `backthought search "invoice NOT draft" --fts`.

Every result shows its own date, source, and event number. An item without a date shows
`imported` and the import date. `--from` and `--until` filter by the item's own date and leave
out items without one. To filter by import date, use `--imported-from` and `--imported-until`.

Results come best match first. Add `--sort newest` to get the newest of all matches instead; items
without a date are then last.

List everything by date, newest first, and read one item (use the number after `event`):

```sh
backthought timeline --from 2025-01-01
backthought timeline --undated
backthought show 42
```

The timeline shows 50 items at a time and then prints the `--before` value for the next page.
`--undated` also lists items without a date, at the end. `show` prints the readable text. It
removes HTML from mail, calendar and contact items, and keeps a plain text item as it was written.
An all-day calendar event shows its days, with the last day included. A calendar time that ends in
`Z` is UTC; any other is the local time that the calendar holds, with its time zone when it names one.
The timeline and the date filters still [read such a time as UTC](LIMITS.md#5-calendar-times).
For a very large item it prints the first part and says so.

**For scripts:** add `--json`. In v0.1 the JSON field `date` was the import date; it is now the
item's own date or `null`, and `importedAt` is the import date. To keep a value out of the process
list, send it on stdin after the credential:

| Command | stdin line 1 | stdin line 2 |
|---|---|---|
| `search --query-stdin` | passphrase or recovery key | search words |
| `show --id-stdin` | passphrase or recovery key | item id (JSON field `itemId`) |
| `timeline --before-stdin` | passphrase or recovery key | page position (JSON field `next`) |

Each needs `--passphrase-stdin` or `--recovery-key-stdin`, and exactly these two lines.

## 4. Second copy (offline backup)

Read [LIMITS.md — What the second-copy chain proves](LIMITS.md#2-what-the-second-copy-chain-proves-and-does-not-prove)
before relying on a second copy.

1. Connect an external drive formatted as exFAT, NTFS, or ext4 (FAT32 is
   refused because of its 4 GiB file limit).
2. Register the drive once:
   ```sh
   backthought vault copy init /path/to/drive/backthought-copy --label backup-1
   ```
3. Seal new segments to the drive during short sessions:
   ```sh
   backthought vault seal /path/to/drive/backthought-copy
   ```
4. Print or save the compact anchor shown after sealing, flip any hardware
   write-protect switch on, and disconnect the drive.
5. Schedule periodic reminders (`daily`, `weekly`, `monthly`, or `manual`):
   ```sh
   backthought vault schedule set --cadence weekly
   ```
6. Optional write-once optical export (no keyring by default so erasure is not
   defeated):
   ```sh
   backthought vault export-iso /path/to/archive.iso
   ```

## 5. Restore drill and full restore

Test your second copy without writing to it:

```sh
backthought vault drill /path/to/drive/backthought-copy
```

To restore onto a clean machine (or empty folder) using only the second-copy
drive, your printed anchor, your passphrase or recovery key, and BackThought:

```sh
backthought vault restore /path/to/drive/backthought-copy --vault /path/to/new-backthought --anchor "<compact anchor>"
```

If you restored using your recovery key, set a new passphrase afterwards:

```sh
backthought vault reset-passphrase --vault /path/to/new-backthought
```

## 6. Erasure and redaction

Read [LIMITS.md — Erasure and its limits](LIMITS.md#1-erasure-and-its-limits)
carefully before erasing data. BackThought reports three separate states (`hidden`,
`removed from the index`, and `key destroyed on N of M copies`) and never
collapses them into a single word.

- **Erase a whole profile (`partner`, `child`, or `other`):**
  ```sh
  backthought profile erase partner --confirm partner
  ```
- **Erase one collection:**
  ```sh
  backthought collection erase me/google-takeout-mail-2024 --confirm me/google-takeout-mail-2024
  ```
- **Redact one item** (hides immediately and adds a tombstone so re-importing
  the same bytes is refused; follow with `backthought vault rekey <collection>` to
  destroy the old collection key):
  ```sh
  backthought redact 42 --confirm 42
  backthought vault rekey me/google-takeout-mail-2024
  ```
- **Check erasure status and see which second copies still need a seal:**
  ```sh
  backthought erase status partner
  ```

After any erasure or collection rekey, run `backthought vault seal` on every
second-copy drive so old keys are replaced there too.

## 7. Upgrade and uninstall

- **Upgrade (Windows setup wizard):** Download, verify and run the new setup
  `.exe`. It upgrades in the same folder and removes program files that the new
  version no longer uses. Files that you added yourself stay. If one of them has
  the name of a new program file, setup stops before it changes anything and
  names the file.
- **Upgrade (`install.ps1` / `install.sh`):** Download the new archive and its
  matching script and run the installer again. The installer verifies the new
  archive and stages a `backthought check` before switching the active launcher; if
  anything fails, your previous version keeps working.
- **Downgrade:** Refused by default. With the setup wizard, uninstall BackThought
  first, then run the older setup `.exe`; your vault is not touched. With the
  scripts, pass `-AllowDowngrade` (Windows) or `--allow-downgrade` (Linux) only if
  you intentionally need an older version. An older binary will still refuse a
  vault or index written with a newer format.
- **Move the Windows wizard installation:** Uninstall it first, then install into
  the new folder.
- **Uninstall:**
  - Windows (setup wizard): **Windows Settings -> Apps -> Installed apps -> BackThought -> Uninstall**
  - Windows (portable `install.ps1`): `powershell -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall`
  - Linux: `sh ./install.sh --uninstall`

  Uninstall removes only installed BackThought files and the BackThought
  launcher/shortcuts/PATH entry. Your vault folder and configuration
  folder are left untouched.

## 8. Troubleshooting

- **`backthought` is not recognized after installing:** Open a new terminal so the
  updated `PATH` takes effect (on Linux, confirm `$HOME/.local/bin` is on your
  `PATH`).
- **SHA-256 mismatch during install:** Re-download the archive and matching
  installer from the same release. Never bypass verification.
- **Encrypted index failed to load (`[ADDON]`):** Run `backthought check` to see if
  your OS/architecture matches the bundle (Windows x64 or Linux x86_64 with
  glibc 2.35+).
- **Vault busy (`[BUSY]`):** Only one heavy BackThought command runs on a vault at
  a time. Wait for the active command or wizard step to finish.
- **Rollback or tamper warning on a second copy:** Stop immediately. Do not
  overwrite the drive; compare its anchor against your printed anchor and your
  working vault.
