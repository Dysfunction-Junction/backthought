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
6. **First import (`backthought import`):** Choose what you want to import, follow the
   steps to get the file, and paste its full local path. [Import your data](#import-your-data)
   lists the sources.

Command-line equivalent for creating a vault and importing directly:

```sh
backthought init
backthought import /path/to/takeout.zip
```

### Import your data

BackThought reads files that you download yourself. It never signs in to a service and never uses the
internet. The Import screen shows the steps for each source.

| Source | Name for `--as` | What it reads |
|---|---|---|
| Google | `google-takeout` | Mail, Calendar, Contacts and Chrome history, from takeout.google.com |
| Facebook messages | `facebook-messages` | The messages, from an export in JSON format |
| ChatGPT | `chatgpt-chats` | Your chats, from the export of your data |
| Claude | `claude-chats` | Your chats, from the export of your data |
| Notes in Markdown files | `markdown-notes` | The `.md` files in a `.zip` of your notes folder, for example from Obsidian |
| Records file | `backthought-records` | A file that another program made (see below) |

```sh
backthought import /path/to/takeout.zip
backthought import /path/to/notes.zip --as markdown-notes
backthought import /path/to/chatgpt.zip --as chatgpt-chats
```

Without `--as`, BackThought recognises Google, Facebook and a records file by itself. Name the source for the others. You can import the same
file twice: nothing is added the second time. After an import you see how many items were added, were already
there, were refused or could not be read.

- **Chrome history:** one item for each day.
- **Facebook messages:** one item for each chat and month. Chats with end-to-end encryption can be missing from
  the file that Facebook gives you.
- **ChatGPT and Claude:** one item for each chat, with the date on which it began. Export again later and import the new
  file: a chat that is longer replaces the earlier one in search and the timeline. You see what you and the app said,
  the code and documents that it wrote, and the text of pasted attachments. What the app thought, and the web pages and results that its
  tools sent back, stay in the stored chat and are not shown or searched. A ChatGPT chat in which you edited a question
  shows the branch that ChatGPT shows, and below it the other versions.
- **Markdown notes:** one item for each note. The title is its first heading or its file name. It has a date only
  when `date` or `created` stands at the top of the note, between two lines with `---`.

[LIMITS.md](LIMITS.md#6-imports) says what an import does not do.

#### The records file

You can write a converter for any other app. It makes one `.zip` file that BackThought can import.

- The files in the zip have the path `backthought-records/v1/<category>/<any name>.jsonl`.
- The category is one of `messages`, `calls`, `notes`, `browsing`, `contacts`, `documents`, `other`.
- Each file is UTF-8 text with one JSON object on each line. A line ends with a line feed (LF) and has at most
  8 MiB. One line is one item. There are no empty lines.
  Windows line ends (CR LF) work too; the CR then belongs to the line, so the same file with other line ends gives
  other items.

| Field | Required | Value |
|---|---|---|
| `v` | yes | `1` |
| `id` | yes | 1 to 200 characters: `A-Z a-z 0-9 . _ : -`. The same record must always get the same id, and an id stands only once in a file. |
| `title` | yes | 1 to 300 characters on one line |
| `text` | yes | The text to read and search. It can be empty. |
| `time` | no | `2024-03-10T08:30:00Z` (UTC) or a day, `2024-03-10` |
| `origin` | no | Where it comes from, up to 100 characters on one line |
| `people` | no | A list of up to 50 names with up to 200 characters each |
| `sensitivity` | no | `public`, `personal`, `private`, `clinical`, `child` or `secret`. It can only raise the level that BackThought gives the item. |

BackThought keeps other fields in the stored item and does not use them. Example:

```json
{"v":1,"id":"call:1042","title":"Call with Nora","time":"2024-03-10T08:30:00Z","people":["Nora"],"text":"About the garden."}
```

A line that breaks a rule is counted as an error, and the import goes on.

**To change a record, write it again with the same id.** If a line changes, even by one space, the import adds it as the
new version of that record. Search and the timeline then show the new version only. The vault keeps the older ones.

- The version that you imported last is the one that shows. So import files in the order in which they were made. An older
  file that you never imported before puts its older texts in front.
- An import never stores the same line twice. So you cannot go back to an earlier text by importing its file again.
- A record in a collection that you named yourself with `--collection` is separate from the same record elsewhere.

### The drop folder

BackThought can import files by itself from one folder. You, or another program, save `.zip` files there. It works only
while BackThought is open and unlocked. Nothing runs when it is closed.

1. Choose **Import** in the app page. Under "Drop folder", choose **Turn on**. The page then shows the path of the folder.
   It is beside your vault and has the same name with `-drop` at the end.
2. Save a file there: a records file, a Google Takeout export, or another export that BackThought knows by itself. For a
   ChatGPT or Claude export, or for notes, use the form on the page.
3. BackThought looks every 15 seconds. It waits until the file is completely saved, and until you have not searched or read
   for 10 seconds. To start at once, choose **Look now**.

- An imported file moves to the subfolder `Imported`. A file that BackThought does not know, that is damaged, or in which
  no record could be read, moves to `Not imported`, and the page shows why. BackThought never deletes a file there, and the files are not encrypted. Delete
  them yourself when you do not need them any more.
- Everything in the folder is saved as your own data.
- If your export has more than one part, do not save it here: put all parts in one folder, and choose part 1 in
  the form. Parts that are here together stay where they are. But a part 1 that arrives alone is imported, because an export with only one part has the
  same name. It is then in `Imported`, and the page says so when a later part of a Takeout export arrives.
- A file that cannot be opened, for example because another program uses it, waits. After 2 minutes BackThought goes on with
  the newer files and tries this one again at each look.
- A file that changes while it is imported is imported again when it stays the same. If that happens three times in a row, the
  page says so.
- If something else goes wrong, for example a full disk, the file stays and BackThought pauses. It goes on when you unlock
  it the next time or choose **Look now**. **Stop import** pauses it too.
- The folder can hold at most 1,000 files and folders at its top level. With more, BackThought imports nothing from it.
- **Turn off** stops the imports. The folder and its files stay.

#### For programs that save files there

- Write the file under a name with another ending, such as `export.zip.part`. Rename it to `.zip` when it is complete.
- Write the files in the order in which they were made. BackThought imports the file with the oldest time first, then by
  name. Keep the time of a file when you copy it.
- Do not end a name in `-1.zip`, `-01.zip` or `-001.zip`: BackThought takes that for the first part of a larger export. So do
  not use a date with hyphens either: `export-2027-01-01.zip` and `export-2027-01-02.zip` look like two parts of one export.
  Write `export-20270101.zip`.
- The same `id` in a later file is a new version of that record (see [the records file](#the-records-file)).

## 3. Search

### In your browser

Double-click the BackThought icon, or run:

```sh
backthought open
```

Enter your passphrase. Then you can search, scroll the timeline, read an item, and import
more files. The page is served by your own computer (`127.0.0.1`) and loads nothing from the internet.
Mail and other items are shown as plain text, so nothing in them can run or load.

- **Show only** limits the search and the timeline to one kind, for example mail, messages or notes. A whole calendar is one item.
- **Hide sensitive records** is on each time you unlock. It leaves items at the levels secret, child and clinical out
  of the search and the timeline, and a line says that some are hidden. It is for the screen only, for example when
  someone sits next to you. It is not a lock: whoever has your passphrase can turn it off.
- **Use another vault** on the lock screen opens a different vault or makes a new one in an empty folder. Your first
  vault stays as it is, and you can go back to it in the same way.
- **Lock now** clears the page and forgets the passphrase. BackThought also locks itself after 15 minutes without
  use, and when you close the tab. A lock in one tab locks the others.
- After an update of BackThought, the first search can take a few minutes, because your vault is prepared for search
  again. This happens once.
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

Add `--source` to see one source only, and repeat it for more: `--source records/calls --source facebook/messages`.
Add `--hide-sensitive` to `search` or `timeline` to leave out items at the levels secret, child and clinical.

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
removes HTML from mail, calendar and contact items, and keeps a plain text item, a Markdown note and a chat with ChatGPT or Claude as it was written.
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
  For a line of a records file this also redacts the older versions of the same record. They can be in collections of
  other years, and each of those collections needs its own rekey.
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
- **The search index is damaged (`[INDEX_DAMAGED]`):** Close BackThought everywhere. Rename the folder `index` in the BackThought
  folder, for example to `index-old`. Then run `backthought index rebuild`. It makes a new index from your
  vault. When search works again, delete `index-old`: it is an old copy, and a later erasure does not reach it.
- **A lock file is damaged (`[FILE]`, and the message names a file that ends in `.lock.sqlite`):** Close BackThought
  everywhere. Then delete only the file that the message names, and try again. BackThought makes a new one. The file is in
  the folder `vault` of the BackThought folder, in `vault/keyring`, or in the folder of the second copy. Be careful in
  `vault/keyring`: the file `keyring.json` there holds your keys. Without it, nobody can open your vault.
- **Vault busy (`[BUSY]`):** Only one heavy BackThought command runs on a vault at
  a time. Wait for the active command or wizard step to finish.
- **Rollback or tamper warning on a second copy:** Stop immediately. Do not
  overwrite the drive; compare its anchor against your printed anchor and your
  working vault.
