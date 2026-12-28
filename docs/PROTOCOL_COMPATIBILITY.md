# Geohash protocol compatibility

This document describes heaven's geohash chat wire format, the deliberate choices that differ from the wider geohash relay ecosystem, and the features not implemented yet.

## Implemented wire format

### Geohash chat (kind 20000)

| Wire behaviour | Heaven implementation |
| --- | --- |
| Ephemeral geohash messages are NIP-01 **kind 20000** events | `sendChatPayload()`, `sendGeohashMessageTo()` and the `:send <geohash> <message>` command sign kind 20000; content is plain text (max 16,000 characters) |
| Tags `["g", geohash]`, optional `["n", nickname]`, optional `["t", "teleport"]` | Outgoing templates emit `["g", geohash]`, optional `["n", nickname]`, and `["client", "heaven"]` — **no outbound teleport tag**. Incoming `t=teleport` tags are still parsed by `parseGeohashChatEvent()` |
| Presence heartbeats are **kind 20001**, empty content, `g` tag only, no nickname tag | Received and counted toward the per-channel roster / users overlay; crafted non-empty 20001 events are rejected. No outbound presence heartbeat is sent |
| Channel subscription: `kinds: [20000, 20001]`, `#g: [geohash]`, `since: now - 3600`, `limit: 200` | Identical channel filter (`DEFAULTS.geoLookbackSecs = 3600`, `geoLimit = 200`). Adds `kinds: [7, 5]`, `#g: [geohash]`, `since: now - 3 days`, `limit: 500` for chat reactions/deletions plus `{ kinds: [7], '#e': [loaded message ids] }` target subscriptions so NIP-25 reactions from clients that omit `g`/`k` tags still arrive |
| Global geohash collection | A background subscription uses 55 built-in relays plus all 210 bundled top-five-eligible geo relays (234 unique URLs; the upstream 343-row snapshot keeps the five lexicographically first hosts per co-located group because host tie-breaking makes the others unreachable in any top-five set) with `{ kinds: [20000], since: now - 3 days, limit: 100 }` without a geohash filter; every validated message from any geohash is logged under every `g` tag it carries (Home dedupes by id) through a bounded time-sliced queue, persisted in batched, budgeted local storage and live-injected into the open channel when it matches. It runs in every view, re-scans recent messages every 15 s (single-flight, skipped while hidden) and on focus/visibility/online/Home/`:refresh`, so Home shows messages from rooms the user has not joined. Home renders the latest 300 rows synchronously and appends live arrivals incrementally in order with no chunk resets; the retained store is capped at 4000 messages / 60 channels / ~1.2M chars |
| Five relays closest to the geohash centre from a geo relay snapshot | Bundled snapshot in `src/nostr/geoRelays.ts` (210 top-five-eligible relays from the 343-row upstream directory), loaded in a lazy chunk via `geoRelaysLazy.ts`; `closestGeoRelays()` uses 3D unit-sphere dot-product ranking and host tie-break (unit-tested against known geohashes) and its top five match the full 343-row directory. Channels subscribe/publish on the **15 closest geo relays plus all 55 built-in relays** (closest five always included) to tolerate dead relays and directory drift; shared 3-day history plus live collector injection provides fallback when a closest relay is unreachable |
| Compact reaction controls `[react:<id8>:<emoji>]` | Standalone kind-20000 controls from other geohash clients are parsed strictly and hidden from timelines/Home; each toggles a reaction chip for its sender on the message whose id starts with the 1–16 char prefix (same sender+target+emoji toggles off). Controls arriving before the target are applied when it arrives. Heaven's own reactions remain NIP-25 kind-7/5; both are rendered as chips |
| Inline media previews | Geohash chat and Home rows render click-to-load media cards (never auto-load) for image/audio/video/file URLs and encrypted media markers; `imeta` tags (`m`, `alt`, `dim`, `fallback`; up to 4 per message) are persisted with local chat history so extensionless URLs still classify after reload |
| Outbound image files (`[ img ]`, right before `[ send ]`) | In geohash channels and DMs, the `[ img ]` control sits at the right end of the composer immediately before `[ send ]` and accepts a local raster image (JPEG/PNG/WebP/GIF/BMP). The image is resized to ≤1024 px, decoded with EXIF orientation applied, re-encoded through an offscreen canvas to a JPEG ≤512 KB, and passed through `stripJpegMetadata` which removes every APP1–APP15 segment (EXIF, XMP, ICC, IPTC/Photoshop, Adobe APP14) and COM comment. The metadata-free JPEG is uploaded publicly with `image/jpeg` via BUD-02 Blossom `PUT /upload` (kind-24242 auth signed by a fresh ephemeral key) and sent in standard form: the image URL in message content plus a NIP-92 `imeta` tag (`url`, `m`, `alt`, `dim`, `size`, `x`). Other Nostr clients render the image or link instead of raw marker text; five Blossom servers are tried in order and failed uploads send nothing. Inbound `[bitchat-media:v1:...]` descriptors from Bitchat/glub clients remain supported and decrypt lazily on click |
| Chat identity | Chat events are signed by the **active account signer** (remembered/imported local key or NIP-07/NIP-46 signer) for every geohash channel, so the chat pubkey is identical to the profile viewer `npub`/`hex`, the Settings identity key and the header `#last4`. No separate/derived chat identity is used. The HMAC helper `deriveGeohashIdentity(seed, label)` remains in `src/nostr/geohashChat.ts` for fixture tests, and incoming events signed by other derived keys still parse and display normally. NIP-46 permissions include `sign_event:20000` |
| Sender name = `<n tag nickname>#<last 4 hex of signing pubkey>` or `anon#<last4>` | `chatName()` / `geohashDisplayName()`; chat strictly uses the event `n` tag or roster nickname and falls back to `anon#last4` — never an npub |
| Nicknames NFC-normalised, trimmed, control/bidi stripped, capped at 255 UTF-8 bytes | `normalizeNickname()`; history replay never lets an older message overwrite a newer roster nickname |
| Roster cutoff 5 minutes, max participants bounded | `geoParticipantCutoffSecs = 300`, `geoParticipantsMax = 1337`; the channel header `[users]` button opens a sorted roster styled like the Settings list with `active now` / `active Nm/h/d ago` last-active times (built from stored history, live messages and presence) |
| History replay does not make old authors look active now; live events count at arrival | History events (`before EOSE`) use their own timestamp for presence; live events use arrival time |
| Event dedupe, blocked-pubkey filtering, future-timestamp clamping | App-level `seenRaw` sets, blocked set, `displayTime()` clamp |
| `@mention` autocomplete for channel participants | Plain `@name#suffix` insertion (no NIP-27 URI rewrite in chat). Autocomplete accepts spaces and regex-special symbols in nicknames; incoming mentions with spaces/symbols highlight as one mention and link to the profile when resolvable |
| Framed actions: `* 🫂 <actor> hugs <target> *`, `* 🐟 <actor> slaps <target> around a bit with a large trout *`, Android variants | **Deliberate reword:** `:hug` / `:slap` and menu Hug/Slap send `* 🫂 <actor> syncs neural nets with <target> *` and `* ⚡ <actor> overloads <target> with a neural spike *` (target `<name>#last4` in chat, `you` in DMs). Any framed `* action *` content (and legacy `/me ...`) renders as an italic action row with both asterisks visible; `:me <action>` sends `* <actor> <action> *` |
| Quoted replies | Channel replies use the `> @sender: snippet\nbody` wire content (sender `<name>#last4`). DM replies add the NIP-17 `e` reply tag. Rows render a clickable `-> @sender: excerpt` block and the body |
| Reactions in geohash chat | Standard mined NIP-25 kind-7 reactions: `["e", targetId, <geo relay hint>, targetPubkey]`, `["p", targetPubkey, <geo relay hint>]`, `["k", "20000"]`, `["g", geohash]`, `["client", "heaven"]` plus the configured NIP-13 nonce tag, signed by the chat key on the 15 closest geo relays + built-ins. Kind-5 deletion carries `["e", reactionId]`, `["k", "7"]`, `["g", geohash]`, `["client", "heaven"]` and PoW. Incoming NIP-25 reactions are matched by target event id (with or without `g`/`k` tags), validated/counted globally, and shown as chips on both channel and Home rows; Home fetches reaction events by `#e` for recent stored messages |
| Local scrollback | Public kind-20000 messages are logged locally in `localStorage` `heaven:geochat:v1` for **3 days** (max 500/channel, 60 channels, pruned on load/save/`pagehide`). Home lists every stored message across channels; leave/rejoin restores history; `:clear` clears a channel's saved history; panic wipe deletes storage. DMs/keys/drafts are never persisted in this log |
| — | Outgoing chat events carry `["client", "heaven"]`; `#geohash is quiet` disappears on first message; a full-width dark-panel new-message bar appears only when scrolled deep (>120 px) and a new message arrives; `Esc` leaves the channel; single-click logo returns Home; own messages omit `(you)`; `:send <geohash> <message>` posts from Home without joining. Referenced `#geohash` tokens render as clickable highlighted links. Timestamps show `HH:MM` today and explicit `YYYY-MM-DD HH:MM` for older messages, with explicit local date separators |

