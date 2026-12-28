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

A terminal-style, single-hue Nostr client for geohash chat, notes, and encrypted DMs. Static TypeScript + Vite; no framework, backend, accounts, cookies, or telemetry. Runtime dependencies: `nostr-tools` and `@noble/*`.

Live site: **https://angeltrue.github.io/heavenchat/**

![heaven Home](docs/screenshots/desktop-home.png)

More screenshots in [`docs/screenshots/`](docs/screenshots/) (55 desktop, tablet, mobile, and landscape captures).

## Quick start

Requires Node 20.19+ or 22 LTS and npm.

```bash
npm install
./start.sh          # dev server: http://127.0.0.1:5173
npm run build       # production build in dist/
npm run preview     # preview: http://127.0.0.1:4173
```

Pass `--host 0.0.0.0` to `./start.sh` to expose the dev server on your network.

| Command | Purpose |
| --- | --- |
| `npm run dev` | Vite dev server |
| `npm run build` | Typecheck and production build into `dist/` |
| `npm run preview` | Serve the production build |
| `npm run lint` / `npm run typecheck` | ESLint / strict TypeScript |
| `npm test` | Vitest unit tests |
| `npm run test:e2e` | Playwright E2E against a fake relay |
| `npm run check:bundle` | Enforce gzip bundle budgets |

## Features

- **Home:** live all-geohash feed from 55 built-in relays plus 210 bundled top-five-eligible geo relays (234 unique URLs), with a bounded overflow backlog so bursts do not drop live messages, bounded 3-day local history, a 300-row DOM cap, and highlighted own messages.
- **Geohash chat:** kind-20000/20001 events subscribed on near vetted/upstream geo relays plus built-ins; chat and reactions publish only to the near vetted/upstream set accepted by NYM and glub, with an `ms` stamp and at least 16-bit worker-mined PoW; replies, NIP-25 and compact `[react:<id8>:<emoji>]` reactions, mentions, clickable `#geohash` links, users roster, click-to-load media, and `[show]`/`[hide]` expansion for long messages (>300 chars) across Home, chat, Notes and DMs.
- **Notes:** separate read-only kind-1 browser across all geohashes or a single channel.
- **DMs:** NIP-17 encrypted messages with kind-10050/NIP-65 relay discovery, Bitchat/glub dual-format compatibility, interoperable DM reactions (standard NIP-17 kind-7 plus compact Bitchat/glub controls), click-to-load media, and historical replay that stays read.
- **Identity and signers:** remembered random `angelNNNN` key, local key import/export, NIP-07 extension, and lazy NIP-46 remote signer.
- **Relay rate limits:** rate-limit NOTICEs coalesce into one friendly warning per relay, rate-limited relays cool down using any retry-after hint, and publishes (chat, reactions, DMs, profiles, notes) retry with backoff instead of hot-looping or surfacing raw relay errors.
- **Profiles:** kind-0 usernames load from built-ins, active/near relays and missing authors' NIP-65 relays, waiting until profiles resolve instead of cutting off slow relays after a fast empty response; they update Home/chat/Notes/DM rows in place, fill names when events omit an `n` tag, and blocking an unloaded profile force-refreshes its username into the blocked list. Own profile omits the redundant bottom npub/hex rows while keeping the top **Copy npub** action.
- **Media:** metadata-stripped JPEG uploads to standard public Blossom URLs with NIP-92 `imeta` tags (displayed by other clients), click-to-load inbound/Bitchat media, public profile picture upload, and a **hide** control to unload previews again.
- **Filters and appearance:** word filter, blocked users, NIP-13 proof-of-work (worker-mined outgoing geohash chat/reactions at ≥16 bits and DM wraps, incoming minimums), seven monochrome 24-shade schemes (default **Aperture** amber), and a scanlines/glow toggle.
- **Privacy:** a Privacy settings tab with **Hide timestamps** (hides message times, DM list times, day separators and timestamp screen-reader labels locally) and **Hide filtered messages** (omits word-filtered message rows entirely instead of showing placeholders); both persist locally while leaving protocol events unchanged.
- **Vim-style shell:** NORMAL/INSERT/COMMAND modes (the selected composer mode persists across Home/geohash switches and reloads), footer-only navigation, `:` commands, message menu, and panic wipe (`Ctrl+Shift+X`, `ZQ`, `:panic`). The active geohash reopens on reload; leaving to Home clears it.

## Keys and commands

**NORMAL:** `i`/`a`/`I`/`A` insert · `:` command · `h`/`j`/`k`/`l` left/down/up/right · `gg`/`G` top/bottom · `Ctrl+d`/`Ctrl+u` half page · `Ctrl+f`/`Ctrl+b` page · `ZQ` panic wipe · `Esc` leave/close. In INSERT, `Enter` sends and `Esc` returns to NORMAL. The `[ send ]` button sends the current draft from NORMAL or INSERT (it never switches modes; a dismissed mobile keyboard leaves your draft ready to send). `/` is literal text. On phones/tablets (or any touch screen) tap the `[ : ]` control next to `[ img ]` to open COMMAND with the keyboard.

| Command | Action |
| --- | --- |
| `:home`, `:join <geohash>`, `:leave`, `:q` | Navigate channels and views |
| `:send <geohash> <message>` | Send from Home without joining |
| `:dms`, `:msg <npub> [text]` | Open DMs or start a DM |
| `:notes [geohash]`, `:refresh`, `:clear` | Notes and refresh controls |
| `:profile [npub]`, `:nick <name>`, `:block <npub>`, `:unblock <npub>`, `:blocked` | Identity and blocking |
| `:me <action>`, `:hug [npub]`, `:slap [npub]` | Framed actions (`:me` sends `* <action> *` without adding your username) |
| `:settings`, `:help`, `:panic` (`:wipe`) | Settings, Help, panic wipe |

## Privacy and security

- Static client with fixed relay URLs in `src/config.ts`; no backend, accounts, cookies, analytics, or telemetry.
- Local keys are encrypted at rest: `localStorage` (`heaven:identity:v1`) holds only an AES-GCM envelope (`v:2`, random IV, ciphertext) whose non-extractable `CryptoKey` lives in IndexedDB `heaven-vault`/`keys`/`identity`, so the remembered identity survives reloads without storing secret material in plaintext. Legacy plaintext records are migrated and removed on boot; if secure storage is unavailable the key stays session-only and nothing plaintext is persisted. Panic wipe clears the vault key, storage, drafts, decrypted DMs, workers, subscriptions, and reloads a fresh identity. Decrypted DMs and drafts are memory-only.
- Strict production CSP is injected at build time and mirrored in `public/_headers` for hosts that support custom headers. All DOM is built with safe DOM APIs; media loads only on click.
- Public geohash history is stored locally under `heaven:geochat:v1` for 3 days, and `heaven:ui:v1` stores only the composer mode and active geohash (cleared by panic wipe). DMs are never persisted.

