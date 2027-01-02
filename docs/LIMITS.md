# BackThought Limits

Read this document before relying on BackThought for erasure, tamper detection, or
long-term storage. Each section below reproduces the normative specification
from [ARCHITECTURE.md](ARCHITECTURE.md) verbatim between markers so it cannot
drift from the system design, followed by plain-language guidance.

## 1. Erasure and its limits

Plain-language summary: BackThought stores records in append-only encrypted
segments, so "erasing" a profile or collection destroys its encryption keys
rather than rewriting old sealed files. Always update every second-copy drive
after an erasure so old keys do not survive on offline copies.

<!-- ARCH-5.7 -->
Limits, to be printed in the docs and shown in the erase dialog:

1. Erasure is only as complete as the destruction of every copy of the key. An old keyring
   on a forgotten backup, or burned to write-once media, keeps the data readable to anyone
   who also has the passphrase or recovery key. Copies BackThought did not make are invisible
   to it: file-history and shadow-copy features of the operating system, and the version
   history of a cloud-sync folder. The wizard warns when the vault folder is inside one.
2. Flash storage may retain old blocks of an overwritten keyring. Someone with the
   passphrase and forensic tools is not ruled out. Erasure removes the data from the
   product's reach; it is not a forensic guarantee.
3. Ciphertext of erased data stays in sealed segments forever. Its size and the fact that
   it existed remain visible.
4. Data already copied out of BackThought (exports, screenshots, model prompts sent elsewhere
   by the user) is outside its control.
5. Erasing one item by re-key costs a rewrite of that collection.
6. The person who asked cannot check it. The vault's owner holds the keys, so erasure is
   the owner's act and the owner's word. BackThought provides a technical property. It does
   not provide proof to a third party or compliance with any particular law.
<!-- /ARCH-5.7 -->

## 2. What the second-copy chain proves (and does not prove)

Plain-language summary: Sealed segments are tamper-evident, never tamper-proof.
Keep your printed anchor or your working copy so BackThought can detect if an
offline drive is rolled back or replaced with an older copy.

<!-- ARCH-8.2 -->
A drive that simply lacks the newest segments is internally consistent. Rollback,
truncation at the end and whole-drive replacement are detectable **only** by comparing
against a chain head held somewhere else: the working device, the other copy, or the
printed code. The product stores the head in all three places and checks at every
session. The docs say "tamper-evident", never "tamper-proof" or "undeniable".

Two limits no design removes: an anchor that is itself out of date cannot reveal the loss
of segments written after it, and an exact copy of a drive is indistinguishable from the
original. A damaged copy is repaired from the other copy, which is why there are two.
<!-- /ARCH-8.2 -->

## 3. Threat model

Plain-language summary: BackThought protects your vault at rest and detects offline
tampering, but it cannot defend against malware running under your own user
account while the vault is unlocked.

<!-- ARCH-10 -->
| Threat | Covered? | How |
|---|---|---|
| Lost or stolen second-copy drive | Yes | Encrypted content and labels. Clear metadata includes sizes, dates, event ranges and key IDs (sections 4.5 and 5.4) |
| Stolen working device, powered off | Yes, if no `os-protected` key cache | Vault and index encrypted at rest |
| Malware running as the user while unlocked | No | It can read what the user can read. Stated plainly. |
| Ransomware or a bug rewriting the working copy | Detected and recoverable | Hash chain plus an offline sealed copy it could not reach |
| Silent edit of history on a sealed copy | Detected | Chain and manifests |
| Swap of a sealed drive for an older state | Detected if an independent chain head exists | Section 8.2 |
| Administrator on the same machine bypassing read-only flags | Not prevented by software | Hardware write-protect or write-once media |
| Drive failure, fire, loss | Not prevented | Two copies in two places, scheduled verify, restore drill |
| Forgotten passphrase | Recoverable with the recovery key only | Section 5.3 |
| A person asks for their data to be removed | Yes, with the limits in 5.7 | Key destruction |
| Supply-chain compromise of a dependency | Reduced | Minimal dependencies, pinned versions, hash-verified releases |

Network exposure in v1 is zero listening ports except the loopback wizard and app page (one server), which binds
`127.0.0.1` on a random port, exchanges a one-time token for an `HttpOnly` `SameSite=Strict`
cookie named for its port, enforces `Host` and `Origin` on POST with no CORS, serves the page with
`Referrer-Policy: same-origin` (everything else `no-referrer`), and serves a fixed endpoint list (A-59, A-60, A-71).
<!-- /ARCH-10 -->

