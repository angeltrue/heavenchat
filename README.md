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

- **Home:** live all-geohash feed from 55 built-in relays plus 210 bundled geo relays (234 unique URLs), with bounded 3-day local history and a 300-row DOM cap.
- **Geohash chat:** kind-20000/20001 events on the 15 closest geo relays plus built-ins; replies, reactions, mentions, clickable `#geohash` links, users roster, and click-to-load media.
- **Notes:** separate read-only kind-1 browser across all geohashes or a single channel.
- **DMs:** NIP-17 encrypted messages with kind-10050/NIP-65 relay discovery, Bitchat/glub dual-format compatibility, click-to-load media, and historical replay that stays read.
- **Identity and signers:** remembered random `angelNNNN` key, local key import/export, NIP-07 extension, and lazy NIP-46 remote signer.
- **Media:** metadata-stripped JPEG uploads to Blossom (BUD-02) encrypted with AES-256-GCM, plus public profile picture upload.
- **Filters and appearance:** word filter, blocked users, NIP-13 proof-of-work (worker-mined outgoing geohash chat and DM wraps, incoming minimums), seven monochrome 24-shade schemes (default **Aperture** amber), and a scanlines/glow toggle.
- **Privacy:** a Privacy settings tab with **Hide timestamps**, which hides message times, DM list times, day separators and timestamp screen-reader labels locally while leaving protocol events unchanged.
- **Vim-style shell:** NORMAL/INSERT/COMMAND modes, footer-only navigation, `:` commands, message menu, and panic wipe (`Ctrl+Shift+X`, `ZQ`, `:panic`).

## Keys and commands

**NORMAL:** `i`/`a`/`I`/`A` insert · `:` command · `h`/`j`/`k`/`l` left/down/up/right · `gg`/`G` top/bottom · `Ctrl+d`/`Ctrl+u` half page · `Ctrl+f`/`Ctrl+b` page · `ZQ` panic wipe · `Esc` leave/close. In INSERT, `Enter` sends and `Esc` returns to NORMAL. The `[ send ]` button sends the current draft from NORMAL or INSERT (it never switches modes; a dismissed mobile keyboard leaves your draft ready to send). `/` is literal text. On phones/tablets (or any touch screen) tap the `[ : ]` control next to `[ img ]` to open COMMAND with the keyboard.

| Command | Action |
| --- | --- |
| `:home`, `:join <geohash>`, `:leave`, `:q` | Navigate channels and views |
| `:send <geohash> <message>` | Send from Home without joining |
| `:dms`, `:msg <npub> [text]` | Open DMs or start a DM |
| `:notes [geohash]`, `:refresh`, `:clear` | Notes and refresh controls |
| `:profile [npub]`, `:nick <name>`, `:block <npub>`, `:unblock <npub>`, `:blocked` | Identity and blocking |
| `:me <action>`, `:hug [npub]`, `:slap [npub]` | Framed actions |
| `:settings`, `:help`, `:panic` (`:wipe`) | Settings, Help, panic wipe |

## Privacy and security

- Static client with fixed relay URLs in `src/config.ts`; no backend, accounts, cookies, analytics, or telemetry.
- Local keys are stored in `localStorage` (`heaven:identity:v1`) so the remembered identity survives reloads. Panic wipe clears keys, drafts, decrypted DMs, storage, workers, subscriptions, and reloads a fresh identity. Decrypted DMs and drafts are memory-only.
- Strict production CSP is injected at build time and mirrored in `public/_headers` for hosts that support custom headers. All DOM is built with safe DOM APIs; media loads only on click.
- Public geohash history is stored locally under `heaven:geochat:v1` for 3 days. DMs are never persisted.

## Development and deployment

- Checks: `npm run lint`, `npm run typecheck`, `npm test` (68 unit tests), `npm run test:e2e` (205 collected: 58 pass, 147 device-gated skips), `npm run check:bundle` (initial JS 97.93 KB gzip, budget 100 KB).
- Pushes to `main` deploy automatically to GitHub Pages via `.github/workflows/deploy.yml`. The workflow builds with `PAGES_BASE=/heavenchat/` so assets resolve under the project subpath, runs checks, and deploys the artifact. Local builds use `/`.
- Enable **Settings → Pages → Source: GitHub Actions** once in the repository. GitHub Pages ignores `public/_headers`, but the built-in `<meta>` CSP and referrer policy still apply.
- Protocol notes: [`docs/PROTOCOL_COMPATIBILITY.md`](docs/PROTOCOL_COMPATIBILITY.md) · Verification log: [`docs/VERIFICATION.md`](docs/VERIFICATION.md).
