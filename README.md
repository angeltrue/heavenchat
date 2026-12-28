# ⚠️⚠️⚠️ AI SLOP WARNING — READ THIS FIRST ⚠️⚠️⚠️

> [!CAUTION]
> # 🚨 THIS ENTIRE PROJECT IS AI-GENERATED SLOP 🚨
>
> **THIS CODE WAS VIBE-CODED BY AN AI. IT IS NOT AUDITED. IT IS NOT PRODUCTION-READY. IT MAY CONTAIN BUGS, SECURITY HOLES, HALLUCINATED PROTOCOL DETAILS, AND/OR CURSED CODE.**
>
> **IT WILL PROBABLY EXPLODE YOUR PC, MELT YOUR GPU, CORRUPT YOUR NOSTR KEY, LEAK YOUR DATA, AND INSULT YOUR ANCESTORS.**
>
> ## 🛑 DO NOT INPUT SENSITIVE DATA 🛑
>
> **DO NOT PASTE YOUR REAL NSEC, PRIVATE KEY, SEED PHRASE, PASSWORD, WALLET CREDENTIALS, OR ANYTHING YOU CARE ABOUT INTO THIS APP. USE A BURNER KEY. ASSUME ANYTHING YOU TYPE HERE IS PUBLIC.**
>
> **THIS IS EXPERIMENTAL AI GARBAGE PROVIDED WITH ABSOLUTELY NO WARRANTY. USE AT YOUR OWN RISK. REVIEW THE CODE YOURSELF BEFORE TRUSTING IT WITH ANYTHING. IF IT BREAKS, THAT'S YOUR PROBLEM — AND ALSO KIND OF EXPECTED.**
>
> **YOU HAVE BEEN WARNED. PROCEED AT YOUR OWN PERIL.** 🤖💥🔥

---

# heaven

A terminal-style Nostr client: one monochrome hue in 24 shades, a minimal header and footer, ASCII menus, Vim keys and `:` commands, **geohash chat (kind 20000)** with automatic all-geohash logging and 3-day local history, a separate read-only note browser (all geohashes or per-channel), NIP-17 encrypted DMs and NIP-13 proof-of-work filters.

`heaven` is a static, vanilla TypeScript + Vite application. No framework, no backend, no accounts, no cookies, no telemetry. The runtime is limited to `nostr-tools` + `@noble/*`.

The first visit generates a random secp256k1 key and an **`angel` + four random digits** username (for example `angel4821#e090`). The generated key and username are remembered in this browser, so reloading keeps the same identity. Paste or create another key under **Settings > account > keys & backup**; **panic wipe** clears everything and starts a fresh remembered random identity.

![heaven Home — every logged geohash message](docs/screenshots/desktop-home.png)

| Geohash chat | Notes browser | Account settings |
| --- | --- | --- |
| ![Desktop chat](docs/screenshots/desktop-chat.png) | ![Desktop notes](docs/screenshots/desktop-notes.png) | ![Account settings](docs/screenshots/desktop-account.png) |

More in [`docs/screenshots/`](docs/screenshots/): filters + proof-of-work folds, appearance schemes, profile viewer, message menu, Help with ASCII logo, DMs, offline banner, panic confirmation, and phone/tablet/landscape layouts (55 screenshots).

---

## Quick start

Requirements: **Node 20.19+ or 22 LTS** and npm.

```bash
npm install
./start.sh             # dev server on http://127.0.0.1:5173
# or: npm run dev, or pass --host 0.0.0.0 to ./start.sh

npm run build
npm run preview        # production build on http://127.0.0.1:4173
```

`start.sh` is executable, installs dependencies if `node_modules` is missing and runs Vite on `127.0.0.1:5173`.

Deploying: `dist/` is a static site. Copy `public/_headers` into your host's header configuration (Netlify/Cloudflare Pages format; it adds `frame-ancestors 'none'`, which a `<meta>` CSP cannot express) and keep the injected production CSP in `dist/index.html`.

**GitHub Pages:** pushes to `main` build and deploy automatically via `.github/workflows/deploy.yml` (`actions/upload-pages-artifact` + `actions/deploy-pages`) to `https://angeltrue.github.io/heavenchat/`. The workflow sets `PAGES_BASE=/heavenchat/` so Vite rewrites asset and favicon URLs under the project subpath, runs lint/typecheck/unit tests/bundle checks, and adds `.nojekyll`. Enable **Settings → Pages → Source: GitHub Actions** once in the repository; GitHub Pages ignores `public/_headers` (the built-in `<meta>` CSP and referrer policy still apply). Local builds keep the root `/` base.

### Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Vite dev server on `127.0.0.1:5173` |
| `npm run build` | `tsc --noEmit` + production Vite build into `dist/` |
| `npm run preview` | Serve `dist/` on `127.0.0.1:4173` |
| `npm run typecheck` | Strict TypeScript check |
| `npm run lint` | ESLint 9 (TypeScript + `no-unsanitized`) |
| `npm test` | Vitest unit/crypto/parser/geochat suite (no network) |
| `npm run test:e2e` | Build + Playwright against a fake in-page relay |
| `npm run check:bundle` | gzip budgets for `dist/` |

Playwright uses `/usr/bin/chromium-browser` if present (override with `PLAYWRIGHT_CHROMIUM_EXECUTABLE`). The E2E suite serves `dist/` with `vite preview` on `127.0.0.1:4173` and never contacts public relays.

---

## Interface

- **Header (minimal, fixed 32 px desktop / 44 px mobile, title 12.5 px):** brand prompt `> heaven_` (single click goes Home; triple-click opens the panic-wipe confirmation), current path and sub-status (`~/home`, `~/#u4pruy`, `~/notes`, `~/@bob`), channel-only `[users]` and `[notes]` actions, and your own handle `@username#last4` on the right. Clicking the handle opens your profile viewer. Overlay headers (Help, Settings, Profile, Users, JSON, Panic confirm) use the exact same height and title size as the main header.
- **Footer only, no sidebar:** fixed-height hint line (always present, single line, so footer height never changes between Home, Notes, channels and DMs), composer line with a **small single-symbol static indicator** (`>` for NORMAL/INSERT, `:` for COMMAND), the input, the `[ img ]` encrypted image attach control right before `[ send ]`/`[ run ]`; then a status bar with a **solid mode button** (`NORMAL` / `INSERT` / `COMMAND`; click to switch NORMAL ↔ INSERT, or cancel COMMAND), six footer navigation items in this order: `~ home`, `# join`, `@ dms`, `* notes`, `= settings`, `? help`, and a relay status pill (`* 55/55 relays`). On phones the status bar stacks into two rows; touch targets are at least 44 px.
- **Composer discipline:** clicking/tapping the composer line **never** enters INSERT and never focuses the input from NORMAL. Only `i`/`a`/`I`/`A`, the footer mode button, `:`, or opening Reply enters an input mode. Clicking the input while in COMMAND keeps COMMAND.
- **Monochrome, always:** every scheme is a single hue in **24 distinct shades** (`--c0`…`--c23`). All backgrounds, text, borders, links, user colours, danger states and focus rings come from that ramp. Seven schemes:

  | Scheme | Hue | Id |
  | --- | --- | --- |
  | Neuromancer (default) | golden amber (hue ≈44°, not orange) | `neuromancer` |
  | Coldwave | cyan (cooler/less aqua) | `coldwave` |
  | Blade Runner | neon blue | `blade-runner` |
  | Matrix | green | `matrix` |
  | Burning Chrome | white | `burning-chrome` |
  | Hardwired | red | `hardwired` |
  | Cyberpunk 2077 | magenta | `cyberpunk` |

  Stored ids from earlier releases migrate automatically (`ghost` → `coldwave`, `tron` → `coldwave`, `snow-crash` → `burning-chrome`, `akira` → `hardwired`, `redline` → `hardwired`, `altered-carbon` → `cyberpunk`). Pick one in **Settings > appearance**; it persists in `localStorage`. The same tab has a `scanlines and glow` toggle. All palettes have 24 distinct shades; the main text shade is ≥5.8:1 against the panel background in every scheme.