## 4. Platform and signing status (Windows Smart App Control)

> **Windows 11 Smart App Control: untested and not supported in unsigned builds (`D-25`).** GitHub runners do not enforce Smart App Control, and passing CI is not evidence that BackThought runs with it enabled. Never disable Windows Smart App Control to run BackThought; Smart App Control verification (`O-2`) moves to the first SignPath-signed build after public release.

- **Windows SmartScreen / Smart App Control:** Release candidates are currently
  unsigned. A SHA-256 checksum proves the archive is intact; it does not make
  Windows trust the publisher. Never disable Windows Smart App Control to run
  BackThought.
- **WinGet:** Follows after the first Inno Setup `.exe` wizard release and
  SignPath Foundation code signing.
- **Installers and PATH:** Do not run two installers that change your user `PATH` at
  the same moment. Windows cannot fully protect one program's change from another's.
- **Supported v1 platforms:** Windows 10/11 (x64 only; Windows on ARM64 is
  refused) and Linux (x86_64 with glibc 2.35 or later; musl and root installs
  are refused). macOS is deferred.

## 5. Calendar times

BackThought does not convert time zones. When a calendar gives a time with a zone name
(`America/Chicago`) or with no zone, `backthought show` prints the local time as the calendar
holds it. The item date of that calendar, its place in the timeline and the date filters read
the same time as UTC, so they can be off by some hours, and near midnight by one day.

## 6. Imports

- **Only new entries are added, but a changed one is a second item.** A newer export of the same
  web history or chat adds the new days and months. A day or month that was not complete in the
  first export is then there twice: once as it was, and once complete. BackThought never changes
  an item that is stored. A Facebook chat whose title or members changed is there twice as a whole.
- **Of a line of a records file, and of a chat with ChatGPT or Claude, only the version that was imported last is shown.** The vault keeps the older ones,
  so they still take space and can be read with your passphrase by other programs. BackThought cannot tell which of two
  files is newer: an older file that you import later puts its older texts in front.
- **Days and months are in UTC.** A web visit or message near midnight can be in the item of the
  day or month before or after.
- **Errors are counted.** A part of a file that is damaged or too long is not stored, and the
  import shows how many there were. The limit is 8 MiB for a line of a records file or a
  chat with ChatGPT or Claude, and 1 MiB for a web visit or a Facebook message.
- **Search holds the first 1 MiB of text of one item**, and at most 1,024 pieces of 800 characters.
  Of one web visit it holds 2,000 characters of the title and 500 of the address. The vault holds
  all of it.
- **Facebook messages are read from one folder layout only:** `your_facebook_activity/messages/...`. An
  older export that has `messages/...` at the top is not read.
- **A chat with ChatGPT or Claude is read from `conversations.json`** (or `conversations-000.json` and so on). These
  companies do not describe their files and can change them. BackThought stores each chat as it stands in the file, so a
  later version can read more of it. Of one chat it reads at most 50,000 messages. Claude projects are not imported.
- **Pictures, videos and other files** of a Facebook, ChatGPT or Claude export or a notes folder are not imported.
- **A zip file that is packed more than 100 to 1** is refused, as protection against files that are
  made to fill a disk. If your own file has so much repeated text, pack it without compression.
- **Files in the drop folder are not encrypted**, before and after the import. BackThought never deletes them, and erasing
  an item in the vault does not touch them.
- **Every program that runs as you can add records through the drop folder** while it is on. It cannot read your vault that
  way. But a record with the same id as one of yours becomes its newest version, and search then hides yours. The vault
  keeps both. Turn the folder on only if you trust the programs on your computer.
- **The path of a file is visible to other programs of yours while it is imported**, because it is an argument of the
  process. Your passphrase is not.
- **The first part of a larger export is imported when it is alone in the drop folder.** An export with only one part has the
  same name, so BackThought cannot know that more parts will come. Save an export with more parts in a folder of its own.
- **A file time decides the order in the drop folder.** A program that copies an older file and gives it a new time puts older
  texts in front.

## 7. The switch "Hide sensitive records"

It changes only what search and the timeline show on the screen. It is not a lock. Whoever has your
passphrase can turn it off and can read everything. BackThought sets the levels with simple rules
and with what an import file says, so a sensitive item can have a lower level and stay visible.