### Username and profile

- **One consolidated username** in Settings > account (`#set-username`) and the own-profile editor (`#own-username`). It is used for geohash chat `n` tags and published together as kind-0 `name` and `display_name` (both identical), preserving other kind-0 fields and tags (about, picture, `imeta`, etc.) and including `["client", "heaven"]`.
- **Own profile picture file upload:** the own-profile editor has a `#own-picture` file picker (no URL field). A selected raster file is resized to ≤512 px / 256 KB, re-encoded as a metadata-free JPEG (canvas re-encode + `stripJpegMetadata` APP1–APP15/COM removal, EXIF orientation baked into pixels), uploaded publicly as `image/jpeg` through BUD-02 Blossom (`PUT /upload`, ephemeral kind-24242 auth, 5-server fallback list), and the returned https URL is merged into kind-0 `picture`; existing pictures are preserved when no file is selected, and avatars still load only after a click.
- The generated/imported local key and name are remembered in `localStorage` `heaven:identity:v1` across reloads; NIP-07/NIP-46 sessions use an in-memory key and clear the remembered local identity for that session. Panic wipe deletes the stash.
- Local generated/imported keys publish their default `angelNNNN` kind-0 on boot (`{ name, display_name }` with `["client","heaven"]`).
- Display names everywhere (chat, notes, DMs, menus, mentions, profile viewer, header) use `name#last4` derived from the relevant pubkey; missing names show `anon#last4`, never an npub.
- The header account suffix uses the account pubkey; geohash chat messages use the consistent chat identity's pubkey suffix.