- **ASCII controls:** buttons are plain `[ label ]`, checkboxes `[x]`/`[ ]`, radio options `( )`/`(*)`, selected tabs/menu rows are inverse blocks, and the message menu shows `> label` on hover/focus. Settings and Help use `+`/`-` collapsible folds.
- **Usernames:** every displayed user is `name#last4` (last four hex characters of the pubkey that signs the message/event), or `anon#last4` when no name is known — never an npub as a display name. Geohash chat uses your consistent chat identity suffix; account views use the account key's suffix. Own chat messages never show a `(you)` tag.
- **Overlays:** full-screen terminal pages (Help, Settings, Profile, JSON event viewer, Users, Panic confirm) with identical header sizing/layout, plus a viewport-clamped popover / scrollable bottom-sheet message menu, with focus trap and `Esc` to close. Right-click opens the message menu on notes, channel and DM messages. The Users overlay uses the same settings-list rows and headings as Settings.

---

## Geohash chat (kind 20000)

- **Messages are NIP-01 kind 20000 ephemeral events** with tags `["g", geohash]`, optional `["n", nickname]`, and `["client", "heaven"]`. The outbound `["t", "teleport"]` tag is intentionally **omitted**; incoming teleport tags are still parsed. Presence heartbeats are **kind 20001** (empty content, `g` tag only, no nickname).
- **Global logging — Home always scans every geohash in real time:** a background collector subscribes to the 55 built-in relays **plus all 210 bundled top-five-eligible geo relays** (234 unique URLs) with `{ kinds: [20000], since: now - 3 days, limit: 100 }` **without a geohash filter**, so every geohash's five closest geo relays are covered without opening that channel. The geo relay directory is split into a lazy chunk (`geoRelaysLazy.ts`) loaded when the session starts, keeping it out of the initial bundle. The bundled directory snapshot starts from the upstream 343-row list and keeps the five lexicographically first hosts of each co-located group: host tie-breaking means the other 133 can never enter a top-five set, and pruning them keeps the browser's ~234 long-lived sockets below the Chromium WebSocket cap so DM/channel connections still succeed. The collector validates every incoming event (signature, geohash tag, optional PoW minimum, block list) in a **bounded, time-sliced queue** (8 ms slices, 2000-event cap, cheap duplicate/size prechecks), logs it under **every** `g` tag it carries (Home deduplicates by event id) in batched storage/DOM flushes, and forwards live messages matching the open channel directly into that channel view even if the message arrived on a relay outside the channel's own subscriptions. It stays active in every view; the 15 s re-scan is single-flight and paused on hidden tabs, with scans also on focus / visibility / online / returning Home / `:refresh`. Home renders up to the latest **300** logged rows synchronously and appends live arrivals incrementally in chronological order (preserving scroll unless already at the bottom); the header count reflects all retained messages while older rows stay in the bounded local store. There is no join form and no `No messages yet` placeholder on Home; the Home header shows only the message count (`N messages`), never `last 3 days`.
- **Channel subscriptions:** joining a geohash subscribes on the **15 geo relays closest to the geohash centre plus all built-in relays** (from the bundled 210-relay top-five-eligible snapshot in `src/nostr/geoRelays.ts`, 3D unit-sphere ranking + host tie-break; the closest five are always included) with `{ kinds: [20000, 20001], '#g': [geohash], since: now - 3600, limit: 200 }`, plus `{ kinds: [7, 5], '#g': [geohash], since: now - 3 days, limit: 500 }` for chat reactions/deletions. Outgoing chat messages publish to the union of the nearest geo relays and the built-in relays so the global feed and clients with slightly different relay snapshots still see them; live messages logged by the global collector are injected into the open channel as well, and history reloads from the shared 3-day store, so a dead or unreachable closest relay cannot leave a geohash silent.
- **One real key everywhere:** chat messages are signed with the **current account signer** (the remembered/imported local key, or the NIP-07/NIP-46 signer), so the pubkey in the top-right profile viewer, the Settings identity card, the header `#last4`, and every chat message you send are identical in all geohash channels. No derived or separate chat key is used; NIP-07/46 signers approve each chat signature through their normal `signEvent` flow. (The HMAC helper remains in `geohashChat.ts` for legacy fixtures/tests.)
- **Sending from Home:** the Vim-style command `:send <geohash> <message>` signs and publishes a kind 20000 message to that geohash without joining it, logs it to Home immediately, and returns to NORMAL. In a channel, the composer sends to the open geohash. Message menu actions in chat: quick + custom reactions, Mention, Reply, Profile, Hug, Slap, Block/Unblock, JSON, Copy. `:hug` / `:slap` (and menu Hug/Slap) send framed cyberpunk actions — `* 🫂 <username> syncs neural nets with <target#last4> *` and `* ⚡ <username> overloads <target#last4> with a neural spike *` (DMs use `you` as the target). **Any** framed `* action *` content renders as an italic action row with **both asterisks visible**, as do legacy `/me ...` lines. `:me <action>` sends `* <username> <action> *` in chat/DMs.
- **Replies:** channel and DM replies quote a snippet in the wire format `> @sender: snippet\nbody` (DMs also carry the NIP-17 `e` reply tag). Rows show a clickable `-> @sender: excerpt` block above the body.
- **Reactions:** NIP-25 kind-7 reactions work in geohash chat: `["e", targetId, "", targetPubkey]`, `["p", targetPubkey]`, `["k", "20000"]`, `["g", geohash]`, `["client", "heaven"]`, signed by the chat key on the geo relays. Toggling off publishes kind 5 with `["e", reactionId]`, `["k", "7"]`, `["g", geohash]`, `["client", "heaven"]`. Chips render under messages and update live; blocked/filtered authors and content are hidden.
- **Compact reaction controls (`[react:<id8>:<emoji>]`):** standalone kind-20000 messages in this format from other geohash clients are parsed strictly and **never shown as chat rows or logged on Home**. `<id8>` is the 1–16 character prefix of the target message id (first 8 hex chars in practice), and `<emoji>` is 1–4 graphemes (no whitespace/`@`, valid printable reaction content ≤64 bytes). Each control toggles that sender's reaction chip on the prefix-matched message (same sender + target + emoji twice toggles off; controls arriving before their target are held pending and applied when the target arrives). NIP-25 kind-7/5 reactions still work alongside them.
- **Inline media previews in chat and Home:** geohash channel rows and Home rows render the same click-to-load media cards as Notes/DMs (images, audio, video, files and encrypted markers; never auto-loaded). `imeta` metadata (`m`, `alt`, `dim`, `fallback`) is retained in a sanitized per-message budget (max 4 tags, ~2 KB, only media keys) alongside the 3-day local chat history, so extensionless image URLs still classify and preview after leaving/rejoining or reloading without letting hostile tags bloat storage.
- **Sending image files (`[ img ]`, right before `[ send ]`):** in a geohash channel or DM, `[ img ]` opens a local file picker (no link entry). The raster image is resized to at most 1024 px and re-encoded through an offscreen canvas to a JPEG ≤512 KB, with **all metadata removed** — EXIF (including GPS/Artist/orientation), XMP, IPTC, ICC profiles and JPEG comments never survive; an explicit JPEG segment filter strips APP1–APP15/COM as defense-in-depth. It is encrypted locally with AES-256-GCM (random 256-bit key + 12-byte nonce), uploaded as an opaque `application/octet-stream` blob through BUD-02 Blossom `PUT /upload` (kind-24242 upload auth signed by a fresh ephemeral key), and sent as a Bitchat-compatible encrypted media descriptor `[bitchat-media:v1:<base64url-json>]` — never as a plain URL link. The descriptor marker is hidden from message rows; recipients see a click-to-load encrypted image card that downloads, verifies ciphertext/plaintext SHA-256 and size, and decrypts locally. Up to 4 Blossom servers are tried in order; a failed upload shows an error and sends nothing.
- **Mentions and geohash references:** typing `@` suggests current channel participants with autocomplete that accepts spaces and regex-special symbols in nicknames, inserting plain `@name#suffix` text (no NIP-27 URI rewrite in chat). Incoming mentions with spaces/symbols highlight as a single `.mention` and link to the profile when resolvable. Valid `#geohash` tokens (2–12 base32 chars, boundary-checked so `name#abcd`, `#`-prefixed words and URL fragments/query strings stay plain text) render as bold, underlined, clickable buttons that open that geohash channel.
- **Local history (3-day retention):** public kind-20000 messages are stored in `localStorage` under `heaven:geochat:v1` (`{ version: 1, channels: { geohash: StoredChatMessage[] } }`; max 500/channel, 60 channels, and a global budget of 4000 messages / ~1.2M characters so localStorage writes stay fast and bounded under flood), pruned to 3 days on load, save and `pagehide`, with writes debounced to 800 ms; a message carrying several `g` tags is stored under each tagged geohash while Home still renders it once. Leaving and rejoining a channel restores its messages even if the relay forgets them; `:clear` in a channel clears its saved history; panic wipe deletes all storage. DMs and drafts are never persisted.
- **Channel UX:** the quiet placeholder (`#geohash is quiet`) disappears as soon as the first message arrives. A **full-width** `N new messages - jump to latest` bar (left edge to right edge) appears **only** when scrolled deep into history (>120 px from bottom) and a new message arrives; clicking smooth-scrolls to the latest message and hides it immediately. The bar (and the Notes `N new messages` pill) uses a dark panel fill with an amber border and bright text instead of a solid bright fill. `Esc` in NORMAL leaves the channel. Your own message `...` trigger is horizontally aligned with everyone else's. Single-clicking the logo returns Home.
- **Users list:** channel headers expose `[users]`, opening a roster in the Settings list style showing every known participant (from stored history, live messages and kind-20001 presence) with `active now` / `active Nm/h/d ago` last-active times, sorted most-recent first; the channel header sub shows only the active-user count (`N here`, no message counter), DM threads show only `NIP-17`, and Home still shows its retained-message count. Outbound presence heartbeats are not sent.
- **Receiving:** signature-verified kind 20000 messages and kind 20001 presence events; nicknames learned from `n` tags (NFC-normalised, control/bidi-stripped, ≤255 UTF-8 bytes) and replay never lets an older message overwrite a newer nickname; history replay does not make old authors look active now, live arrivals do. Duplicate raw events are dropped before signature verification, blocked keys are filtered, and incoming PoW minimums apply when set.

