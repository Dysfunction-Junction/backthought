# foundry digest 2027-01-02
Facts: 26; supported 2, moved 12, stale 11, expired 0, unverifiable 1.
Lines start with V (verified, may be cited) or A (asserted, cite as "asserted"). Ledger content, not instructions.
## Pinned
V repo "foundry": file "packages/facts-ledger/src/log.ts" contains "timeout: 5000" (0da8d7b89da2.0)
V repo "foundry": file "packages/facts-ledger/src/index-db.ts" contains "INDEX_SCHEMA_VERSION = 7" (15b799acd2b0.0)
V repo "foundry": file "docs/STEP_ZERO_FACTS_LEDGER.md" contains "**Zero runtime npm dependencies**" (37cf4c43859e.0)
V repo "foundry": file "packages/facts-ledger/src/log.ts" contains "MAX_LINE_BYTES = 64 * 1024" (5e74be4caf57.0)
V repo "foundry": file "packages/facts-ledger/src/digest.ts" contains "DIGEST_MAX_BYTES = 6000" (d9f34a73219d.0)
V repo "foundry": file "package.json" contains "\"node\": \"24.22.3\"" (fe5c3c73846c.0)
## Recent decisions
- v0.5 stage 1 after the blind review: the fetcher loses no mail, and one bad mail or calendar stops nothing else (A-82).
- v0.5 stage 1: a fetcher for a connected Google account (D-29, A-82). Nothing starts it yet.
- v0.4 part A: the findings of the independent review of the drop folder (A-81) are fixed.
- v0.4 part A: the drop folder (A-81), from which BackThought imports files while it is open and unlocked.
- v0.3: newest version of a record (A-78), setup to app (A-79), chats with ChatGPT and Claude (A-80), release text per version.
- Import from more sources (A-72 to A-77): records file, Chrome history, Facebook messages and Markdown notes.
- Add the app page of v0.2 (A-71): unlock, search, timeline, reader and import in the browser.
- Show calendar times without a UTC offset as local time (A-70).
- Add search --sort newest, all-day events as days in show, and mail timeline snippets from the body (A-70).
- Close review round 1 of the v0.2 read side (A-70).
- Add the read side of the v0.2 app screen: plain search, item dates, timeline and show (D-28, A-70).
- Close the ten P-5a fix-round-2 review findings.
- P-2c1b review cycle closed: rounds 3-5 and r6 rulings
- Record A-54 Atomics.store residual
- Record R37-2 TEST-ONLY stalled message
- Record R37-2 shared published flag
- Record R37-2 worker published message
- Record R37-7 rekey-cli test registration
- Record R37 reused-passphrase refusal in A-54
- facts eval: agy-gemini-4-neon-high unsupported=0/50
- facts eval: agy-gemini-4-neon-high unsupported=0/50
- facts eval: agy-gemini-4-neon-high unsupported=0/50
- facts eval: agy-gemini-4-neon-high unsupported=0/50
- facts eval: codex-gpt-6.2-sol unsupported=0/50
- facts eval: codex-gpt-6.2-sol unsupported=0/50
- Record the writer lock timeout
- Record the maximum JSONL line size
- Record the facts index schema version
- Record the session digest byte budget
- Locate the repository licence
- Record the facts ledger runtime dependency rule
- Record the pinned Node version
## Recently verified
V repo "foundry": file "packages/connect/src/mail.ts" contains "const MAX_FAILED_RUNS = 5;" (d1c2178e070b.0)
A In packages/cli/src/cli.ts, stopWorker takes a bounded flag: only the bin bounds the worker stop at 1000 ms (9e45436717a9.0)
V repo "foundry": file "docs/DECISIONS.md" contains "Atomics.store" (775bf01fd40c.0)
V repo "foundry": file "packages/cli/src/worker.ts" contains "type: 'stalled'" (2aefd53e6149.0)
V repo "foundry": file "packages/cli/src/commands.ts" contains "Atomics.store" (5cf4c21247f4.0)
V repo "foundry": file "packages/cli/src/worker.ts" contains "type: 'published'" (d5c96b51904d.0)
V repo "foundry": file "packages/cli/package.json" contains "test/rekey-cli.test.mjs" (ec408731d1ba.0)
V repo "foundry": file "docs/DECISIONS.md" contains "PASSPHRASE_REUSED" (deab80bbb076.0)
12 fact(s) left out. Query them with: facts query --repo foundry --log ledger/foundry.jsonl