### Private messages (NIP-17 + Bitchat-compatible)

- Outbound: standard NIP-17 kind-14 plaintext rumor → kind-13 seal → kind-1059 gift wrap (NIP-44 v2, 12-bit PoW wraps by default, self-copy, kind-10050 recipient relays → NIP-65 fallback). Every peer receives standard plaintext rumor content, so standard clients (Agnostr, current Bitchat, etc.) never display raw packet strings. For local/generated keys and kind-14 text ≤255 UTF-8 bytes, heaven also builds a Bitchat/glub legacy `v2:` XChaCha20-Poly1305 wrap (outer and seal) whose empty-tag kind-14 rumor contains an embedded `bitchat1:` packet carrying the same TLV message ID as the standard rumor ID; both wraps go to the same relay set and dual-capable clients dedupe them, while glub.chat and older Bitchat geohash-DM builds can decrypt the legacy copy. Remote signers and longer text/reactions send the standard wrap only. Outer standard wrap tags stay strictly `[["p", recipient]]` (plus the mined NIP-13 nonce tag when PoW > 0): no relay-hint third element is added because several deployed clients reject non-canonical p-tag lengths; legacy wrap tags are strictly `[["p", recipient]]` with no nonce tag. Recipient inbox discovery queries the recipient's **kind-10050 DM relay list** and **NIP-65 kind-10002 relay list** in stages: currently connected built-in relays (900 ms), then the recipient's NIP-65 write+read relays (1000 ms), then every other connecting/connected relay including the geo relays already open for Home (1500 ms), then a full built-in/inbox retry plus NIP-65 relays (2000/1500 ms). Candidates are shape/signature-validated, the newest valid event wins, successful lookups cache for 5 minutes and misses for 15 seconds (manual retries force a refresh). Kind-10050 `relay`/`r` tags and NIP-65 read+write relays are honoured. The gift wrap is published to the **union of the recipient's listed kind-10050 relays, NIP-65 read/write relays and all 55 built-in relays** (including `wss://offchain.pub` and other live built-ins), so a stale or unreachable custom relay list cannot break delivery and recipients whose list lives only on a custom, NIP-65 write, or geo relay are still reached. Each target relay and format is published independently: delivery status clears as soon as the first relay acknowledges either wrap and background retries never return the row to pending; if every relay/format fails, status shows `failed: …` with Retry (which rebuilds the wraps). Repeated identical messages sent within the same second bump `created_at` until the rumor id is unique so recipients do not silently deduplicate them. Seal and wrap timestamps use a 60-second maximum backdate (`dmTimestampSkewSecs = 60`) so even short-lookback recipient subscriptions catch up; unit tests unwrap heaven wraps with `nostr-tools`' standard NIP-17 `unwrapEvent` and run a strict NIP-17 interoperability check (outer `p` tags two-element and addressing only the recipient, seal tags empty + valid signature, seal signer equals rumor author, canonical rumor id, recipient `p` tag, plausible timestamp, ≤16 KiB plaintext). Rumor tags include `["client", "heaven"]`; replies add quoted content + `e` tag; reactions/actions work; the JSON viewer shows the decrypted rumor.
- Own DM inbox list: the local inbox subscribes to all 55 built-in relays immediately plus relays from the user's own kind-10050. For local/generated identities with no kind-10050 event, heaven publishes a curated list of six built-in DM relays (`DM_INBOX_RELAYS`: `relay.primal.net`, `relay.ditto.pub`, `nos.lol`, `nostr.data.haus`, `nostr.bitcoiner.social`, `relay.nostr.net`); existing lists are never overwritten and remote signers are not asked to sign automatically.
- Bitchat/glub compatibility: current Bitchat accepts standard NIP-17 plaintext, while glub.chat and older Bitchat geohash-DM clients only decrypt legacy `v2:` envelopes with embedded `bitchat1:` content. Heaven sends both formats outbound for local keys / ≤255-byte text (see above), and inbound decodes embedded `bitchat1:` private-message packets (in standard NIP-17 or legacy `v2:` envelopes) into plaintext and encrypted-media markers, and decrypts legacy `v2:` envelopes for local keys with strict tag rules. ACK/receipt/group/unsupported packets are ignored safely.
- Inbound: standard NIP-17 plaintext rumors (optional rumor `id` field accepted and canonicalized when omitted), embedded 1:1 packet payloads (standard or legacy envelopes), legacy `v2:` XChaCha20-Poly1305 envelopes (lazy chunk, strict tag rules), and encrypted remote media markers decrypted locally with AES-256-GCM after hash/size/MIME checks (click-to-load, lazy decoder chunk). Embedded delivery/read ACK packets are ignored safely.
- Incoming DM minimum PoW threshold is in Settings > filters > proof of work and applied before decryption (0 by default).