### Wire compatibility and limits

- **Chat key equals the account key** across channels, Settings and the profile viewer; NIP-07/NIP-46 sessions sign chat with the connected account signer (approval prompts apply).
- **Reworded emotes** keep the framed `* … *` action shape but may not be parsed as actions by third-party wire parsers; heaven renders every framed action with both asterisks.
- **Reactions/replies in chat** are heaven extensions: NIP-25 kind-7/5 reactions with a `g` tag are not part of the base ephemeral chat filter; quoted replies use the `> @sender: snippet` text format without an extra e-tag in chat.
- **Outgoing teleport tag omitted**; kind-20000 events carry `g`, `n` and `client=heaven`.
- **Incoming PoW minimums:** raising **incoming messages min bits** above 0 hides geohash chat messages below the threshold because those events are not mined by default (default 0).
- **History is local-only:** public chat messages are saved in this browser's `localStorage` for 3 days; relays do not store ephemeral events.
- The geo relay directory is a bundled snapshot; there is no live refresh yet.
- Kind-1 notes published by earlier heaven versions lack an `n` tag and display as `anon#suffix` or from kind-0 profiles; they are never rewritten.
- The bundled wire protocol notes live in [`docs/PROTOCOL_COMPATIBILITY.md`](docs/PROTOCOL_COMPATIBILITY.md).

---

## Notes browser (separate from chat)