### Blossom media uploads (BUD-02)

- Chat/DM images: selected images are processed locally (≤1024 px, JPEG ≤512 KB, all EXIF/XMP/IPTC/ICC/APP14/comment metadata removed by canvas re-encode plus `stripJpegMetadata` APP1–APP15/COM filtering, EXIF orientation applied before discard), hashed (SHA-256), and uploaded publicly as `image/jpeg` via `PUT /upload` with `Authorization: Nostr <base64 kind-24242 event>` (`t=upload`, `x=<sha256>`, `expiration=now+300`, content `Upload blob`, signed by a fresh ephemeral key). Servers for chat/DM images: `https://nostr.download`, `https://blossom.primal.net`, `https://blossom.ditto.pub`, `https://blossom.data.haus`, `https://blossom.yakihonne.com`, falling back on HTTP/network/response/hash errors. The message carries the returned URL plus NIP-92 `imeta` metadata. Returned URL must be https ≤1000 chars and any returned `sha256` must match the uploaded hash. Inbound Bitchat encrypted markers are still lazily decrypted after click.
- Profile pictures: selected images are processed locally (≤512 px, JPEG ≤256 KB, metadata-free via the same canvas + `stripJpegMetadata` pipeline) and uploaded unencrypted as `image/jpeg` with the same ephemeral kind-24242 auth to a public Blossom server list (`blossom.primal.net`, `nostr.download`, `blossom.ditto.pub`, `blossom.yakihonne.com`, `blossom.data.haus`).

### Notes browser (separate from chat)

- Notes is a separate read-only browser for persistent geohash **kind-1** notes. Footer `* notes` / `:notes` loads notes from **all geohashes** (built-in relays, `{ kinds: [1], limit: 250 }`, geohash-tagged only). The header `[notes]` inside a channel / `:notes <geohash>` loads a scoped per-geohash feed using `{ kinds: [1], '#g': [geohash], limit: 200 }` on the five closest geo relays plus built-in relays. Geohash channels subscribe only to kinds 20000/20001; Notes queries only kind 1.
- Note rows display origin `#geohash` badges first, the kind-1 `n` tag nickname (or profile name, else `anon#last4`) with the pubkey tail suffix, and timestamps after the content.
- Clicking a geohash badge or joining from Home opens the geohash chat for that cell.
- Media loads only on click with preserved aspect ratio; NIP-25 reactions on loaded notes can be toggled; JSON viewer available.

## Deliberate choices and extensions

1. **One real key everywhere:** chat messages, the top-right profile viewer, Settings and the header all use the active account key across every geohash channel.
2. **No outbound `["t", "teleport"]` tag**; outgoing tags are `g`, optional `n`, `client=heaven`.
3. **Reworded hug/slap action text** (cyberpunk neural-net/neural-spike lines) and **any `* action *` rendered as action** with both asterisks visible.
4. **NIP-25 reactions, quoted replies and JSON viewer in geohash chat** as extensions beyond the base ephemeral chat protocol.
5. **Global all-geohash logging + bounded 3-day local persistence + Home rendering the latest 300 logged rows**, without requiring a join.
6. **Remembered generated key** (`heaven:identity:v1`) so reload keeps the same identity.
7. **Always-on global scan** with periodic re-scan + focus/visibility/online/Home refresh so recent messages from every geohash are logged even without joining.
8. **Single-click logo → Home** while triple-click opens panic-wipe confirmation.
9. **Clicking the composer line never enters INSERT**; a single-symbol `>`/`:` indicator replaces the mode-word prompt.
10. **Fixed header/footer sizing** across Home, Notes, channels, DMs and overlay pages.
11. **`:send <geohash> <message>`** posts to any geohash from Home without joining.

## Features not implemented yet

### Transport and routing

- Bluetooth LE mesh transport, peer discovery, multi-hop relaying, Noise sessions, BLE fragmentation/compression.
- Mesh bridge / rendezvous `r`-tag events and gateway uplink/downlink, rebroadcast, gateway notices.
- Store-and-forward encrypted courier drops (kind 1401, rotating recipient tags, one-time prekeys).
- Tor / onion transport routing, stealth mode, custom/onion relays, push gateway registration.
- Tri-band radio transports (UWB, Wi-Fi media bursts, LoRa bridges).

### Geohash location features

- GPS/location permission flow, regional channel discovery (region/province/city/neighborhood/block/building), geohash picker with place names, geohash bookmarks, nearby geohash sampling and notifications.
- Outbound geohash presence heartbeats (kind 20001); heaven only receives presence events.
- Teleported badges and automatic on-site vs. teleported classification; heaven parses the tag but does not display a badge.
- Geohash-scoped DMs (channel-scoped conversations with a separate geo inbox subscription).
- Live refresh of the geo relay directory from an upstream CSV (heaven bundles a validated snapshot).

### Persistent place notes / Place Feed