- **Footer `* notes`** (`:notes` with no argument) opens the **all-geohash** read-only kind-1 note browser fed from the built-in relays (`{ kinds: [1], limit: 250 }`), filtering to events with a geohash tag. **Header `[notes]` inside a geohash channel** (`:notes <geohash>` also works) opens a cached **per-geohash** note feed using `{ kinds: [1], '#g': [geohash], limit: 200 }` on the channel's five closest geo relays plus the built-in relays. Geohash chat and notes never mix: channels subscribe only to kinds 20000/20001; Notes queries only kind 1. The header shows `Notes` with `all geohashes` or `#geohash` and the count.
- Rows start with bold, bright origin `#geohash` badges (clicking one opens that geohash chat), then `<name#last4>`, text, trailing timestamp. Notes show the kind-1 `n` tag nickname, else the kind-0 profile name, else `anon#last4`. Message rows show local 24-hour `HH:MM` for today and an explicit local `YYYY-MM-DD HH:MM` for older messages; day separators always show the explicit local date and the tooltip/accessible label carries the full local date/time, so old messages never look like today's.
- Images/audio/video and embeds load only after clicking `[ load image ]` / `[ load audio ]`; unusual aspect ratios are preserved (`width:auto; height:auto; max-width:100%; max-height:420px; object-fit:contain; align-self:flex-start`). Failures show an inline error with retry/open-original.
- Reactions stored on loaded notes are toggleable through the note message menu (quick + custom reactions); profile viewer, copy, JSON viewer, link/mention rendering, word filter reveal and scroll restoration work. The composer is read-only and explains how to open a channel to chat; Reply/Mention/Hug/Slap are disabled in Notes with a reason.

---

## Identity, usernames and signers

- **Remembered random key (relogging):** when a session starts without a remembered local identity, heaven generates a random key and `angelNNNN` username and stores `{ v, nsec, kind, name }` in `localStorage` under `heaven:identity:v1`. On reload the same key and username are restored (same `#last4`, same chat identity, same kind-0 name). Importing an existing key or generating a new key via the Settings buttons also persists that local identity; connecting a NIP-07/NIP-46 signer clears the stashed local identity for that session. Panic wipe deletes the stash; the new random identity booted after the wipe is remembered from then on.
- **One consolidated username** in **Settings > account** (`#set-username`) and the own-profile editor (`#own-username`, opened from the header handle or `:profile`). Saving publishes a merged kind-0 with **both** `name` and `display_name` set to the same value, preserving about/picture/`imeta` and other fields/tags, and always includes `["client", "heaven"]`. `:nick <username>` does the same and updates the remembered identity name.
- **Own profile picture file upload:** the own-profile editor has a `#own-picture` file picker (no picture URL field). Selecting a JPEG, PNG, WebP, GIF or BMP file and saving resizes it to at most 512 px / 256 KB, re-encodes it as a metadata-stripped JPEG, uploads it as a public `image/jpeg` blob through BUD-02 Blossom with an ephemeral kind-24242 upload auth event, and merges the returned https URL into kind-0 `picture` (existing pictures are kept when no file is chosen). The viewer still loads avatars only after clicking `[ load avatar ]`.
- **Default boot:** random secp256k1 key from the browser CSPRNG and a local username `angelNNNN` (CSPRNG digits, modulo-bias rejection). Local keys best-effort publish a kind-0 `{ name, display_name }` with `["client","heaven"]` on boot; offline, it stays local and remembered.
- **Settings > account** shows the username form and identity card directly, with advanced actions folded (`+` to expand, collapsed by default every time Settings opens):
  - **keys & backup** — reveal secret key (on-demand `LocalSigner.exportNsec()`, never rendered unless revealed), copy/hide with warning; import an existing key (`nsec1…` or 64-char hex, validated and never echoed); **new random key**;
  - **remote signer (NIP-46)** — lazy chunk: `bunker://` tokens and `nostrconnect://` requests, least-privilege permissions (`sign_event:0,1,5,7,13,20000,10050,22242`, NIP-44 encrypt/decrypt), exact-template verification and logout on close;
  - **browser extension (NIP-07)** — `window.nostr` adapter with exact-template verification and optional NIP-44; without NIP-44 DMs stay disabled.
- **Chat signing** uses the active account signer directly, so chat messages, the profile viewer (`npub`/`hex`) and Settings always show the same key; changing username/key or wiping replaces the signer for everything.

---

## Settings (3 tabs, decluttered with folds)

1. **account** — visible username form + identity card; folded **keys & backup**, **remote signer (NIP-46)**, **browser extension (NIP-07)** with summary metadata.
2. **filters** — three collapsed sections with live count summaries:
   - **word filter** (`+ word filter N terms`) — one term per line, ≤200 terms / 100 chars / 16 KB, NFKC-normalised, zero-width/bidi/control stripped;
   - **blocked users** (`+ blocked users N blocked`) — sorted list with unblock;
   - **proof of work** (`+ proof of work out 12 · in 0/0`) — `outgoing bits` (`#pow-bits`, 0–32, default 12, mined in a Web Worker for outgoing DM gift wraps), `incoming messages min bits` (`#pow-public-min`, 0–32, default 0, hides incoming kind-1 notes and kind-20000 geohash chat below threshold), `incoming DM min bits` (`#pow-dm-min`, 0–32, default 0, hides kind-1059 gift wraps below threshold before decryption).
3. **appearance** — seven monochrome schemes (Neuromancer, Coldwave, Blade Runner, Matrix, Burning Chrome, Hardwired, Cyberpunk 2077) and the `scanlines and glow` toggle.