- Posting persistent kind-1 place notes/replies, Place Feed composer UI, NIP-09 deletions of notes, Place Feed media attachments. Heaven's Notes browser is read-only; reaction chips present in loaded data can still be toggled through the note menu.
- Center + 8 neighbouring-cell note subscriptions (heaven's all-geohash Notes query is the aggregate recent kind-1 sample; per-geohash Notes uses a single `#g` filter).
- Dead-drop expiration handling, urgent tags, verified-PoW feed badge (threshold 8), dual identity posture (place persona vs. public handle).

### Private groups and social features

- Private groups (ChaCha20-Poly1305, Ed25519 membership/epoch updates, group messaging, group media/voice notes).
- Offline crew mode: encrypted GPS pins, radar, check-ins, crew invite links and TTLs.
- Identity verification (fingerprints/safety numbers), favourites, petnames, contacts, geohash bookmarks.
- Device linking/recovery-kit backups and linked-device sync.

### Media and voice

- Audio capture/playback, live push-to-talk, lock-screen PTT, voice notes in DMs/groups.
- Video/GIF/animated image uploads, file attachments beyond images, captions on media messages, custom Blossom server selection, upload progress UI.
- Local media library/export and share-sheet import.

### Other app features

- Cashu ecash wallet (NUT-01/02/03/07/09/12).
- Background push notifications, local mention/nearby notifications, notification privacy controls.
- Built-in spam heuristics/rate limiting (repetition detection, link counters, token buckets) beyond heaven's word/block/PoW filters.
- In-composer IRC slash commands (`/slap`, `/msg`, `/who`, …); heaven keeps Vim `:` commands and treats `/` in the composer as literal text. Outgoing chat/DM hug/slap lines are framed actions, reworded as described above.
- Mesh reaction payloads, message editing, disappearing timers, encrypted local DM history store.
- Localization, native mobile/desktop integrations, multi-window, share extensions, OS keychain-backed persistence.

## Known limits

- **Chat identity equals the account key:** the same pubkey signs chat in every room, appears in the profile viewer, Settings and the header suffix; NIP-07/NIP-46 signers approve kind-20000 signatures through their normal flow.
- **Reworded emotes:** third-party parsers expecting the older hug/slap wording may not treat them as actions; heaven renders every framed `* ... *` line as an action with both asterisks.
- **Reactions/replies in chat** use standard NIP-25 kind-7/5 reactions (with `g`/`k` geohash extensions and PoW) and quoted text replies; legacy `[react:...]` controls are still understood.
- **No outbound teleport tag:** manual joins do not carry teleport classification; incoming teleport tags are still accepted.
- **Legacy notes:** kind-1 notes from earlier heaven versions without an `n` tag display as `anon#suffix` or from kind-0 profiles; they are not rewritten.
- **Incoming PoW filter:** raising “incoming messages min bits” above 0 hides unmined geohash chat events. Default is 0.
- **History retention:** the local geohash log keeps 3 days, bounded to 4000 messages / 60 channels / ~1.2M chars (plus sanitized media `imeta` metadata ≤4 tags/≤2 KB per message); Home renders the latest 300 rows while its header shows the total retained count. Reaction control events are applied live/replay and are not stored as messages.
- **Relay snapshot:** the 210 top-five-eligible geo relays (derived from the 343-row upstream directory) are bundled in a lazy chunk at build time; there is no live refresh yet.
- **Auth:** NIP-42 `AUTH` challenges are answered automatically with kind `22242` using the active signer; transient `auth-required` NOTICEs are suppressed and auth-required publish failures are retried after auth completes.
- **Legacy v2 outbound:** emitted as a Bitchat/glub compatibility copy alongside the standard NIP-17 wrap for local/generated keys and kind-14 text ≤255 UTF-8 bytes; remote signers and longer text/reactions send the standard wrap only.
- **Media upload limits:** chat/DM image files are re-encoded to JPEG ≤1024 px / ≤512 KB and encrypted before upload; profile pictures are resized to ≤512 px / ≤256 KB and uploaded publicly (unencrypted) to Blossom. Uploads require an explicit user action and rely on those third-party Blossom hosts for availability; the encrypted descriptor and key travel in the message so recipients must fetch from the descriptor URL to decrypt. Images are loaded only on click.
- **Bitchat/glub compatibility:** heaven sends both standard plaintext NIP-17 and a legacy `v2:` embedded `bitchat1:` wrap (shared message ID) outbound for local keys / ≤255-byte text, and accepts both inbound. Embedded Bitchat ACK/media beyond the descriptor marker format (live voice, private file packets) is not implemented, and reactions are standard-only.