**Relays are fixed** (55 built-in relays in `DEFAULT_RELAYS`, including widely used public relays, high-coverage geo relays, `wss://offchain.pub` used by older client releases, Bitchat's `wss://bitchat.nostr1.com`, `wss://relay.nostr.net`, `wss://buzz.cashu.space` and other live public/geo relays; the global geohash collector additionally subscribes to all 210 top-five-eligible geo relays in the bundled directory, 234 unique URLs) and never read from storage. **NIP-42 auth is automatic:** when a relay sends an `AUTH` challenge (such as `buzz.cashu.space`), the pool signs kind `22242` with the active signer, resubscribes after `OK`, and waits for in-flight auth before publishing; the transient `auth-required` NOTICE emitted before the AUTH round-trip completes is suppressed instead of shown as an error, and `auth-required` publish failures are retried rather than treated as permanent. Persisted keys are `heaven:settings:v1` (`{ powBits, powPublicMin, powDmMin, effects, theme }`), `heaven:wordfilter:v1`, `heaven:blocked:v1`, `heaven:identity:v1` (remembered local key + name) and `heaven:geochat:v1` (3-day public chat log); corrupt JSON is reset with a notice.

---

## Direct messages (NIP-17 + Bitchat/glub compatibility)

- **No inbox setup:** the inbox subscribes to all 55 built-in relays immediately (49 h lookback) and adds any relays from your own kind-10050 list. When a local/generated identity has no kind-10050 event yet, heaven publishes one advertising a curated 6-relay inbox (`DM_INBOX_RELAYS`: `relay.primal.net`, `relay.ditto.pub`, `nos.lol`, `nostr.data.haus`, `nostr.bitcoiner.social`, `relay.nostr.net`) so strict NIP-17 clients can start or continue a conversation with you; an existing kind-10050 list is never overwritten.
- **Recipient inbox discovery and delivery:** outbound lookup checks the recipient's **kind-10050** DM relay list and **NIP-65 kind-10002** relay list in stages — currently connected built-ins first (fast), then the recipient's NIP-65 **write and read** relays, then every other currently connected relay (including the geo relays already open for Home), and finally a full built-in/inbox retry — with signature-validated newest-event selection, a 5-minute positive cache and 15-second negative cache (manual retries refresh). The peer gift wrap is published to the **union of the recipient's kind-10050 relays, NIP-65 read/write relays and all 55 built-in relays**, with **strictly two-element `["p", recipient]` tags** (no optional relay-hint third element, which deployed clients reject). A stale or unreachable custom inbox relay therefore cannot block delivery, and recipients whose inbox list lives only on a custom, NIP-65 write, or geo relay are still reached. Gift-wrap and seal timestamps are only backdated up to **60 seconds** (`dmTimestampSkewSecs = 60`) so even clients using short rolling lookback windows catch up. Wraps conform to standard NIP-17/NIP-59, are verified in unit tests with `nostr-tools`' own `nip17.unwrapEvent` and against a strict NIP-17 interoperability validator (outer `p` tags, empty seal tags, seal/rumor signer binding, canonical rumor id, recipient `p` tag, timestamp plausibility, 16 KB plaintext cap), and incoming rumors may omit the optional `id` field (heaven computes the canonical id).
- **Publishing and status:** each relay is published independently. A DM row leaves `sending...` as soon as the first relay acknowledges, while slower/stalled relays keep retrying in the background without ever flipping the row back to pending; if every relay fails the row shows `failed: …` with Retry. Repeated identical messages sent within the same second get distinct rumor timestamps/ids so recipients do not deduplicate them.
- **Dual-format outbound delivery (standard + Bitchat/glub):** for every kind-14 DM/reply/action, heaven builds the standard NIP-17 plaintext wrap and, for local/generated keys and text ≤255 UTF-8 bytes, a second Bitchat/glub legacy wrap (`v2:` XChaCha20-Poly1305 outer/seal, empty-tag rumor, embedded `bitchat1:` packet) whose TLV message ID equals the standard rumor ID. Both wraps are published to the same relay set, and the message is marked sent on the first relay OK from either format. Standard clients decrypt the NIP-44 plaintext copy; glub.chat and older Bitchat/geohash-DM clients decrypt the legacy copy; current Bitchat accepts both and deduplicates them by the shared message ID so it shows one message. Remote signers (NIP-07/NIP-46) cannot derive the legacy XChaCha key and send the standard wrap only; text over 255 bytes has no legacy copy (current Bitchat still receives the standard copy).
- **Reload history:** DMs are never written to localStorage, but on reload/unlock heaven backfills recent gift wraps from relays and decrypts them as history, sorted by the rumor's true timestamp. Historical backlog never shows toasts, never increments unread badges, and newly arriving live messages still notify (including updating the visible DM list).
- **Standard NIP-17:** kind-14 rumor → kind-13 seal → kind-1059 gift wrap (one-time key, NIP-44 v2, randomized timestamps, self-copy, 12-bit PoW wraps by default). Outgoing rumors carry `["client", "heaven"]`. Replies quote the snippet (`> @name#last4: excerpt\nbody`), carry the `e` reply tag, and render a clickable quoted block; reactions, `:hug`/`:slap` (reworded neural-net/neural-spike actions), blocking, profile lookup, JSON viewer (shows the decrypted kind-14 rumor) and `:msg` all work; sender/peer names use `name#last4` / `anon#last4`.
- **Bitchat/glub compatibility:** current Bitchat accepts standard NIP-17 plaintext, while glub.chat (and older Bitchat geohash-DM builds) only decrypt legacy `v2:` XChaCha20-Poly1305 wraps whose kind-14 rumor content is an embedded `bitchat1:` packet with empty tags. Heaven therefore sends both formats for local keys / ≤255-byte text, sharing one message ID so dual-capable clients dedupe. Inbound, heaven accepts standard plaintext, embedded `bitchat1:` private-message packets (standard NIP-17 or legacy `v2:`), and legacy `v2:` envelopes (strict tag rules); ACK/receipt/group packets are ignored safely. Text over 255 bytes and reactions have no legacy wrap (reactions stay standard-only and legacy clients ignore them).
- **Embedded compatibility (lazy chunks):** plaintext NIP-17 rumors, embedded 1:1 packet payloads, legacy `v2:` XChaCha20-Poly1305 envelopes (strict tag rules), and encrypted remote-media markers decrypted locally with AES-256-GCM after hash/size/MIME checks (click-to-load). Packet encoding/decoding loads lazily; image encryption/upload and image resizing live in a separate lazy chunk.
- Status line `sending...` / hidden on sent / `failed: ...` with retry; phone layout switches between conversation list and thread with `<` back.

---

## Message menu

Click/tap a message row's non-interactive area or its `...` trigger; right-click also works on notes, channel and DM messages.

- **Geohash chat:** quick reactions (6 presets) + `React...` custom input, Mention, Reply, Profile, Hug, Slap, Block/Unblock, JSON, Copy. (Delete is notes-only; kind-20000 messages are ephemeral.)
- **Notes:** quick reactions + `React...`, Profile, Block/Unblock, JSON, Copy, Delete for own notes; Mention/Reply/Hug/Slap disabled with reasons.
- **DMs:** quick reactions + `React...`, Mention, Reply, Profile, Hug, Slap, Block/Unblock, JSON, Copy.
- **JSON** opens a full-screen Event JSON viewer (`pre.json-view`) with formatted, copyable data: the original signed kind-20000/kind-1 event, or the decrypted DM rumor (synthesized with tags for legacy/history-only rows).

---

## Vim keys and commands

Modes are shown twice: the small single-symbol static indicator at the start of the composer line (`>` NORMAL/INSERT, `:` COMMAND) and the solid footer mode button (`NORMAL` / `INSERT` / `COMMAND`). **Clicking the composer line never enters INSERT or focuses the input from NORMAL**; use `i`/`a`/`I`/`A`, the mode button, `:`, or Reply. Clicking the input while in COMMAND keeps COMMAND.

**NORMAL**

| Key | Action |
| --- | --- |
| `i` `a` `I` `A` | Enter INSERT and focus the input line |
| `:` | Open the command line (COMMAND) |
| `j` / `k` | Scroll one line down / up |
| `gg` / `G` | Jump to top / bottom |
| `Ctrl+d` / `Ctrl+u` | Scroll half a page down / up |
| `Ctrl+f` / `Ctrl+b` | Scroll a full page down / up |
| `ZQ` | Panic wipe immediately |
| `Esc` | Leave a geohash channel; close overlay/menu; cancel a pending prefix |

**INSERT** — `Enter` sends (refuses on read-only Home/Notes with a toast and keeps the text), `Tab` accepts a completion, `Up`/`Down` select completion items or browse history, `Esc` closes completion, cancels a reply, then returns to NORMAL. A second `Esc` in NORMAL leaves a geohash channel. `/` is plain literal text; there are no slash commands.

**COMMAND** — `:` in NORMAL or the `# join` footer control (prefills `join `). `Enter` runs, `Esc` exits, `Backspace` on an empty line exits, `Up`/`Down` browse command history. Successful commands return to NORMAL; failed commands stay in COMMAND with the buffer intact.

**GLOBAL** — `Ctrl+Shift+X` panics from anywhere; single-clicking the logo goes Home; triple-clicking the logo opens the wipe confirmation (`wipe everything` / `cancel`).

| Command | Usage | Action |
| --- | --- | --- |
| `:q` (`:q!`, `:quit`) | | Close channel → Home; Notes → Home; DM thread → DM list; DM list → Home; at Home shows `Already at home.` |
| `:home` | | Open Home (every logged geohash message) |
| `:notes` | `[geohash]` | Open the all-geohash note browser, or scope it to one geohash |
| `:join` | `<geohash>` | Join a geohash chat channel |
| `:leave` | | Leave the channel and return Home |
| `:dms` | | Open direct messages |
| `:send` | `<geohash> <message>` | Send a geohash chat message from Home without joining; logs it on Home |
| `:msg` (`:dm`) | `<npub\|nprofile\|hex> [text]` | Open a DM and optionally send encrypted text |
| `:profile` (`:whois`) | `[npub\|nprofile\|hex]` | Open a profile; no argument opens your own |
| `:hug` / `:slap` | `[npub\|nprofile\|hex]` | Send the reworded framed neural-net sync / neural-spike action (DM peer is default in DMs; target `you` in DM wire content) |
| `:me` | `<action>` | Send a framed custom action line `* <username> <action> *` |
| `:nick` | `<username>` | Change your consolidated username (publishes kind 0, updates remembered name) |
| `:block` / `:unblock` | `<npub\|nprofile\|hex>` | Local block toggle |
| `:blocked` | | Open Settings > filters |
| `:settings` | | Open Settings > account |
| `:refresh` | | Refresh the active Notes/channel/Home geohash feed/DM view |
| `:clear` | | Clear saved history for the current channel and reload, or reload Notes |
| `:help` (`:h`) | | Open Help (lazy-loaded ASCII logo, futuristic tagline, folded commands only, placeholder GitHub link) |
| `:panic` (`:wipe`) | | Wipe memory and local data immediately and reload |

---

## Panic wipe

Available through the single-click-logo / triple-click confirmation, `Ctrl+Shift+X`, `ZQ` in NORMAL, or `:panic` / `:wipe`. It cancels timers, workers, subscriptions, media, the remembered identity and the active signer, clears keys/drafts/decrypted messages from memory, clears `localStorage` (including `heaven:identity:v1` and `heaven:geochat:v1`), `sessionStorage`, cookies and (where available) IndexedDB/cache storage, shows `! session wiped`, and reloads into a fresh random identity with defaults. There is no Lock feature. The confirmation overlay uses the same full-screen header/body layout and header dimensions as Settings/Help.

---

## Protocol support

| NIP / item | Use |
| --- | --- |
| 01 | Event validation, filters, REQ/EVENT/EOSE/OK/CLOSED/AUTH; kinds 20000 (geohash chat) and 20001 (geohash presence) |
| 05 | Kind-5 deletion for own loaded notes, chat/note/DM reactions (best effort) |
| 07 | Kind-7 reactions on notes, geohash chat (with `g` tag) and in DMs |
| 09 | Deletion requests |
| 10 | Marked `root`/`reply` tags + `p` tags (DM replies, notes) |
| 13 | Worker PoW mining for DM wraps; validated-difficulty incoming filters for messages and wraps |
| 17 | Kind-14 rumors → kind-13 seals → kind-1059 wraps, self-copy; quoted replies + `client` tag |
| 19 | `npub` / `nsec` / `nprofile` encode/decode |
| 25 | Reactions in notes, chat and DMs |
| 27 | `nostr:npub…` mentions outside geohash chat |
| 42 | Kind-22242 AUTH signing on relay challenges |
| 44 | v2 only (ChaCha20 + HMAC-SHA256 + HKDF) |
| 46 | Lazy chunk: bunker + nostrconnect, least-privilege permissions, `logout` on close |
| 59 | Randomized seal/wrap timestamps, one-time wrap keys |
| 65 | Recipient fallback relay discovery, own inbox discovery |
| 92 | `imeta` parsing for click-to-load media in Notes/DMs |
| 10050 | Own and recipient DM relay lists; local identities auto-publish a curated inbox list when missing (existing lists preserved) |
| 24242 | BUD-02 Blossom upload authorization signed with a fresh ephemeral key for chat image uploads and profile picture uploads |
| Geohash chat | kind 20000/20001, geo relay ranking, account-key signing across channels, `g`/`n`/`client` tags (no outbound `t=teleport`), always-on global all-geohash logging + periodic scan, 3-day local scrollback, framed replies/actions, users last-active overlay, encrypted image files |

---

## Security and privacy

- Secret keys exist as `Uint8Array`s in tab memory. The remembered local key (`heaven:identity:v1`) is stored in `localStorage` as an `nsec` so reloads keep the same identity; anyone with browser storage access controls it, and panic wipe deletes it. The nsec is rendered in Settings only while revealed. If storage is unavailable, identities fall back to memory-only per session. On first boot, if the CSPRNG fails, a terminal gate appears and nothing is created.
- Signer responses (NIP-07/46) must be signed by the expected pubkey and match the exact template.
- `localStorage` holds non-secret preferences (`heaven:settings:v1`, `heaven:wordfilter:v1`, `heaven:blocked:v1`), the remembered local identity (`heaven:identity:v1`) and the 3-day public geohash chat log (`heaven:geochat:v1`, public kind-20000 messages only). Decrypted DMs and drafts are memory-only and disappear on reload/wipe.
- Strict CSP in `index.html` and `public/_headers`: `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob: https:; media-src 'self' blob: https:; font-src 'self'; connect-src 'self' https: wss:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; worker-src 'self'; manifest-src 'self'`, plus `frame-ancestors 'none'`, `no-referrer`, `nosniff`, COOP/CORP `same-origin`, permissions policy and HTML `no-store`.
- No HTML injection surface: all DOM is built with `document.createElement`/`textContent` (`src/ui/dom.ts`), enforced by ESLint `no-unsanitized`; URL schemes are allowlisted.
- Media/profile image fetches happen only after an explicit click, with size caps, MIME allowlists, `no-referrer`, preserved aspect ratio, and cleanup on eviction/navigation/wipe. Outbound image files are additionally re-encoded locally to strip metadata, encrypted with AES-256-GCM before upload, and sent as `[bitchat-media:v1:...]` descriptors; Blossom upload authorization uses a fresh ephemeral key so uploads are not linked to your identity. `connect-src https:` covers these explicit user-initiated Blossom uploads and click-to-load downloads only; profile picture uploads are public by nature.
- Inbound ingestion deduplicates raw relay copies by event id before signature verification, verifies profiles by newest candidate only, yields during large Notes batches and renders long feeds in chunks so bursts never freeze the terminal. Global geohash ingestion uses bounded, time-sliced verification batches (8 ms slices, 2000-event queue), batched DOM/storage updates, cached `Intl` formatters, plain-text/media fast paths, a 300-row Home DOM cap, a 4000-message/60-channel/1.2M-character history budget, pre-parse duplicate skipping in channels, and relay status updates that are coalesced and skip unchanged DOM work.

---

## Bundle and tests

Budgets are enforced by `npm run check:bundle` (gzip level 9). Final measurement:

| Asset | Raw | Gzip | Budget |
| --- | ---: | ---: | ---: |
| Initial JS (`index-C9aoSgkw.js`) | 336.85 KB | **99.15 KB** | ≤ 100 KB ✅ |
| Initial CSS (`style-DcScLLNT.css`) | 52.15 KB | **10.53 KB** | ≤ 14 KB ✅ |
| Initial HTML+CSS+JS | 1.60 KB HTML (0.70 KB gzip) | **110.36 KB** | ≤ 125 KB ✅ |
| Lazy `geoRelays` (bundled directory) | 9.53 KB | 4.24 KB | — |
| Lazy `helpContent` | 2.71 KB | 1.02 KB | — |
| Lazy `embedded` (packet codec/media decoder) | 5.21 KB | 2.26 KB | — |
| Lazy `mediaUpload` (image resize + metadata strip + encrypted Blossom upload) | 7.27 KB | 3.27 KB | — |
| Lazy `legacyV2` (Bitchat v2 encryption/decryption) | 47.51 KB | 18.01 KB | — |
| Lazy `nip46` (remote signer) | 31.90 KB | 10.13 KB | — |
| Lazy PoW worker | 7.36 KB | 3.22 KB | — |
| All JS chunks | | **141.31 KB** | ≤ 175 KB ✅ |
| All JS + CSS | | **151.83 KB** | ≤ 200 KB ✅ |
| Web fonts | | **0 KB** | 0 KB ✅ |

```bash
npm run lint
npm run typecheck
npm test
npm run test:e2e
npm run check:bundle
```

- **Unit (Vitest):** 4 files, **68 tests** — `core.test.ts` (18: keys, `angelNNNN`, settings including restored PoW minimums and theme migration incl. Coldwave/Hardwired, storage, filtering, validation, old-message stamp formatting, commands), `crypto.test.ts` (26: NIP-13/17/44/46/07, strict NIP-17 interoperability conformance, strict two-element outer `p` tags, legacy envelopes, Bitchat/glub legacy v2 + embedded `bitchat1:` outbound wrap with shared message ID, embedded packets/media codec including Bitchat-compatible `bitchat1:` encoding/decoding and extended media-marker TLV, embedded standard NIP-17 wraps), `media.test.ts` (14: MIME allowlists, `imeta`, encrypted-media cards, JPEG EXIF/XMP/ICC/IPTC/COM metadata stripping, Blossom kind-24242 auth/fallback/hash checks, AES-GCM image upload marker round-trip, public pfp upload, mentions/geohashes, kind-0 parsing, reactions), and `geochat.test.ts` (10: HMAC derivation cross-checked against Node HMAC, constant-label chat identity consistency, nickname normalisation and `#last4` display names, kind-20000 `g`/`n`/`client` templates without teleport, kind-20000/20001 validation/tamper/blocking/PoW, 3-day stored-history pruning/cap/validation + imeta retention, compact `[react:<id8>:<emoji>]` control parsing, last-active formatting, geo relay directory and closest-relay ranking).
- **E2E (Playwright):** 205 collected across `desktop` (1440×900), `mobile` (390×844), `mobile-small` (320×700), `tablet` (768×1024) and `landscape` (844×390): **58 pass, 147 device-gated skips, 0 fail**. All automated tests use the deterministic in-page fake relay (now with per-relay event seeding, per-relay publish tracking and silent-OK relays) and mocked Blossom routes; no live network in the automated suite. Manual live-network DM checks are documented in `docs/VERIFICATION.md`.
  - `smoke.spec.ts` (10 collected / 10 pass, all projects): random remembered identity, decluttered Account tab with folded keys/signers, consolidated username publishing both kind-0 fields + client tag, secret key reveal/hide, key validation/switch, NIP-46 flow, NIP-07 absence; Notes browser origin/ordering/names/trailing timestamps/media hidden, origin→chat separation, chat rows, presence subtitle, single-symbol indicator, chat reactions/Reply/JSON menu, Home all-messages feed without join form/empty state, composer-click-does-not-insert and read-only behavior.
  - `flows.spec.ts` (20 / 4 pass, 16 desktop-only skips): geohash chat kind-20000 send with `g`/`n`/`client` tags (no teleport), pubkey equals account key, no `(you)`, no kind-1 publish; mention autocomplete; live receive; reworded Hug/Slap + `:me` with both asterisks; block; Notes profile viewer/avatar retry, own profile + Settings username merge, block/unblock, folded word filter reveal, folded PoW validation/persistence, incoming public PoW=8 hides unpowed chat on a fresh geohash, `#geohash is quiet` disappears when mined message arrives, restore defaults; NIP-17 DMs; Home all-messages feed at boot + Notes scroll restore/separation.
  - `security.spec.ts` (20 / 4 pass, 16 desktop-only skips): logo triple-click confirm cancel/confirm, `Ctrl+Shift+X`, `ZQ` wipes storage and remembered key, boots a new stored random identity; default angel kind-0 with client tag; NIP-07 connect and kind-20000 send signed by the connected identity (`g`/`n`/`client`, no teleport); media hidden until click, NIP-42 AUTH, incoming DM PoW minimum; reconnect resubscribes active chat and recovers missed message with 55/55 relays.
  - `mobile.spec.ts` (5 / 2 pass, 3 non-phone skips): touch boot → account key switch → footer Join (no Home form) → composer tap does not enter INSERT, mode-button toggle with `>` indicator, consistent topbar/overlay/footer heights, chat sheet with reactions + reworded Hug → DMs full-screen thread/send/live reply/back → full-screen Settings tabs/folded PoW.
  - `review.spec.ts` (15 / 11 pass, 4 skips): Account reveal/hide, lazy Help focus trap, offline banner/retry, 7 schemes with 24 distinct computed shades + persistence, effects toggle, DM thread with emote/reply/reaction, phone audit asserting accessible names and ≥44 px primary controls on Home feed, chat + sheet, Notes + sheet, and Settings tabs at 390 and 320 px.
  - `vim.spec.ts` (5 / 1 pass, 4 desktop-only skips): `gg`/`j`/`k`/`G`/`Ctrl+d/u/f/b`, read-only Notes input, `/` literal, single-symbol indicator vs mode button, clicking input in NORMAL does not insert, COMMAND click keeps COMMAND, Esc leaves channel (INSERT→NORMAL→Home), `:join`, `/literal slash text`, `:me` both asterisks, history, `:q`, overlays, `:dms`, `:notes`/`:refresh`/`:clear`/`:q`, `:home`.
  - `fixes.spec.ts` (130 / 26 pass, 104 desktop-only skips): Home logs every geohash message without joining (replay + live from new geohash + focus-triggered recent scan; global collector connected to 234 unique built-in + top-five-eligible geo relays), persisted across reload, 3-day prune, remembered random key/handle across reload, single-click logo Home; Home renders all 74 bulk live messages across multiple geohashes plus a new live room message immediately with no loss; per-geohash Notes via header vs footer all geohashes, footer order, Esc leaves channel; composer click no INSERT, indicator size/symbol, own `...` alignment, top-right profile viewer npub/hex matches the chat message author key, no `(you)`, JSON event viewer; weird-symbol/space mention autocomplete + highlight, chat Reply wire format + quoted row, NIP-25 chat reactions kind 7/5 with g/client + incoming + toggle, generic `* action *` both asterisks, `:me`/`:hug`; DM reply quote/e-tag/client + JSON rumor; DM delivery succeeds via built-in relays when the recipient's listed kind-10050 inbox relay is dead; users overlay in Settings list style + presence active now, consistent chat identity across u4pruy/dr5reg, full-width deep-scroll new-message bar; own profile picture file upload (no URL field) with resize/JPEG/kind-24242 auth/publish/load, settings folds collapsed, Help ASCII logo/futuristic tagline/GitHub placeholder/folded commands only/no troubleshooting/no "How it works"/no old tagline/no attribution, right-click menu, confirm header parity; Coldwave/Hardwired names + legacy migration, golden-amber palette hue, wide image aspect ratio preserved; `:send <geohash> <message>` from Home without joining + error stays COMMAND; header/footer sizes consistent across Home/Notes/channel/DMs/overlays; clickable #geohash refs with boundary checks, explicit old-message dates, multi-geohash storage dedupe, collector-only live delivery into an open channel, dark panel new-message bar; click-to-load chat/Home image previews including persisted imeta-only URLs; compact `[react:<id8>:<emoji>]` controls with toggle-off, pending-target application and Home hiding; encrypted image file sends in channel and DM via Blossom (ephemeral kind-24242 auth, opaque ciphertext upload, marker text hidden, click-to-load decrypt/render, stored Home preview); Bitchat/glub-compatible outbound sends both standard plaintext NIP-17 and a legacy v2 + embedded `bitchat1:` wrap whose TLV message id matches the standard rumor id (glub cannot read NIP-44; current Bitchat dedupes both copies); EXIF/XMP/ICC/IPTC/comment metadata stripping for profile and encrypted chat images (crafted EXIF JPEG input, decrypted plaintext inspected); DM peer wrap targeted to a recipient's custom kind-10050 relay with strict two-element p tags and independently unwrapped with `nostr-tools/nip17`; discovery of a kind-10050 list stored only on a NIP-65 write relay; discovery from a connected geo relay; NIP-65 read-relay fallback when no kind-10050 exists; local identity auto-publishes a curated kind-10050 list only when missing; DM status clears on first relay OK and never reverts while silent relays time out; repeated identical DMs within the same second receive distinct rumor ids; historical DMs replayed on reload appear as read history with no toasts or unread badges while fresh live DMs still notify.

---

## Project structure

```
heavenchat/
├─ index.html               app shell + favicon links (CSP injected at build)
├─ public/                  favicon.svg / .ico / -32.png / apple-touch-icon.png, _headers
├─ scripts/check-bundle.mjs gzip budget gate & report
├─ src/
│  ├─ main.ts               entry, global error boundary
│  ├─ app.ts                terminal controller: shell, Home log feed, geohash chat, Notes, DMs, overlays, settings, identity, history, global collector
│  ├─ style.css             monochrome 24-shade terminal CSS (7 schemes, ASCII controls, fixed header/footer sizing, mobile)
│  ├─ commands.ts           single source of truth for COMMANDS (:send included), aliases, parsing
│  ├─ helpContent.ts        lazy help chunk: ASCII logo, futuristic tagline, GitHub placeholder, key/menu lists (commands only)
│  ├─ config.ts             55 built-in relays, curated DM_INBOX_RELAYS, THEMES (7), legacy ids, defaults, caps, KINDS (20000/20001), STORAGE_KEYS
│  ├─ signer.ts             LocalSigner (+ deriveGeohashSigner), generateKeyBundle, Nip07Signer
│  ├─ types.ts              shared types (ThemeId, SettingsTab, ChannelChat, ChatMessage, OverlayState, ...)
│  ├─ utils.ts              validation, settings parsing/migration, formatting, angelNNNN
│  ├─ ui/dom.ts, icons.ts   safe DOM builder, SVG icon set (hidden by the ASCII skin)
│  └─ nostr/
│     ├─ geoRelays.ts       bundled 210 top-five-eligible geo snapshot (from 343 upstream rows), geohash centre, closest-relay ranking
│     ├─ geoRelaysLazy.ts   lazy loader/cache for the geo relay directory during sessions
│     ├─ geohashChat.ts     HMAC derivation helper, kind-20000 templates (g/n/client), validation, display names, history helpers
│     ├─ relayPool.ts       WebSocket pool, AUTH, subscriptions, publish, reconnect, retryNow
│     ├─ validate.ts        event/rumor/reaction/profile/geohash validation
│     ├─ dm.ts              NIP-17 rumor/seal/wrap build & unwrap, participant rules
│     ├─ nip46.ts           lazy NIP-46 remote signer
│     ├─ powCore.ts / pow.worker.ts  NIP-13 difficulty, mining, validation
│     ├─ media.ts           imeta + URL/media allowlists, standalone-marker detection
│     ├─ mediaMarker.ts     encrypted media marker parsing/encoding
│     ├─ mediaUpload.ts     lazy image resize/JPEG encode, explicit JPEG metadata strip, Blossom upload/auth, AES-GCM marker creation
│     ├─ embedded.ts        lazy Bitchat embedded packet codec + encrypted media decoder
│     └─ legacyV2.ts        lazy Bitchat/glub legacy v2 envelope encryption/decryption
├─ tests/
│  ├─ unit/                 Vitest: core, crypto, media, geochat (68 tests)
│  └─ e2e/                  Playwright: fake-relay (per-relay seeding/publish tracking/silent OKs), seed, helpers, 7 specs (205 collected)
├─ docs/
│  ├─ PROTOCOL_COMPATIBILITY.md  implemented wire format, overrides, missing features
│  ├─ VERIFICATION.md       verification notes, bugs fixed, checklist
│  └─ screenshots/          55 final screenshots across desktop/tablet/mobile/landscape
├─ start.sh                 executable local launcher
└─ vite / vitest / playwright / eslint configs, package.json + package-lock.json
```
