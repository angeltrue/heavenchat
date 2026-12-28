import type { Event } from 'nostr-tools/pure';
import * as nip19 from 'nostr-tools/nip19';
import './style.css';
import { DEFAULTS, DM_INBOX_RELAYS, KINDS, PRESET_REACTIONS, STORAGE_KEYS, THEMES } from './config';
import {
  COMMANDS,
  allCommandNames,
  lookupCommand,
  parseCommandLine,
  splitFirstToken,
} from './commands';
import { icon } from './ui/icons';
import { button, clearEl, createEl, trapFocus } from './ui/dom';
import type {
  AuthState,
  AutocompleteItem,
  AutocompleteState,
  ChannelChat,
  ChatMessage,
  ComposerDraft,
  DmConversation,
  DmMessage,
  FeedKind,
  GeoParticipant,
  MentionToken,
  MessageMenuState,
  OverlayState,
  Profile,
  PublicFeed,
  PublicMessage,
  ReactionInfo,
  ReplyRef,
  Settings,
  SettingsTab,
  Signer,
} from './types';
import {
  clamp,
  dayKey,
  dayLabel,
  displayTime,
  firstLine,
  formatFullTime,
  formatStamp,
  generateAngelName,
  getLocalStorage,
  hostOf,
  isHttpsUrl,
  isValidPubkeyHex,
  normalizeForFilter,
  normalizeRelayUrl,
  nowSec,
  parsePubkeyInput,
  parseSettings,
  pubkeyToNpub,
  randomBytes,
  randomInt,
  bytesToHexString,
  safeClipboardCopy,
  safeJsonParse,
  shortNpub,
  storageGet,
  storageRemove,
  storageSet,
  stripControlChars,
  truncateEllipsis,
  userColorIndex,
  utf8Len,
  type StorageLike,
} from './utils';
import {
  extractMentionPubkeys,
  extractReplyRef,
  geohashesOf,
  isPlausibleRumorTime,
  normalizeGeohash,
  normalizeIncomingReactionContent,
  parseProfileEvent,
  tagValues,
  validateEventShape,
  validateReactionContent,
} from './nostr/validate';
import { RelayPool, type PoolSub } from './nostr/relayPool';
import { allGeoRelayUrls, channelGeoRelays, closestGeoRelays, ensureGeoRelays, geohashPublishRelays } from './nostr/geoRelaysLazy';
import {
  buildGeohashChatTemplate,
  formatLastActive,
  GEO_CHAT_RETENTION_SECS,
  GEO_CHAT_STORAGE_KEY,
  GEOHASH_CHAT_MIN_POW,
  geohashDisplayName,
  geohashTagsOf,
  nicknameFromTags,
  normalizeNickname,
  parseGeohashChatEvent,
  parseReactionControl,
  pruneStoredChatMessages,
  type ParsedGeohashChatEvent,
  type StoredChatMessage,
} from './nostr/geohashChat';
import { passesPowThreshold, minePowTag, MiningCancelledError } from './nostr/powCore';
import type { BuiltWraps, DmReactionStore, Rumor } from './nostr/dm';
import { extractMedia, isStandaloneMediaMarker, mediaTypeLabel, type MediaAttachment } from './nostr/media';
import {
  canExportSecret,
  generateKeyBundle,
  getNip07Provider,
  LocalSigner,
  Nip07Signer,
  parseSecretKey,
  wipeBytes,
} from './signer';
import type { NostrConnectSession } from './nostr/nip46';

/** ASCII banner shown only on the terminal gate (CSPRNG failure fallback). */
const BOOT_LOGO = [
  ' ██   ██ ███████  █████  ██    ██ ███████ ███    ██',
  ' ██   ██ ██      ██   ██ ██    ██ ██      ████   ██',
  ' ███████ █████   ███████ ██    ██ █████   ██ ██  ██',
  ' ██   ██ ██      ██   ██  ██  ██  ██      ██  ██ ██',
  ' ██   ██ ███████ ██   ██   ████   ███████ ██   ████',
].join('\n');

export interface PublishSummary {
  ok: boolean;
  accepted: number;
  total: number;
  detail: string;
  results: { relay: string; ok: boolean; message: string }[];
}

export type OutboxState = 'pending' | 'sent' | 'failed';

interface QuotedReply {
  sender: string;
  snippet: string;
  body: string;
}

/** Quoted-reply wire format: "> @sender: snippet\nbody". */
function parseQuotedReply(content: string): QuotedReply | null {
  if (!content.startsWith('> @')) return null;
  const nl = content.indexOf('\n');
  if (nl < 3) return null;
  const header = content.slice(3, nl);
  const sep = header.indexOf(': ');
  if (sep <= 0) return null;
  const sender = header.slice(0, sep).trim();
  const snippet = header.slice(sep + 2).trim();
  const body = content.slice(nl + 1).trim();
  if (!sender || !snippet || !body) return null;
  return { sender, snippet, body };
}

const MESSAGE_PREVIEW_CHARS = 300;

function cleanReplySender(raw: string): string {
  let s = raw.replace(/[\r\n]+/g, ' ');
  while (s.includes(': ')) s = s.replace(': ', ' ');
  while (s.startsWith('> ')) s = s.slice(2).trim();
  return s.trim();
}

function pruneOldest<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const first = map.keys().next();
    if (first.done) break;
    map.delete(first.value);
  }
}

/** Yield to the event loop so bursts of signature verification never freeze clicks. */
function yieldToMain(): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, 0));
}

interface RetryRelayState {
  attempts: number;
  timer: number | null;
  done: boolean;
  ok: boolean;
}

/**
 * Publish one signed event to many relays independently.
 * The summary resolves as soon as the first relay accepts (so UI status clears immediately),
 * while remaining relays keep retrying in the background without ever flipping status back to pending.
 * If every relay fails, status becomes failed with the first rejection reason.
 */
export class RetryPublisher {
  private relays: string[] = [];
  private relayStates = new Map<string, RetryRelayState>();
  private resultsByRelay = new Map<string, { ok: boolean; message: string }>();
  private accepted = new Set<string>();
  private cancelled = false;
  private settled = false;
  private finished = false;
  private started = false;
  private sentEmitted = false;
  private resolveDone!: (summary: PublishSummary) => void;
  readonly done: Promise<PublishSummary>;
  readonly eventId: string;

  constructor(
    private pool: RelayPool,
    relays: string[],
    private event: Event,
    private opts: { maxAttempts?: number; onStatus?: (state: OutboxState, detail: string, accepted: number, total: number) => void } = {},
  ) {
    for (const raw of relays) {
      const u = normalizeRelayUrl(raw, false);
      if (u && !this.relays.includes(u)) {
        this.relays.push(u);
        this.relayStates.set(u, { attempts: 0, timer: null, done: false, ok: false });
      }
    }
    this.eventId = event.id;
    this.done = new Promise((resolve) => {
      this.resolveDone = resolve;
    });
  }

  start(): void {
    if (this.started || this.cancelled) return;
    this.started = true;
    if (!this.relays.length) {
      this.fail('no relays configured');
      return;
    }
    this.emit('pending', 'sending...');
    for (const relay of this.relays) void this.attempt(relay);
  }

  isFinished(): boolean {
    return this.finished;
  }

  private emit(state: OutboxState, detail: string): void {
    this.opts.onStatus?.(state, detail, this.accepted.size, this.relays.length);
  }

  private settle(summary: PublishSummary): void {
    if (this.settled) return;
    this.settled = true;
    this.resolveDone(summary);
  }

  private isPermanent(message: string): boolean {
    return /^(blocked|invalid|pow|restricted|error:)/i.test(message) && !/timeout|disconnected|auth-required/i.test(message);
  }

  private results(): { relay: string; ok: boolean; message: string }[] {
    return this.relays.map((relay) => {
      const r = this.resultsByRelay.get(relay);
      return { relay, ok: r?.ok ?? false, message: r?.message ?? 'pending' };
    });
  }

  private fail(detail: string): void {
    this.finished = true;
    this.emit('failed', detail);
    this.settle({ ok: false, accepted: 0, total: this.relays.length, detail, results: this.results() });
  }

  private async attempt(relay: string): Promise<void> {
    const state = this.relayStates.get(relay);
    if (!state || state.done || this.cancelled) return;
    state.attempts++;
    let result: { relay: string; ok: boolean; message: string };
    try {
      const results = await this.pool.publish([relay], this.event, DEFAULTS.publishTimeoutMs);
      result = results[0] ?? { relay, ok: false, message: 'publish failed' };
    } catch {
      result = { relay, ok: false, message: 'publish failed' };
    }
    if (this.cancelled || state.done) return;
    this.resultsByRelay.set(relay, { ok: result.ok, message: result.message });
    if (result.ok || /^duplicate:/i.test(result.message)) {
      state.done = true;
      state.ok = true;
      this.accepted.add(relay);
      if (!this.sentEmitted) {
        this.sentEmitted = true;
        const accepted = this.accepted.size;
        const total = this.relays.length;
        const detail = `sent to ${accepted}/${total} relays`;
        // Emit sent once. Background retries of slower relays must never flip the UI back to pending.
        this.emit('sent', detail);
        this.settle({ ok: true, accepted, total, detail, results: this.results() });
      }
      this.checkFinished();
      return;
    }
    if (this.isPermanent(result.message) || state.attempts >= (this.opts.maxAttempts ?? 4)) {
      state.done = true;
      this.checkFinished();
      return;
    }
    const delay = clamp(700 * 2 ** (state.attempts - 1) + randomInt(300), 500, 10_000);
    if (!this.sentEmitted) this.emit('pending', `no relay accepted; retry ${state.attempts} in ${Math.round(delay / 1000)}s`);
    state.timer = window.setTimeout(() => {
      state.timer = null;
      void this.attempt(relay);
    }, delay);
  }

  private checkFinished(): void {
    if (this.cancelled) return;
    for (const relay of this.relays) {
      if (!this.relayStates.get(relay)?.done) return;
    }
    this.finished = true;
    if (this.accepted.size > 0) return;
    const failedRelay = this.relays.find((relay) => {
      const r = this.resultsByRelay.get(relay);
      return !!r && !r.ok;
    });
    const firstFail = failedRelay ? this.resultsByRelay.get(failedRelay) : undefined;
    const detail = failedRelay && firstFail
      ? `${failedRelay.replace(/^wss:\/\//, '')}: ${firstFail.message || 'rejected'}`
      : 'no relays configured';
    this.fail(detail);
  }

  /** Manual retry: resend the exact same signed event to relays that have not accepted yet. */
  retry(): void {
    if (this.cancelled) return;
    const retries: string[] = [];
    for (const relay of this.relays) {
      if (this.accepted.has(relay)) continue;
      const state = this.relayStates.get(relay)!;
      if (!state.done) continue;
      state.done = false;
      state.attempts = 0;
      state.timer = null;
      retries.push(relay);
    }
    if (!retries.length) return;
    this.finished = false;
    if (!this.sentEmitted) this.emit('pending', 'retrying...');
    for (const relay of retries) void this.attempt(relay);
  }

  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.finished = true;
    for (const state of this.relayStates.values()) {
      if (state.timer !== null) {
        clearTimeout(state.timer);
        state.timer = null;
      }
    }
    const summary: PublishSummary = {
      ok: this.accepted.size > 0,
      accepted: this.accepted.size,
      total: this.relays.length,
      detail: 'cancelled',
      results: this.results(),
    };
    this.settle(summary);
  }
}

type ComposerMode = 'normal' | 'insert' | 'command';

interface IdentityUiState {
  error?: string;
  busy: boolean;
  keyInput: string;
  keyShow: boolean;
  revealNsec: boolean;
  remoteMode: 'bunker' | 'connect';
  bunkerToken: string;
  connectUri?: string;
  connectSession?: NostrConnectSession | null;
  waiting: boolean;
  waitAbort?: AbortController | null;
  authUrl?: string;
  extensionAvailable: boolean;
  extensionHas44: boolean;
  notice?: string;
}

interface DmRuntime {
  convs: Map<string, DmConversation>;
  activePeer: string | null;
  sub: PoolSub | null;
  queue: { raw: unknown; historical: boolean }[];
  seenWraps: Set<string>;
  processedRumors: Set<string>;
  active: number;
  loading: boolean;
  backfillDone: boolean;
  error?: string;
  newDmOpen: boolean;
  newDmInput: string;
  newDmError?: string;
  viewPos: Map<string, { atBottom: boolean; scrollTop: number }>;
}

interface RecipientInbox {
  /** All relays to publish the recipient's gift wrap to (inbox lists, NIP-65 relays, built-in fallback). */
  relays: string[];
  /** Whether a kind-10050 DM relay list was actually discovered. */
  hasDmList: boolean;
}

interface ShellRefs {
  shell: HTMLElement;
  topbar: HTMLElement;
  logoBtn: HTMLButtonElement;
  topTitle: HTMLElement;
  topSub: HTMLElement;
  profileMini: HTMLButtonElement;
  headerNotes: HTMLButtonElement;
  headerUsers: HTMLButtonElement;
  relayStatus: HTMLElement;
  connBannerRoot: HTMLElement;
  content: HTMLElement;
  footer: HTMLElement;
  composerDock: HTMLElement;
  composerReply: HTMLElement;
  composerForm: HTMLFormElement;
  composerIndicator: HTMLElement;
  composerCommand: HTMLButtonElement;
  composerAttach: HTMLButtonElement;
  composerInput: HTMLInputElement;
  composerSend: HTMLButtonElement;
  imageFileInput: HTMLInputElement;
  acPopup: HTMLElement;
  modeChip: HTMLButtonElement;
  navHome: HTMLButtonElement;
  navNotes: HTMLButtonElement;
  navDms: HTMLButtonElement;
  navJoin: HTMLButtonElement;
  navSettings: HTMLButtonElement;
  navHelp: HTMLButtonElement;
  dmBadge: HTMLElement;
}

export class App {
  private root: HTMLElement;
  private overlayRoot: HTMLElement;
  private popupRoot: HTMLElement;
  private toastRoot: HTMLElement;

  private storage: StorageLike | null = null;
  private settings!: Settings;
  private normalizedTerms: string[] = [];
  private wordFilter: string[] = [];
  private blocked = new Set<string>();
  private blockedNames = new Map<string, string>();
  private blockedProfileRequests = new Set<string>();
  private blockedProfilesInFlight = false;
  private storageWarning = false;
  private storageWarnedToUser = false;
  private prefsNotice: string | undefined;

  private auth: AuthState | null = null;
  private identityStoredSecure = false;
  private identityPersistVersion = 0;
  private session = 0;
  private sessionStartedAt = 0;
  private pool: RelayPool | null = null;
  private inboxRelays: string[] = [];
  private inboxReady = false;
  private ownDmRelayEvent: Event | null = null;
  private inboxLoadPromise: Promise<void> | null = null;

  private view: 'home' | 'channel' | 'notes' | 'dms' = 'home';
  private notesScope = 'all';
  private notesFeeds = new Map<string, PublicFeed>();
  private channelChat: ChannelChat | null = null;
  private recentChannels: string[] = [];
  private notesRefreshTimer: number | null = null;
  private notesRefreshing = false;
  private geoHistory = new Map<string, StoredChatMessage[]>();
  private geoHistoryTimer: number | null = null;
  private geoHistoryLoaded = false;
  private geoGlobalSub: PoolSub | null = null;
  private geoGlobalTimer: number | null = null;
  private geoGlobalSeen = new Set<string>();
  private geoIngestQueue: { raw: unknown; geohash: string }[] = [];
  private geoIngestBacklog = new Map<string, { raw: unknown; geohash: string }>();
  private geoIngestPending = new Set<string>();
  private geoIngestTimer: number | null = null;
  private geoScanInFlight = false;
  private homeRefreshTimer: number | null = null;
  private homeRefreshDirty = false;
  private relayStatusKey = '';
  private usernameNotice = '';
  private settingsFolds = new Set<string>();
  private helpContent: {
    HELP_LOGO: string;
    buildHelpLogoSvg: () => SVGSVGElement;
    HELP_TAGLINE: string;
    HELP_LINK_TEXT: string;
    HELP_LINK_URL: string;
    NORMAL_KEYS: { keys: string; action: string }[];
    INSERT_KEYS: { keys: string; action: string }[];
    GLOBAL_KEYS: { keys: string; action: string }[];
    MENU_DESCRIPTIONS: { keys: string; action: string }[];
    buildHelpBody: (body: HTMLElement, header: HTMLElement, commands: readonly { name: string; args?: string; description: string; aliases?: string[] }[]) => void;
  } | null = null;

  private profiles = new Map<string, Profile>();
  private profileRequests = new Set<string>();
  private profileMissing = new Map<string, number>();
  private profileQueue = new Set<string>();
  private profileFlushTimer: number | null = null;
  private profileFetchPromise: Promise<typeof import('./nostr/profileFetch')> | null = null;
  private blockedProfilesQueued = false;
  private blockedProfilesForce = false;
  private npubCache = new Map<string, string>();

  private overlay: OverlayState | null = null;
  private overlayTrap: (() => void) | null = null;
  private overlayTrigger: HTMLElement | null = null;

  private popup: MessageMenuState | null = null;
  private popupTrigger: HTMLElement | null = null;
  private reactionPending = new Set<string>();
  private publicPendingReactionEvents = new Map<string, Event[]>();
  private geoReactions = new Map<string, ReactionInfo>();
  private compactReactions = new Map<string, { active: boolean; eventId?: string }>();
  private seenGeoControlIds = new Set<string>();
  private pendingGeoControls: { target: string; emoji: string; pubkey: string; eventId: string }[] = [];
  private expandedMessageIds = new Set<string>();
  private homeReactionSubs: PoolSub[] = [];
  private homeReactionSubscribed = new Set<string>();
  private homeReactionWanted = new Map<string, string>();
  private homeReactionTimer: number | null = null;
  private homeReactionFlushed = false;

  private dmModulePromise: Promise<typeof import('./nostr/dm')> | null = null;
  private dmReactions: DmReactionStore | null = null;
  private dm: DmRuntime = {
    convs: new Map(),
    activePeer: null,
    sub: null,
    queue: [],
    seenWraps: new Set(),
    processedRumors: new Set(),
    active: 0,
    loading: false,
    backfillDone: false,
    newDmOpen: false,
    newDmInput: '',
    viewPos: new Map(),
  };
  private dmQueueTimer: number | null = null;
  private dmDuplicateCount = 0;
  private recipientInboxCache = new Map<string, RecipientInbox & { at: number }>();

  private mode: ComposerMode = 'normal';
  private savedMode: ComposerMode = 'normal';
  private pendingRestoreGeohash: string | null = null;
  private suppressComposerBlur = false;
  private pointerViewSwitchAt = 0;
  private normalPrefix = '';
  private composerBlurTimer: number | null = null;
  private ac: AutocompleteState | null = null;
  private composerText = '';
  private imageUploading = false;
  private commandBuffer = '';
  private navigationTick = 0;
  private mentionTokens: MentionToken[] = [];
  private replyTo: ReplyRef | null = null;
  private drafts = new Map<string, ComposerDraft>();
  private inputHistory: string[] = [];
  private commandHistory: string[] = [];
  private historyIndex = -1;
  private historyStash = '';
  private revealedIds = new Set<string>();
  private deletedPublicReactionIds = new Set<string>();
  private publicStatus = new Map<string, { state: OutboxState; detail: string; retry?: () => void; morePow?: () => void }>();
  private trackers = new Set<RetryPublisher>();
  private miningCancels = new Set<() => void>();
  private mediaCleanup: (() => void)[] = [];
  private mediaCardCleanup = new Map<HTMLElement, () => void>();
  private viewCleanups: (() => void)[] = [];
  private loadedMediaCount = 0;

  private toastTimer: number | null = null;
  private toastPeer: string | null = null;
  private appHeight = 0;
  private refs: ShellRefs | null = null;
  private globalClickHandler: ((ev: MouseEvent) => void) | null = null;
  private globalKeyHandler: ((ev: KeyboardEvent) => void) | null = null;
  private viewSwitchPointerHandler: ((ev: PointerEvent) => void) | null = null;
  private visualViewportHandler: (() => void) | null = null;
  private resizeHandler: (() => void) | null = null;
  private hasEntered = false;
  private logoClickTimes: number[] = [];
  private relayStatusScheduled = false;

  private identityUi: IdentityUiState = {
    busy: false,
    keyInput: '',
    keyShow: false,
    revealNsec: false,
    remoteMode: 'bunker',
    bunkerToken: '',
    waiting: false,
    extensionAvailable: false,
    extensionHas44: false,
  };
  private identityAttempt = 0;

  constructor() {
    const byId = (id: string): HTMLElement => {
      const el = document.getElementById(id);
      if (!el) throw new Error(`Missing #${id}`);
      return el;
    };
    this.root = byId('app');
    this.overlayRoot = byId('overlay-root');
    this.popupRoot = byId('popup-root');
    this.toastRoot = byId('toast-root');
    this.loadPrefs();
    this.loadUiState();
    this.notesFeeds.set('all', this.newFeed('notes'));
    this.loadGeoHistory();
    this.applyVisual();
    this.attachGlobalListeners();
    this.updateIdentityEnvironment();
    // Restore the remembered local identity when present, otherwise generate and remember a random one.
    void this.startSessionFromStoredIdentity();
  }

  private async startSessionFromStoredIdentity(): Promise<void> {
    try {
      if (await this.restoreStoredIdentity()) return;
    } catch {
      // Fall through to a fresh random session if secure storage could not be read.
    }
    this.startFreshRandomSession();
  }

  private async restoreStoredIdentity(): Promise<boolean> {
    const res = storageGet(this.storage, STORAGE_KEYS.identity);
    if (!res.ok || !res.value) return false;
    const parsed = safeJsonParse(res.value) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') {
      storageRemove(this.storage, STORAGE_KEYS.identity);
      return false;
    }
    let identity: Record<string, unknown> | null = null;
    let legacyPlaintext = false;
    if (parsed.v === 2 && typeof parsed.iv === 'string' && typeof parsed.ct === 'string') {
      try {
        const secure = await import('./secureStore');
        const plain = await secure.openIdentity(parsed.iv, parsed.ct);
        const decrypted = plain ? safeJsonParse(plain) : null;
        if (decrypted && typeof decrypted === 'object') identity = decrypted as Record<string, unknown>;
      } catch {
        identity = null;
      }
    } else if (typeof parsed.nsec === 'string') {
      // Migrate legacy plaintext storage to encrypted storage; drop the plaintext before any await.
      identity = { ...parsed };
      legacyPlaintext = true;
      storageRemove(this.storage, STORAGE_KEYS.identity);
    }
    if (!identity || typeof identity.nsec !== 'string') {
      storageRemove(this.storage, STORAGE_KEYS.identity);
      return false;
    }
    const key = parseSecretKey(identity.nsec);
    identity.nsec = '';
    if (!key) {
      storageRemove(this.storage, STORAGE_KEYS.identity);
      return false;
    }
    const kind = identity.kind === 'local' ? 'local' : 'generated';
    const name = normalizeNickname(typeof identity.name === 'string' ? identity.name : '');
    let signer: LocalSigner;
    try {
      signer = new LocalSigner(key.secretKey, kind);
    } catch {
      wipeBytes(key.secretKey);
      storageRemove(this.storage, STORAGE_KEYS.identity);
      return false;
    }
    wipeBytes(key.secretKey);
    key.nsec = '';
    this.identityStoredSecure = !legacyPlaintext;
    try {
      await this.adoptSigner(signer, { defaultName: name && name !== 'anon' ? name : undefined, persistIdentity: legacyPlaintext });
    } catch {
      // Signer adoption falls back to the gate; avoid unhandled rejection.
    }
    return true;
  }

  private async persistLocalIdentity(signer: LocalSigner, name?: string): Promise<boolean> {
    if (!this.storage) {
      this.identityStoredSecure = false;
      return false;
    }
    const version = ++this.identityPersistVersion;
    let payload = '';
    try {
      const cleanName = normalizeNickname(name ?? '');
      payload = JSON.stringify({ nsec: signer.exportNsec(), kind: signer.kind, ...(cleanName && cleanName !== 'anon' ? { name: cleanName } : {}) });
      const secure = await import('./secureStore');
      const sealed = await secure.sealIdentity(payload);
      if (version !== this.identityPersistVersion) return false;
      const ok = storageSet(this.storage, STORAGE_KEYS.identity, JSON.stringify({ v: 2, iv: sealed.iv, ct: sealed.ct }));
      this.identityStoredSecure = ok;
      if (!ok) storageRemove(this.storage, STORAGE_KEYS.identity);
      return ok;
    } catch {
      if (version === this.identityPersistVersion) {
        this.identityStoredSecure = false;
        storageRemove(this.storage, STORAGE_KEYS.identity);
      }
      return false;
    } finally {
      payload = '';
    }
  }

  private async clearPersistedIdentity(): Promise<void> {
    this.identityPersistVersion++;
    this.identityStoredSecure = false;
    storageRemove(this.storage, STORAGE_KEYS.identity);
    try {
      const secure = await import('./secureStore');
      await secure.clearVault();
    } catch {
      // ignore
    }
  }

  private updatePersistedIdentityName(name: string): void {
    if (!this.auth || !(this.auth.signer instanceof LocalSigner)) return;
    void this.persistLocalIdentity(this.auth.signer, name);
  }

  // ───────────────────────────── preferences & storage ─────────────────────────────

  private loadPrefs(): void {
    this.storage = getLocalStorage();
    if (!this.storage) {
      this.storageWarning = true;
      this.prefsNotice = 'Local storage unavailable. Settings apply for this session only.';
    }
    let settingsRaw: unknown;
    const sres = storageGet(this.storage, STORAGE_KEYS.settings);
    if (sres.ok) {
      const parsed = safeJsonParse(sres.value!);
      if (parsed === undefined || parsed === null || typeof parsed !== 'object') {
        storageRemove(this.storage, STORAGE_KEYS.settings);
        this.prefsNotice = 'Saved settings were invalid and have been reset.';
      } else {
        settingsRaw = parsed;
      }
    } else if (sres.error === 'unavailable') {
      this.storageWarning = true;
      this.prefsNotice = 'Local storage unavailable. Settings apply for this session only.';
    }
    this.settings = parseSettings(settingsRaw);

    const wres = storageGet(this.storage, STORAGE_KEYS.wordFilter);
    if (wres.ok) {
      const parsed = safeJsonParse(wres.value!);
      if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) {
        this.wordFilter = this.normalizeWords(parsed as string[]);
      } else {
        storageRemove(this.storage, STORAGE_KEYS.wordFilter);
        this.prefsNotice = 'Saved word filter was invalid and has been reset.';
      }
    } else if (wres.error === 'unavailable') {
      this.storageWarning = true;
    }
    this.normalizedTerms = this.wordFilter.map((w) => normalizeForFilter(w)).filter(Boolean);

    const bres = storageGet(this.storage, STORAGE_KEYS.blocked);
    if (bres.ok) {
      const parsed = safeJsonParse(bres.value!);
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          let pk = '';
          let name = '';
          if (typeof entry === 'string') {
            pk = entry;
          } else if (entry && typeof entry === 'object') {
            const r = entry as Record<string, unknown>;
            pk = typeof r.pubkey === 'string' ? r.pubkey.toLowerCase() : '';
            name = typeof r.name === 'string' ? normalizeNickname(r.name) : '';
          }
          if (isValidPubkeyHex(pk) && this.blocked.size < DEFAULTS.maxBlocked) {
            this.blocked.add(pk);
            if (name) this.blockedNames.set(pk, name);
          }
        }
      } else {
        storageRemove(this.storage, STORAGE_KEYS.blocked);
        this.prefsNotice = 'Saved block list was invalid and has been reset.';
      }
    } else if (bres.error === 'unavailable') {
      this.storageWarning = true;
    }
  }

  private loadUiState(): void {
    const res = storageGet(this.storage, STORAGE_KEYS.ui);
    const r = (res.ok && res.value ? safeJsonParse(res.value) : null) as Record<string, unknown> | null;
    if (!r || typeof r !== 'object') return;
    if (r.mode === 'normal' || r.mode === 'insert' || r.mode === 'command') this.savedMode = r.mode;
    const g = typeof r.geohash === 'string' ? normalizeGeohash(r.geohash) : null;
    if (g) this.pendingRestoreGeohash = g;
  }

  private persistUiState(): void {
    const geohash = this.view === 'channel' ? this.channelChat?.geohash : undefined;
    this.savedMode = this.mode;
    storageSet(this.storage, STORAGE_KEYS.ui, JSON.stringify({ mode: this.mode, ...(geohash ? { geohash } : {}) }));
  }

  private normalizeWords(input: string[]): string[] {
    const out: string[] = [];
    let bytes = 0;
    for (const raw of input) {
      if (typeof raw !== 'string') continue;
      const clean = stripControlChars(raw, false).trim().slice(0, DEFAULTS.maxWordTermLength);
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (out.some((o) => o.toLowerCase() === key)) continue;
      const b = utf8Len(clean) + 1;
      if (out.length >= DEFAULTS.maxWordTerms || bytes + b > DEFAULTS.maxWordBytes) break;
      out.push(clean);
      bytes += b;
    }
    return out;
  }

  private warnStorageOnce(message = 'Local storage unavailable. Settings apply for this session only.'): void {
    this.storageWarning = true;
    if (this.storageWarnedToUser) return;
    this.storageWarnedToUser = true;
    if (this.auth) this.showToast(message, 'warn', 6500);
  }

  private persistSettings(): boolean {
    const payload = {
      powBits: this.settings.pow.publicMine,
      powPublicMin: this.settings.pow.publicMin,
      powDmMin: this.settings.pow.dmMin,
      effects: this.settings.crtEffects,
      theme: this.settings.theme,
      hideTimestamps: this.settings.hideTimestamps,
      hideFiltered: this.settings.hideFiltered,
    };
    if (!storageSet(this.storage, STORAGE_KEYS.settings, JSON.stringify(payload))) {
      this.warnStorageOnce('Could not save settings. Changes apply for this session only.');
      return false;
    }
    return true;
  }

  private persistWordFilter(): boolean {
    if (!storageSet(this.storage, STORAGE_KEYS.wordFilter, JSON.stringify(this.wordFilter))) {
      this.warnStorageOnce('Could not save the word filter. It applies for this session only.');
      return false;
    }
    return true;
  }

  private persistBlocked(): boolean {
    const entries = [...this.blocked].map((pubkey) => {
      const name = this.blockedNames.get(pubkey);
      return name ? { pubkey, name } : { pubkey };
    });
    if (!storageSet(this.storage, STORAGE_KEYS.blocked, JSON.stringify(entries))) {
      this.warnStorageOnce('Could not save the block list. It applies for this session only.');
      return false;
    }
    return true;
  }

  private applyVisual(): void {
    document.body.classList.toggle('crt-off', !this.settings.crtEffects);
    document.body.classList.toggle('hide-timestamps', this.settings.hideTimestamps);
    document.body.dataset.theme = this.settings.theme;
    this.refreshMessageAriaLabels();
  }

  private isWordFiltered(text: string): boolean {
    if (!this.normalizedTerms.length) return false;
    const norm = normalizeForFilter(text);
    for (const term of this.normalizedTerms) if (norm.includes(term)) return true;
    return false;
  }

  /** Hide word-filtered message rows entirely when the privacy option is enabled. */
  private shouldHideFilteredMessage(text: string): boolean {
    return this.settings.hideFiltered && !isStandaloneMediaMarker(text) && this.isWordFiltered(text);
  }

  private quotedBodyText(content: string): string {
    const quoted = parseQuotedReply(content);
    return quoted ? quoted.body : content;
  }

  private storedMessageHidden(content: string): boolean {
    return this.shouldHideFilteredMessage(this.quotedBodyText(content));
  }

  private filteredName(pubkey: string): string {
    const base = this.baseName(pubkey);
    return this.displayName(pubkey, this.isWordFiltered(base));
  }

  // ───────────────────────────── identity & boot ─────────────────────────────

  private updateIdentityEnvironment(): void {
    const provider = getNip07Provider();
    this.identityUi.extensionAvailable = !!provider;
    this.identityUi.extensionHas44 = !!(provider?.nip44 && typeof provider.nip44.encrypt === 'function' && typeof provider.nip44.decrypt === 'function');
  }

  private resetIdentityUi(keepNotice = false): void {
    this.identityAttempt++;
    this.identityUi.waitAbort?.abort();
    this.identityUi.waitAbort = null;
    this.identityUi.connectSession?.destroy();
    const notice = keepNotice ? this.identityUi.notice : undefined;
    this.identityUi = {
      busy: false,
      keyInput: '',
      keyShow: false,
      revealNsec: false,
      remoteMode: 'bunker',
      bunkerToken: '',
      waiting: false,
      connectSession: null,
      extensionAvailable: false,
      extensionHas44: false,
      notice,
    };
    this.updateIdentityEnvironment();
  }

  private cancelRemoteWait(showMessage = false): void {
    this.identityAttempt++;
    this.identityUi.waitAbort?.abort();
    this.identityUi.waitAbort = null;
    this.identityUi.connectSession?.destroy();
    this.identityUi.connectSession = null;
    this.identityUi.connectUri = undefined;
    this.identityUi.waiting = false;
    this.identityUi.busy = false;
    if (showMessage) this.identityUi.error = 'Request cancelled.';
  }

  private wipeIdentityInputs(): void {
    this.identityUi.keyInput = '';
    this.identityUi.bunkerToken = '';
    this.identityUi.connectUri = undefined;
    this.identityUi.revealNsec = false;
  }

  /** Last-resort terminal gate when the CSPRNG fails before any session exists. */
  private renderGate(message?: string): void {
    clearEl(this.root);
    clearEl(this.overlayRoot);
    clearEl(this.popupRoot);
    const gate = createEl('div', { class: 'gate-screen', attrs: { role: 'dialog', 'aria-label': 'heaven' } });
    const logo = createEl('pre', { class: 'boot-logo', text: BOOT_LOGO, attrs: { 'aria-hidden': 'true' } });
    gate.append(logo, createEl('h1', { class: 'sr-only', text: 'heaven' }));
    gate.append(createEl('p', { class: 'gate-line', text: 'nostr terminal' }));
    if (message) gate.append(createEl('p', { class: 'gate-error', role: 'alert', text: `! ${message}` }));
    const reload = createEl('button', { class: 'btn primary gate-btn', type: 'button', text: 'reload heaven', onClick: () => window.location.reload() });
    gate.append(reload);
    this.root.append(gate);
    reload.focus({ preventScroll: true });
  }

  /** Generate a fresh random key ("angel" + 4 CSPRNG digits) and enter as a throwaway identity. */
  private startFreshRandomSession(notice?: string): void {
    let bundle: ReturnType<typeof generateKeyBundle>;
    try {
      bundle = generateKeyBundle();
    } catch {
      this.renderGate('Your browser could not generate a secure random key. Nothing was created.');
      return;
    }
    const signer = new LocalSigner(bundle.secretKey, 'generated');
    const defaultName = generateAngelName();
    wipeBytes(bundle.secretKey);
    bundle.nsec = '';
    void this.adoptSigner(signer, { defaultName, notice }).catch(() => undefined);
  }

  private seedDefaultOwnProfile(name: string): void {
    if (!this.auth) return;
    this.auth.defaultName = name;
    const existing = this.profiles.get(this.auth.pubkey);
    if (existing && existing.eventId) return;
    const synthetic: Profile = {
      pubkey: this.auth.pubkey,
      eventId: '',
      created_at: 0,
      name,
      display_name: name,
      raw: { name, display_name: name },
      tags: [],
      fetchedAt: Date.now(),
    };
    this.profiles.set(this.auth.pubkey, synthetic);
  }

  private refreshOwnNameUi(): void {
    if (!this.auth) return;
    if (this.overlay) {
      if (this.overlay.type === 'profile' && this.overlay.pubkey === this.auth.pubkey) this.renderOverlay();
      else if (this.overlay.type === 'settings' && this.overlay.settingsTab === 'account') this.renderOverlay();
      this.updateProfileMini();
      return;
    }
    this.updateProfileMini();
    if (this.view === 'channel' && this.channelChat) {
      this.rerenderChatPreserving(this.channelChat);
      this.updateChromeTitleOnly();
    } else if (this.view === 'notes') {
      const feed = this.activeFeed();
      if (feed) {
        this.rerenderFeedPreserving(feed);
        this.updateChromeTitleOnly();
      }
    } else if (this.view === 'dms') {
      this.saveDmViewPos();
      this.renderDmsView();
      this.updateChromeTitleOnly();
    }
  }

  private async ensureOwnIdentityName(session: number): Promise<void> {
    if (!this.auth || !this.pool) return;
    const auth = this.auth;
    const own = auth.pubkey;
    let real = !!this.profiles.get(own)?.eventId;
    if (!real) {
      try {
        const raw = await this.pool.query(this.settings.relays, [{ kinds: [KINDS.metadata], authors: [own], limit: 1 }], 2500);
        if (session !== this.session || !this.auth) return;
        const profileMod = await this.loadProfileFetch();
        if (session !== this.session || !this.auth) return;
        const profile = profileMod.profileFromRawEvents(raw, own);
        if (profile) {
          this.setProfile(profile);
          real = true;
          auth.defaultName = undefined;
          const profileName = profile.display_name || profile.name;
          if (profileName) this.updatePersistedIdentityName(profileName);
        }
      } catch {
        // Relays unreachable: keep/assign a local default handle.
      }
    }
    if (session !== this.session || !this.auth) return;
    if (real) {
      this.refreshOwnNameUi();
      return;
    }
    const name = auth.defaultName ?? generateAngelName();
    this.seedDefaultOwnProfile(name);
    if (!auth.defaultName) this.updatePersistedIdentityName(name);
    this.refreshOwnNameUi();
    // Publish the default username for local keys so the handle resolves on relays.
    // Remote signers and extensions keep the local default to avoid unsolicited approval prompts.
    if (auth.signer.kind === 'generated' || auth.signer.kind === 'local') {
      await this.publishDefaultProfile(session, name);
    }
  }

  private async publishDefaultProfile(session: number, name: string): Promise<void> {
    if (!this.auth || !this.pool) return;
    const auth = this.auth;
    let ev: Event;
    try {
      ev = await auth.signer.signEvent({ kind: KINDS.metadata, created_at: nowSec(), tags: [['client', 'heaven']], content: JSON.stringify({ name, display_name: name }) });
    } catch {
      return;
    }
    if (session !== this.session || !this.auth) return;
    try {
      const res = await this.publishReliableAwait(ev, this.settings.relays, 1);
      if (session !== this.session || !this.auth) return;
      if (!res.ok) return;
      const parsed = parseProfileEvent(ev);
      if (parsed) {
        this.setProfile(parsed);
        auth.defaultName = undefined;
        this.updatePersistedIdentityName(name);
        this.refreshOwnNameUi();
      }
    } catch {
      // Local default name remains in effect for this session.
    }
  }

  private async adoptSigner(signer: Signer, opts: { defaultName?: string; notice?: string; persistIdentity?: boolean } = {}): Promise<void> {
    let pubkey: string;
    try {
      pubkey = await signer.getPublicKey();
    } catch (err) {
      await signer.close().catch(() => undefined);
      const message = err instanceof Error && err.message ? err.message : 'Could not read the public key from this signer.';
      if (this.auth) {
        this.identityUi.busy = false;
        this.identityUi.error = message;
        this.renderOverlay();
      } else {
        this.renderGate(message);
      }
      return;
    }
    if (this.auth) {
      // Switching identities: tear down the current session and signer first.
      const previous = this.auth.signer;
      this.session++;
      this.closePopup(false);
      if (this.identityUi.waiting || this.identityUi.connectSession) this.cancelRemoteWait(false);
      this.overlay = null;
      this.overlayTrigger = null;
      if (this.overlayTrap) {
        this.overlayTrap();
        this.overlayTrap = null;
      }
      this.stopNotesTimer();
      this.runViewCleanups();
      this.runMediaCleanup();
      for (const t of [...this.trackers]) t.cancel();
      this.trackers.clear();
      for (const c of [...this.miningCancels]) c();
      this.miningCancels.clear();
      if (this.pool) {
        this.pool.onStatusChange = undefined;
        this.pool.onNotice = undefined;
        this.pool.destroy();
        this.pool = null;
      }
      if (previous !== signer) void previous.close().catch(() => undefined);
      this.resetSessionState();
      this.refs = null;
      clearEl(this.root);
      clearEl(this.overlayRoot);
      clearEl(this.popupRoot);
      clearEl(this.toastRoot);
      this.auth = null;
    }
    const keepNotice = opts.notice ?? this.identityUi.notice;
    this.resetIdentityUi(false);
    this.identityUi.notice = keepNotice;
    this.auth = {
      signer,
      pubkey,
      npub: pubkeyToNpub(pubkey),
      kind: signer.kind,
      localKey: signer.kind === 'local' || signer.kind === 'generated',
      defaultName: opts.defaultName,
    };
    if (signer instanceof LocalSigner) {
      if (opts.persistIdentity !== false) await this.persistLocalIdentity(signer, opts.defaultName);
    } else {
      await this.clearPersistedIdentity();
    }
    this.enterSession();
    if (opts.notice) this.showToast(opts.notice, 'info', 4200);
  }

  private async submitKeySwitch(raw: string): Promise<void> {
    if (this.identityUi.busy) return;
    const trimmed = raw.trim();
    if (!trimmed) {
      this.identityUi.error = 'Paste a secret key first (nsec or 64-character hex).';
      this.renderOverlay();
      return;
    }
    const parsed = parseSecretKey(trimmed);
    if (!parsed) {
      this.identityUi.error = 'Invalid key. Use nsec1... or 64-character hex.';
      this.renderOverlay();
      return;
    }
    this.identityUi.busy = true;
    this.identityUi.error = undefined;
    this.identityUi.keyInput = '';
    this.identityUi.revealNsec = false;
    const signer = new LocalSigner(parsed.secretKey, 'local');
    wipeBytes(parsed.secretKey);
    parsed.nsec = '';
    this.renderOverlay();
    await this.adoptSigner(signer, { notice: 'Identity switched.' });
  }

  private async connectNip07(): Promise<void> {
    if (this.identityUi.busy) return;
    const provider = getNip07Provider();
    if (!provider) {
      this.identityUi.error = 'No NIP-07 extension detected. Install one and reload.';
      this.renderOverlay();
      return;
    }
    const attempt = ++this.identityAttempt;
    this.identityUi.busy = true;
    this.identityUi.error = undefined;
    this.renderOverlay();
    try {
      const signer = new Nip07Signer(provider);
      await signer.getPublicKey();
      if (attempt !== this.identityAttempt) return;
      this.identityUi.busy = false;
      await this.adoptSigner(signer, { notice: 'Connected with browser extension.' });
    } catch (err) {
      if (attempt !== this.identityAttempt) return;
      this.identityUi.busy = false;
      this.identityUi.error = err instanceof Error && err.message ? err.message : 'Extension connection failed. Unlock it and try again.';
      this.renderOverlay();
    }
  }

  private async connectBunker(): Promise<void> {
    if (this.identityUi.busy) return;
    const attempt = ++this.identityAttempt;
    this.identityUi.busy = true;
    this.identityUi.error = undefined;
    this.identityUi.authUrl = undefined;
    this.renderOverlay();
    try {
      const nip46 = await import('./nostr/nip46');
      const signer = await nip46.createBunkerNip46(this.identityUi.bunkerToken, (url) => {
        if (attempt !== this.identityAttempt) return;
        this.identityUi.authUrl = url;
        this.renderOverlay();
      });
      if (attempt !== this.identityAttempt) {
        void signer.close();
        return;
      }
      this.identityUi.busy = false;
      await this.adoptSigner(signer, { notice: 'Connected with remote signer.' });
    } catch (err) {
      if (attempt !== this.identityAttempt) return;
      this.identityUi.busy = false;
      this.identityUi.error = err instanceof Error && err.message ? err.message : 'Remote signer connection failed.';
      this.renderOverlay();
    }
  }

  private async startNostrConnect(): Promise<void> {
    if (this.identityUi.waiting) return;
    const attempt = ++this.identityAttempt;
    this.identityUi.error = undefined;
    try {
      const nip46 = await import('./nostr/nip46');
      const session = nip46.createNostrConnectSession(this.settings.relays);
      if (attempt !== this.identityAttempt) {
        session.destroy();
        return;
      }
      this.identityUi.connectSession = session;
      this.identityUi.connectUri = session.uri;
      this.identityUi.waiting = true;
      this.identityUi.authUrl = undefined;
      const abort = new AbortController();
      this.identityUi.waitAbort = abort;
      this.renderOverlay();
      session
        .wait((url) => {
          if (attempt !== this.identityAttempt) return;
          this.identityUi.authUrl = url;
          this.renderOverlay();
        }, abort.signal)
        .then((signer) => {
          if (attempt !== this.identityAttempt) {
            void signer.close();
            return;
          }
          this.identityUi.waiting = false;
          this.identityUi.connectSession = null;
          this.identityUi.waitAbort = null;
          void this.adoptSigner(signer, { notice: 'Connected with remote signer.' });
        })
        .catch((err) => {
          if (attempt !== this.identityAttempt) return;
          this.identityUi.waiting = false;
          this.identityUi.connectUri = undefined;
          this.identityUi.connectSession = null;
          this.identityUi.waitAbort = null;
          this.identityUi.error = err instanceof Error && err.message ? err.message : 'Connection request failed.';
          this.renderOverlay();
        });
    } catch (err) {
      if (attempt !== this.identityAttempt) return;
      this.identityUi.error = err instanceof Error && err.message ? err.message : 'Could not create a connection request.';
      this.renderOverlay();
    }
  }

  private identityErrorEl(text: string): HTMLElement {
    const err = createEl('div', { class: 'form-error', role: 'alert' });
    err.append(createEl('span', { class: 'glyph', text: '!', attrs: { 'aria-hidden': 'true' } }), createEl('span', { text }));
    return err;
  }

  // ───────────────────────────── session & shell ─────────────────────────────

  private newFeed(kind: FeedKind, geohash?: string): PublicFeed {
    return {
      kind,
      geohash,
      items: new Map(),
      order: [],
      seenRaw: new Set(),
      loaded: false,
      loading: false,
      atBottom: true,
      newCount: 0,
      reactionSubs: [],
      subscribedReactionTargets: new Set(),
    };
  }

  private ensureNotesFeed(scope = this.notesScope): PublicFeed {
    let feed = this.notesFeeds.get(scope);
    if (!feed) {
      feed = this.newFeed('notes');
      this.notesFeeds.set(scope, feed);
    }
    return feed;
  }

  private get notesFeed(): PublicFeed {
    return this.ensureNotesFeed();
  }

  private set notesFeed(feed: PublicFeed) {
    this.notesFeeds.set(this.notesScope, feed);
  }

  private runViewCleanups(): void {
    for (const fn of this.viewCleanups.splice(0)) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  }

  private runMediaCleanup(): void {
    for (const fn of this.mediaCleanup.splice(0)) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
    this.mediaCardCleanup.clear();
    this.loadedMediaCount = 0;
  }

  private resetSessionState(): void {
    this.runViewCleanups();
    this.runMediaCleanup();
    if (this.notesRefreshTimer !== null) {
      clearInterval(this.notesRefreshTimer);
      this.notesRefreshTimer = null;
    }
    if (this.profileFlushTimer !== null) {
      clearTimeout(this.profileFlushTimer);
      this.profileFlushTimer = null;
    }
    if (this.composerBlurTimer !== null) {
      clearTimeout(this.composerBlurTimer);
      this.composerBlurTimer = null;
    }
    this.suppressComposerBlur = false;
    this.pointerViewSwitchAt = 0;
    this.blockedProfilesQueued = false;
    this.blockedProfilesForce = false;
    this.blockedProfileRequests.clear();
    this.blockedProfilesInFlight = false;
    if (this.dmQueueTimer !== null) {
      clearTimeout(this.dmQueueTimer);
      this.dmQueueTimer = null;
    }
    for (const t of [...this.trackers]) t.cancel();
    this.trackers.clear();
    for (const c of [...this.miningCancels]) c();
    this.miningCancels.clear();
    this.notesFeed.subscription?.close();
    this.notesFeed.subscription = undefined;
    this.cleanupFeedSubs(this.notesFeed);
    this.geoGlobalSub?.close();
    this.geoGlobalSub = null;
    if (this.geoGlobalTimer !== null) {
      clearInterval(this.geoGlobalTimer);
      this.geoGlobalTimer = null;
    }
    if (this.geoIngestTimer !== null) {
      clearTimeout(this.geoIngestTimer);
      this.geoIngestTimer = null;
    }
    this.geoIngestQueue = [];
    this.geoIngestBacklog.clear();
    this.geoIngestPending.clear();
    this.geoScanInFlight = false;
    this.homeRefreshDirty = false;
    this.relayStatusKey = '';
    if (this.homeRefreshTimer !== null) {
      clearTimeout(this.homeRefreshTimer);
      this.homeRefreshTimer = null;
    }
    this.closeChannelChat();
    this.dm.sub?.close();
    this.dm.sub = null;
    if (this.overlayTrap) {
      this.overlayTrap();
      this.overlayTrap = null;
    }
    this.overlay = null;
    this.overlayTrigger = null;
    this.popup = null;
    this.popupTrigger = null;
    clearEl(this.overlayRoot);
    clearEl(this.popupRoot);
    if (this.toastTimer !== null) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    this.toastPeer = null;
    clearEl(this.toastRoot);
    this.notesFeeds.clear();
    this.notesScope = 'all';
    this.notesFeeds.set('all', this.newFeed('notes'));
    this.recentChannels = [];
    this.profiles.clear();
    this.profileRequests.clear();
    this.profileMissing.clear();
    this.profileQueue.clear();
    this.npubCache.clear();
    this.dm = {
      convs: new Map(),
      activePeer: null,
      sub: null,
      queue: [],
      seenWraps: new Set(),
      processedRumors: new Set(),
      active: 0,
      loading: false,
      backfillDone: false,
      newDmOpen: false,
      newDmInput: '',
      viewPos: new Map(),
    };
    this.dmReactions?.reset();
    this.dmDuplicateCount = 0;
    this.recipientInboxCache.clear();
    this.inboxRelays = [];
    this.inboxReady = false;
    this.ownDmRelayEvent = null;
    this.inboxLoadPromise = null;
    this.drafts.clear();
    this.inputHistory = [];
    this.commandHistory = [];
    this.historyIndex = -1;
    this.historyStash = '';
    this.composerText = '';
    this.commandBuffer = '';
    this.mentionTokens = [];
    this.replyTo = null;
    this.ac = null;
    this.mode = this.savedMode;
    this.normalPrefix = '';
    this.revealedIds.clear();
    this.deletedPublicReactionIds.clear();
    this.publicStatus.clear();
    this.reactionPending.clear();
    this.publicPendingReactionEvents.clear();
    this.geoReactions.clear();
    this.compactReactions.clear();
    this.seenGeoControlIds.clear();
    this.pendingGeoControls = [];
    this.expandedMessageIds.clear();
    this.closeHomeReactionSubs();
    this.notesRefreshing = false;
  }

  private enterSession(): void {
    if (!this.auth) return;
    this.session++;
    this.sessionStartedAt = nowSec();
    const session = this.session;
    this.hasEntered = true;
    this.resetSessionState();
    // Seed the synthetic "angelNNNN" handle for fresh/generated identities before first paint.
    if (this.auth.defaultName) this.seedDefaultOwnProfile(this.auth.defaultName);
    const pool = new RelayPool();
    this.pool = pool;
    pool.setAuthSigner(this.auth.signer);
    pool.onStatusChange = () => this.onPoolStatus();
    pool.onNotice = (url, message) => this.onRelayNotice(url, message);
    pool.setBaseRelays(this.settings.relays);
    this.view = 'home';
    this.buildShell();
    this.applyVisual();
    this.renderCurrentView();
    this.updateChrome();
    void this.startSessionTasks(session);
    if (this.prefsNotice) {
      const notice = this.prefsNotice;
      this.prefsNotice = undefined;
      this.showToast(notice, 'warn', 6500);
    }
  }

  private async startSessionTasks(session: number): Promise<void> {
    if (!this.auth || !this.pool) return;
    void this.ensureOwnIdentityName(session);
    // DMs work out of the box on the built-in relays; any relay list published in kind 10050 is added later.
    this.inboxRelays = [...this.settings.relays];
    this.inboxReady = true;
    this.applyBaseRelays();
    void this.startGeoGlobalCollector(session);
    this.startDmInbox(session);
    void this.loadOwnInbox(session);
    const restoreGeohash = this.pendingRestoreGeohash;
    this.pendingRestoreGeohash = null;
    if (restoreGeohash) void this.openChannel(restoreGeohash);
    this.ensureProfilesForGeoHistory();
    if (this.view === 'dms') this.renderCurrentView();
    if (this.view === 'home' || this.view === 'channel' || this.view === 'notes') this.renderComposerState();
    if (!restoreGeohash) this.focusComposerForMode();
  }

  private ensureProfilesForGeoHistory(): void {
    const pks = new Set<string>();
    outer: for (const list of this.geoHistory.values()) {
      for (const msg of list) {
        if (!this.blocked.has(msg.pubkey)) pks.add(msg.pubkey);
        if (pks.size >= DEFAULTS.profileBatch * 4) break outer;
      }
    }
    if (pks.size) this.ensureProfiles([...pks]);
  }

  private async loadOwnInbox(session: number): Promise<void> {
    if (!this.pool || !this.auth) return;
    try {
      const raw = await this.pool.query(this.settings.relays, [{ kinds: [KINDS.dmRelays], authors: [this.auth.pubkey], limit: 4 }], 2500);
      if (session !== this.session || !this.auth) return;
      const events: Event[] = [];
      for (const item of raw) {
        const ev = validateEventShape(item.event, { maxContentChars: 64, maxContentBytes: 64, checkFuture: false });
        if (ev && ev.kind === KINDS.dmRelays && ev.pubkey === this.auth.pubkey) events.push(ev);
      }
      const newest = events.sort((a, b) => b.created_at - a.created_at)[0];
      if (!newest) {
        // Advertise an NIP-17 DM inbox list for local keys when none exists, so strict standard
        // clients can deliver (and reply) to this identity.
        await this.publishOwnDmRelayList(session);
        return;
      }
      this.ownDmRelayEvent = newest;
      const relays = [...this.inboxRelays];
      for (const t of newest.tags) {
        if ((t[0] === 'relay' || t[0] === 'r') && typeof t[1] === 'string') {
          const n = normalizeRelayUrl(t[1], false);
          if (n && !relays.includes(n)) relays.push(n);
        }
      }
      if (relays.length !== this.inboxRelays.length) {
        this.inboxRelays = relays;
        this.applyBaseRelays();
        this.startDmInbox(session);
        if (this.view === 'dms') this.renderCurrentView();
      }
    } catch {
      // The default relays already carry DMs.
    }
  }

  private async publishOwnDmRelayList(session: number): Promise<void> {
    if (!this.auth || !this.pool || this.ownDmRelayEvent) return;
    const auth = this.auth;
    if (!(auth.signer instanceof LocalSigner)) return;
    const relays = DM_INBOX_RELAYS.filter((r) => this.settings.relays.includes(r));
    if (!relays.length) return;
    let ev: Event;
    try {
      ev = await auth.signer.signEvent({
        kind: KINDS.dmRelays,
        created_at: nowSec(),
        tags: relays.map((r) => ['relay', r]),
        content: '',
      });
    } catch {
      return;
    }
    if (session !== this.session || this.auth !== auth) return;
    try {
      const res = await this.publishReliableAwait(ev, this.settings.relays, 1);
      if (session !== this.session || this.auth !== auth) return;
      if (res.ok) this.ownDmRelayEvent = ev;
    } catch {
      // Best effort; DMs still arrive on the built-in relays in this session.
    }
  }

  private applyBaseRelays(): void {
    if (!this.pool) return;
    const base = [...this.settings.relays];
    for (const r of this.inboxRelays) if (!base.includes(r)) base.push(r);
    this.pool.setBaseRelays(base);
    this.updateRelayStatus();
  }

  private onPoolStatus(): void {
    this.scheduleRelayStatusUpdate();
  }

  private scheduleRelayStatusUpdate(): void {
    if (this.relayStatusScheduled) return;
    this.relayStatusScheduled = true;
    const run = () => {
      this.relayStatusScheduled = false;
      this.updateRelayStatus();
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else window.setTimeout(run, 16);
  }

  private onRelayNotice(url: string, message: string): void {
    if (!message) return;
    if (this.overlay?.type === 'help') return;
    // Relay notices can be noisy. NIP-42 auth challenges are handled automatically by RelayPool
    // (relays often emit an auth-required NOTICE before our AUTH round-trip completes), so never
    // surface that transient message as an error toast.
    if (/^auth-required/i.test(message)) return;
    if (/auth|pow|blocked|invalid|rate/i.test(message) && this.auth) {
      this.showToast(`${hostOf(url)}: ${truncateEllipsis(message, 110)}`, 'warn', 4200);
    }
  }

  private updateRelayStatus(): void {
    if (!this.refs || !this.pool) return;
    const { connected, total } = this.pool.connectedCount(this.settings.relays);
    let label: string;
    let state: 'online' | 'partial' | 'offline';
    const infos = this.settings.relays.map((u) => this.pool?.getStatus(u)).filter(Boolean) as { url: string; status: string; authenticated: boolean }[];
    const connecting = infos.filter((i) => i.status === 'connecting').length;
    if (total === 0) {
      label = 'no relays';
      state = 'offline';
    } else if (connected === total) {
      label = `${connected}/${total} relays`;
      state = 'online';
    } else if (connected > 0) {
      label = `${connected}/${total} relays`;
      state = 'partial';
    } else if (connecting > 0) {
      label = `connecting · ${connecting}/${total}`;
      state = 'partial';
    } else {
      label = `offline · 0/${total}`;
      state = 'offline';
    }
    const title = infos.map((i) => `${i.url}: ${i.status}${i.authenticated ? ' (authenticated)' : ''}`).join('\n') || 'No relays configured';
    const key = `${state}|${connected}/${total}|${label}|${title}`;
    this.renderOfflineBanner(state, connected, total);
    if (key === this.relayStatusKey) return;
    this.relayStatusKey = key;
    const pill = this.refs.relayStatus;
    clearEl(pill);
    pill.className = `relay-pill status-${state}`;
    pill.append(createEl('span', { class: 'status-dot' }), createEl('span', { class: 'relay-label', text: label }));
    pill.title = title;
    pill.setAttribute('aria-label', `Relays: ${label}`);
  }

  /** Persistent banner when every public relay is unreachable; DMs have their own inbox-relay errors. */
  private renderOfflineBanner(state: 'online' | 'partial' | 'offline', connected: number, total: number): void {
    const bannerRoot = this.refs?.connBannerRoot;
    if (!bannerRoot) return;
    // Keep the banner up while auto-retry / manual retry is connecting; hide as soon as a relay answers.
    const show = total > 0 && connected === 0 && state !== 'online' && this.view !== 'dms';
    if (!show) {
      if (bannerRoot.childElementCount) clearEl(bannerRoot);
      return;
    }
    if (bannerRoot.querySelector('.conn-banner')) return;
    clearEl(bannerRoot);
    const banner = createEl('div', { class: 'conn-banner', role: 'status', attrs: { 'aria-live': 'polite' }, title: `No relay connections (${total} relays)` });
    banner.append(
      createEl('span', { class: 'glyph', text: '!', attrs: { 'aria-hidden': 'true' } }),
      createEl('span', { class: 'conn-banner-text', text: 'Relays unreachable. Retrying; showing loaded notes.' }),
      button('Retry now', {
        class: 'btn tiny conn-banner-retry',
        onClick: () => {
          this.pool?.retryDisconnected();
        },
      }),
    );
    bannerRoot.append(banner);
  }

  private updateModeChip(): void {
    if (!this.refs) return;
    const chip = this.refs.modeChip;
    clearEl(chip);
    const label = this.mode === 'normal' ? (this.normalPrefix ? `NORMAL ${this.normalPrefix}` : 'NORMAL') : this.mode === 'insert' ? 'INSERT' : 'COMMAND';
    chip.className = `mode-chip mode-${this.mode}${this.normalPrefix ? ' has-prefix' : ''}`;
    chip.append(createEl('span', { text: label }));
    chip.setAttribute('aria-label', `Mode: ${label}. ${this.mode === 'normal' ? 'Switch to INSERT.' : 'Switch to NORMAL.'}`);
    chip.setAttribute('aria-pressed', this.mode === 'insert' ? 'true' : 'false');
    chip.title = this.mode === 'normal' ? 'NORMAL: click to enter INSERT.' : this.mode === 'insert' ? 'INSERT: click or Esc returns to NORMAL.' : 'COMMAND: Enter runs, Esc or click cancels.';
  }

  private updateDmBadge(): void {
    let unread = 0;
    for (const c of this.dm.convs.values()) unread += c.unread;
    const text = unread > 99 ? '99+' : String(unread);
    const set = (el?: HTMLElement | null) => {
      if (!el) return;
      el.textContent = text;
      el.hidden = unread === 0;
    };
    set(this.refs?.dmBadge);
  }

  private updateProfileMini(): void {
    if (!this.refs || !this.auth) return;
    const el = this.refs.profileMini;
    clearEl(el);
    const name = this.displayName(this.auth.pubkey);
    const info = createEl('span', { class: 'mini-info' });
    info.append(createEl('span', { class: 'mini-name', text: name }), createEl('span', { class: 'mini-sub', text: `${shortNpub(this.auth.npub)} · ${this.signerLabel()}` }));
    el.append(info);
    el.title = `Open your profile · ${this.auth.npub}`;
    el.setAttribute('aria-label', `Open your profile, ${name}`);
  }

  private signerLabel(): string {
    if (!this.auth) return '';
    if (this.auth.kind === 'generated') return 'random key';
    if (this.auth.kind === 'local') return 'local key';
    if (this.auth.kind === 'nip07') return 'extension';
    return 'remote signer';
  }

  private updateChrome(): void {
    if (!this.refs || !this.auth) return;
    const r = this.refs;
    const { title, sub } = this.chromeInfo();
    r.topTitle.textContent = title;
    r.topSub.textContent = sub;
    const inChannel = this.view === 'channel' && !!this.channelChat;
    r.headerNotes.hidden = !inChannel;
    r.headerUsers.hidden = !inChannel;
    r.topbar.classList.toggle('has-actions', inChannel);
    const isHome = this.view === 'home' || this.view === 'channel';
    const isNotes = this.view === 'notes';
    const isDms = this.view === 'dms';
    r.navHome.classList.toggle('is-active', isHome);
    r.navNotes.classList.toggle('is-active', isNotes);
    r.navDms.classList.toggle('is-active', isDms);
    if (isHome) r.navHome.setAttribute('aria-current', 'page');
    else r.navHome.removeAttribute('aria-current');
    if (isNotes) r.navNotes.setAttribute('aria-current', 'page');
    else r.navNotes.removeAttribute('aria-current');
    if (isDms) r.navDms.setAttribute('aria-current', 'page');
    else r.navDms.removeAttribute('aria-current');
    this.updateDmBadge();
    this.updateProfileMini();
    this.updateRelayStatus();
    this.updateModeChip();
    this.renderComposerState();
    document.title = `${title} · heaven`;
  }

  private onLogoClick(): void {
    // Single click goes Home; three quick clicks still open the hidden panic-wipe confirmation.
    if (this.auth && this.view !== 'home') this.goHome();
    const now = Date.now();
    this.logoClickTimes = this.logoClickTimes.filter((t) => now - t < 1600);
    this.logoClickTimes.push(now);
    if (this.logoClickTimes.length >= 3) {
      this.logoClickTimes = [];
      if (this.auth) this.openOverlay({ type: 'confirm' });
    }
  }

  private buildShell(): void {
    if (!this.auth) return;
    this.runViewCleanups();
    this.runMediaCleanup();
    clearEl(this.root);
    const shell = createEl('div', { class: 'app-shell' });

    const topbar = createEl('header', { class: 'topbar' });
    const logoBtn = createEl('button', {
      class: 'logo-btn',
      type: 'button',
      title: 'heaven (triple-click for panic wipe)',
      attrs: { 'aria-label': 'heaven. Click three times for panic wipe.' },
    });
    logoBtn.append(
      createEl('span', { class: 'logo-prompt', text: '>', attrs: { 'aria-hidden': 'true' } }),
      createEl('span', { class: 'brand-word', text: 'heaven' }),
      createEl('span', { class: 'logo-cursor', text: '_', attrs: { 'aria-hidden': 'true' } }),
    );
    logoBtn.addEventListener('click', () => this.onLogoClick());
    const topTitles = createEl('div', { class: 'top-titles' });
    const topTitle = createEl('h2', { class: 'top-title', text: 'Home' });
    const topSub = createEl('p', { class: 'top-sub', text: '' });
    topTitles.append(topTitle, topSub);
    const profileMini = createEl('button', {
      class: 'profile-mini',
      type: 'button',
      title: 'Open your profile',
      onClick: () => this.auth && this.openProfile(this.auth.pubkey),
    });
    const headerUsers = createEl('button', {
      class: 'top-action',
      type: 'button',
      text: 'users',
      title: 'Active users in this geohash',
      attrs: { 'aria-label': 'Active users in this geohash' },
    }) as HTMLButtonElement;
    headerUsers.hidden = true;
    headerUsers.addEventListener('click', () => {
      if (this.view === 'channel' && this.channelChat) this.openOverlay({ type: 'users', usersGeohash: this.channelChat.geohash });
    });
    const headerNotes = createEl('button', {
      class: 'top-action',
      type: 'button',
      text: 'notes',
      title: 'Notes for this geohash',
      attrs: { 'aria-label': 'Notes for this geohash' },
    }) as HTMLButtonElement;
    headerNotes.hidden = true;
    headerNotes.addEventListener('click', () => {
      if (this.view === 'channel' && this.channelChat) this.openNotes(this.channelChat.geohash);
    });
    const topActions = createEl('div', { class: 'top-actions' }, headerUsers, headerNotes);
    topbar.append(logoBtn, topTitles, topActions, profileMini);

    const connBannerRoot = createEl('div', { class: 'conn-banner-root' });
    const content = createEl('main', { class: 'content', id: 'view-content', attrs: { tabindex: '-1' } });

    const footer = createEl('footer', { class: 'footer', attrs: { 'aria-label': 'Composer and status' } });
    const composerDock = createEl('div', { class: 'composer-dock', attrs: { 'aria-label': 'Composer' } });
    const composerReply = createEl('div', { class: 'composer-reply', hidden: true });
    const composerForm = createEl('form', { class: 'composer-form', attrs: { autocomplete: 'off' } });
    const composerIndicator = createEl('span', {
      class: 'composer-indicator mode-normal',
      role: 'status',
      text: 'NORMAL',
      attrs: { 'aria-label': 'Mode: NORMAL' },
    });
    const composerInput = createEl('input', {
      class: 'composer-input',
      id: 'composer-input',
      type: 'text',
      placeholder: 'Press i to insert',
      attrs: {
        autocomplete: 'off',
        autocapitalize: 'sentences',
        spellcheck: 'false',
        enterkeyhint: 'send',
        'aria-label': 'Message input',
        maxlength: '16000',
      },
    }) as HTMLInputElement;
    const composerSend = createEl('button', {
      class: 'composer-send',
      type: 'submit',
      title: 'Send (Enter)',
      attrs: { 'aria-label': 'Send message' },
    });
    const composerCommand = createEl('button', {
      class: 'composer-command',
      type: 'button',
      title: 'Open command line',
      text: ':',
      attrs: { 'aria-label': 'Open command line' },
    }) as HTMLButtonElement;
    const composerAttach = createEl('button', {
      class: 'composer-attach',
      type: 'button',
      title: 'Send encrypted image file',
      text: 'img',
      attrs: { 'aria-label': 'Attach image file' },
    }) as HTMLButtonElement;
    composerSend.append(createEl('span', { class: 'btn-label', text: 'send' }));
    const imageFileInput = createEl('input', {
      class: 'image-file-input',
      id: 'image-file-input',
      type: 'file',
      hidden: true,
      tabIndex: -1,
      attrs: { accept: 'image/jpeg,image/png,image/webp,image/gif,image/bmp', 'aria-label': 'Choose image file', tabindex: '-1' },
    }) as HTMLInputElement;
    composerForm.append(composerIndicator, composerInput, composerCommand, composerAttach, composerSend, imageFileInput);
    const acPopup = createEl('div', { class: 'ac-popup', role: 'listbox', id: 'ac-popup', hidden: true, attrs: { 'aria-label': 'Suggestions' } });
    composerDock.append(composerReply, composerForm, acPopup);

    const statusBar = createEl('div', { class: 'status-bar' });
    const modeChip = createEl('button', { class: 'mode-chip', type: 'button', title: 'Editor mode', onClick: () => this.onModeChipClick() });
    const footerNav = createEl('nav', { class: 'footer-nav', attrs: { 'aria-label': 'Primary navigation' } });
    const mkNav = (label: string, mark: string, aria: string, onClick: () => void): HTMLButtonElement => {
      const b = createEl('button', { class: 'nav-btn', type: 'button', attrs: { 'aria-label': aria } });
      b.append(createEl('span', { class: 'nav-mark', text: mark, attrs: { 'aria-hidden': 'true' } }), createEl('span', { class: 'btn-label', text: label }));
      b.addEventListener('click', onClick);
      return b;
    };
    const navHome = mkNav('home', '~', 'Home', () => this.goHome());
    const navJoin = mkNav('join', '#', 'Join a geohash channel', () => this.enterCommand('join '));
    const navDms = mkNav('dms', '@', 'Direct messages', () => this.openDms());
    const dmBadge = createEl('span', { class: 'nav-badge', hidden: true });
    navDms.append(dmBadge);
    const navNotes = mkNav('notes', '*', 'Notes from every geohash', () => this.openNotes('all'));
    const navSettings = mkNav('settings', '=', 'Settings', () => this.openSettings());
    const navHelp = mkNav('help', '?', 'Help', () => void this.openHelp());
    footerNav.append(navHome, navJoin, navDms, navNotes, navSettings, navHelp);
    const relayStatus = createEl('span', { class: 'relay-pill', title: 'Relay status' });
    statusBar.append(modeChip, footerNav, relayStatus);
    footer.append(composerDock, statusBar);

    shell.append(topbar, connBannerRoot, content, footer);
    this.root.append(shell);

    this.refs = {
      shell,
      topbar,
      logoBtn,
      topTitle,
      topSub,
      profileMini,
      headerNotes,
      headerUsers,
      relayStatus,
      connBannerRoot,
      content,
      footer,
      composerDock,
      composerReply,
      composerForm,
      composerIndicator,
      composerCommand,
      composerAttach,
      composerInput,
      composerSend,
      imageFileInput,
      acPopup,
      modeChip,
      navHome,
      navNotes,
      navDms,
      navJoin,
      navSettings,
      navHelp,
      dmBadge,
    };

    composerForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      this.onComposerSendClick();
    });
    content.addEventListener('click', (ev) => this.onContentClick(ev));
    content.addEventListener('contextmenu', (ev) => this.onContentContextMenu(ev));
    content.addEventListener('keydown', (ev) => this.onContentKeyDown(ev));
    composerSend.addEventListener('pointerdown', (ev) => ev.preventDefault());
    composerAttach.addEventListener('pointerdown', (ev) => ev.preventDefault());
    composerCommand.addEventListener('click', () => this.onComposerCommandClick());
    composerAttach.addEventListener('click', () => this.onAttachClick());
    imageFileInput.addEventListener('change', () => {
      const file = imageFileInput.files?.[0];
      imageFileInput.value = '';
      if (file) void this.sendImageFile(file);
    });
    composerInput.addEventListener('focus', () => this.onComposerFocus());
    composerInput.addEventListener('blur', () => {
      if (this.suppressComposerBlur) return;
      if (this.composerBlurTimer !== null) window.clearTimeout(this.composerBlurTimer);
      this.composerBlurTimer = window.setTimeout(() => {
        this.composerBlurTimer = null;
        if (document.activeElement === this.refs?.composerInput) return;
        // Navigating between Home/channel/Notes/DMs keeps the selected editor mode.
        if (this.mode === 'insert' && ((this.pointerViewSwitchAt > 0 && performance.now() - this.pointerViewSwitchAt < 1500) || this.isViewSwitchControl(document.activeElement))) return;
        this.onComposerBlur();
      }, 0);
    });
    composerInput.addEventListener('pointerdown', (ev) => {
      if (this.mode === 'normal') ev.preventDefault();
    });
    composerInput.addEventListener('input', () => this.onComposerInput());
    composerInput.addEventListener('keydown', (ev) => this.onComposerKeyDown(ev));
    acPopup.addEventListener('pointerdown', (ev) => ev.preventDefault());
  }

  // ───────────────────────────── composer display & modes ─────────────────────────────

  /** Touch/mobile command entry: focuses the same text input in COMMAND mode so the keyboard opens. */
  private onComposerCommandClick(): void {
    if (!this.auth || !this.refs) return;
    if (this.composerBlurTimer !== null) {
      window.clearTimeout(this.composerBlurTimer);
      this.composerBlurTimer = null;
    }
    if (this.mode === 'command') {
      this.refs.composerInput.focus({ preventScroll: true });
      this.updateAutocomplete();
      return;
    }
    this.enterCommand('');
  }

  private onModeChipClick(): void {
    if (this.composerBlurTimer !== null) {
      window.clearTimeout(this.composerBlurTimer);
      this.composerBlurTimer = null;
    }
    if (this.mode === 'normal') {
      this.focusComposer();
    } else {
      this.exitComposerMode(true);
    }
  }

  private currentComposerTarget(): 'home' | 'channel' | 'notes' | 'dm' | 'none' {
    if (this.view === 'home') return 'home';
    if (this.view === 'channel' && this.channelChat) return 'channel';
    if (this.view === 'notes') return 'notes';
    if (this.view === 'dms' && this.dm.activePeer) return 'dm';
    return 'none';
  }

  private composerSendState(): { ok: true } | { ok: false; reason: string } {
    if (this.view === 'home') return { ok: false, reason: 'Home is read-only · join a channel' };
    if (this.view === 'channel') {
      if (!this.channelChat?.geohash) return { ok: false, reason: 'Join a channel first.' };
      return { ok: true };
    }
    if (this.view === 'notes') return { ok: false, reason: 'Notes is read-only · open a channel' };
    if (this.view === 'dms') {
      if (!this.dm.activePeer) return { ok: false, reason: 'Open a conversation first.' };
      const reason = this.dmSendBlockReason(this.dm.activePeer);
      if (reason) return { ok: false, reason };
      return { ok: true };
    }
    return { ok: false, reason: 'Nothing to send here.' };
  }

  private composerPlaceholder(): string {
    if (this.mode === 'command') return '';
    const state = this.composerSendState();
    if (!state.ok) return 'read-only';
    if (this.view === 'channel' && this.channelChat) return `#${this.channelChat.geohash}`;
    if (this.view === 'dms' && this.dm.activePeer) return `@${this.displayName(this.dm.activePeer)}`;
    return '';
  }

  private renderComposerState(): void {
    const r = this.refs;
    if (!r) return;
    const input = r.composerInput;
    const sendState = this.composerSendState();
    const desired = this.mode === 'command' ? this.commandBuffer : this.composerText;
    if (input.value !== desired) input.value = desired;
    input.readOnly = this.mode === 'normal';
    input.placeholder = this.composerPlaceholder();
    input.setAttribute('aria-label', this.mode === 'command' ? 'Command line' : 'Message input');
    const sendLabel = r.composerSend.querySelector('.btn-label');
    if (sendLabel) sendLabel.textContent = this.mode === 'command' ? 'run' : 'send';
    r.composerSend.disabled = this.mode === 'command' ? false : !sendState.ok;
    r.composerSend.title = this.mode === 'command' ? 'Run command (Enter)' : sendState.ok ? 'Send (Enter)' : 'Read-only';
    const attachDisabled = this.imageUploading || !sendState.ok || this.mode === 'command';
    r.composerAttach.disabled = attachDisabled;
    r.composerAttach.setAttribute('aria-busy', this.imageUploading ? 'true' : 'false');
    r.composerAttach.title = this.imageUploading
      ? 'Uploading image...'
      : this.mode === 'command'
        ? 'Press Esc to leave command mode first'
        : sendState.ok
          ? 'Send encrypted image file'
          : sendState.reason;
    r.imageFileInput.disabled = attachDisabled;
    r.composerCommand.classList.toggle('is-active', this.mode === 'command');
    r.composerCommand.setAttribute('aria-pressed', this.mode === 'command' ? 'true' : 'false');
    r.composerCommand.title = this.mode === 'command' ? 'Command line active' : 'Open command line';
    const modeLabel = this.mode === 'command' ? 'COMMAND' : this.mode === 'insert' ? 'INSERT' : 'NORMAL';
    r.composerIndicator.textContent = this.mode === 'command' ? ':' : '>';
    r.composerIndicator.className = `composer-indicator mode-${this.mode}`;
    r.composerIndicator.setAttribute('aria-label', `Mode: ${modeLabel}`);
    r.composerIndicator.title = this.mode === 'normal' ? 'NORMAL: press i or the mode button to type.' : this.mode === 'insert' ? 'INSERT: Esc returns to NORMAL.' : 'COMMAND: Enter runs, Esc cancels.';
    r.composerDock.dataset.mode = this.mode;
    this.renderReplyPreview();
    this.updateModeChip();
    if (this.ac) this.renderAutocomplete();
  }

  private renderReplyPreview(): void {
    const r = this.refs;
    if (!r) return;
    const box = r.composerReply;
    clearEl(box);
    if (!this.replyTo || this.mode === 'command') {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    const author = this.replyTo.author ?? '';
    const name = author ? this.displayName(author) : 'message';
    const excerpt = this.replyTo.excerpt && !this.isWordFiltered(this.replyTo.excerpt) ? truncateEllipsis(this.replyTo.excerpt, 120) : 'hidden by filter';
    const text = createEl('div', { class: 'reply-preview-text' });
    text.append(
      createEl('span', { class: 'reply-arrow', text: '->' }),
      createEl('span', { class: 'reply-who', text: `@${name}` }),
      createEl('span', { class: 'reply-excerpt', text: `: ${excerpt}` }),
    );
    const cancel = button('cancel', {
      class: 'btn tiny ghost reply-cancel',
      onClick: () => {
        this.replyTo = null;
        this.renderReplyPreview();
        this.focusComposer();
      },
    });
    box.append(text, cancel);
  }

  // ───────────────────────────── views & public feeds ─────────────────────────────

  private activeFeed(): PublicFeed | null {
    if (this.view === 'notes') return this.notesFeed;
    return null;
  }

  private feedIsActive(feed: PublicFeed): boolean {
    return this.activeFeed() === feed;
  }

  private cleanupFeedSubs(feed: PublicFeed): void {
    for (const sub of feed.reactionSubs.splice(0)) {
      try {
        sub.close();
      } catch {
        // ignore
      }
    }
    feed.subscribedReactionTargets.clear();
  }

  private saveNotesScroll(): void {
    const el = this.refs?.content.querySelector<HTMLElement>('.feed-scroll');
    if (el && this.view === 'notes') this.captureFeedScroll(this.notesFeed, el);
  }

  private saveDmViewPos(): void {
    const peer = this.dm.activePeer;
    const el = this.refs?.content.querySelector<HTMLElement>('.dm-thread-scroll');
    if (peer && el) {
      const max = el.scrollHeight - el.clientHeight;
      this.dm.viewPos.set(peer, { atBottom: el.scrollTop >= max - 48, scrollTop: el.scrollTop });
    }
  }

  private draftKey(): string | null {
    if (this.view === 'home') return 'home';
    if (this.view === 'channel' && this.channelChat?.geohash) return `channel:${this.channelChat.geohash}`;
    if (this.view === 'notes') return 'notes';
    if (this.view === 'dms' && this.dm.activePeer) return `dm:${this.dm.activePeer}`;
    if (this.view === 'dms') return 'dm-list';
    return null;
  }

  private saveComposerDraft(): void {
    const key = this.draftKey();
    if (!key) return;
    if (this.composerText || this.mentionTokens.length || this.replyTo) {
      this.drafts.set(key, { text: this.composerText, tokens: this.mentionTokens.map((t) => ({ ...t })), replyTo: this.replyTo ? { ...this.replyTo } : undefined });
    } else {
      this.drafts.delete(key);
    }
  }

  private loadComposerForView(): void {
    const key = this.draftKey();
    const draft = key ? this.drafts.get(key) : undefined;
    this.composerText = draft?.text ?? '';
    this.mentionTokens = draft?.tokens.map((t) => ({ ...t })) ?? [];
    this.replyTo = draft?.replyTo ? { ...draft.replyTo } : null;
    this.historyIndex = -1;
    this.historyStash = '';
    this.ac = null;
    if (this.refs) this.refs.composerInput.value = this.composerText;
  }

  private exitComposerMode(blurInput = false): void {
    this.mode = 'normal';
    this.normalPrefix = '';
    this.ac = null;
    this.hideAutocomplete();
    this.historyIndex = -1;
    this.historyStash = '';
    this.commandBuffer = '';
    this.persistUiState();
    if (blurInput) {
      this.suppressComposerBlur = true;
      this.refs?.composerInput.blur();
      this.suppressComposerBlur = false;
    }
    this.renderComposerState();
  }

  private leaveCurrentView(): void {
    this.navigationTick++;
    if (this.view === 'home') {
      this.closeHomeReactionSubs();
    } else if (this.view === 'notes') {
      this.saveNotesScroll();
      this.stopNotesTimer();
      this.cleanupFeedSubs(this.notesFeed);
    } else if (this.view === 'channel') {
      this.closeChannelChat();
    } else if (this.view === 'dms') {
      this.saveDmViewPos();
      this.dm.newDmOpen = false;
      this.dm.newDmError = undefined;
    }
    this.saveComposerDraft();
    this.ac = null;
    this.hideAutocomplete();
    this.blurComposerSilently();
    this.normalPrefix = '';
  }

  // ── persisted geohash chat history (localStorage, public messages only) ──

  private loadGeoHistory(): void {
    if (this.geoHistoryLoaded) return;
    this.geoHistoryLoaded = true;
    const res = storageGet(this.storage, GEO_CHAT_STORAGE_KEY);
    if (!res.ok || !res.value) return;
    const parsed = safeJsonParse(res.value) as { channels?: Record<string, unknown> } | null;
    if (!parsed || typeof parsed !== 'object' || !parsed.channels || typeof parsed.channels !== 'object') return;
    const now = nowSec();
    let sawChannels = false;
    for (const [rawG, list] of Object.entries(parsed.channels)) {
      sawChannels = true;
      const g = normalizeGeohash(rawG);
      if (!g) continue;
      const pruned = pruneStoredChatMessages(list, now);
      if (pruned.length) this.geoHistory.set(g, pruned);
    }
    // Persist the pruned set right away so expired messages are deleted from storage on boot.
    if (sawChannels) this.persistGeoHistoryNow();
  }

  private flushGeoHistory(): void {
    if (this.geoHistoryTimer !== null) {
      clearTimeout(this.geoHistoryTimer);
      this.geoHistoryTimer = null;
    }
    this.persistGeoHistoryNow();
  }

  private scheduleGeoHistoryPersist(): void {
    if (this.geoHistoryTimer !== null) return;
    this.geoHistoryTimer = window.setTimeout(() => {
      this.geoHistoryTimer = null;
      this.persistGeoHistoryNow();
    }, 800);
  }

  private persistGeoHistoryNow(): void {
    const cutoff = nowSec() - GEO_CHAT_RETENTION_SECS;
    const flat: { geohash: string; msg: StoredChatMessage }[] = [];
    for (const [geohash, list] of this.geoHistory) {
      let cut = 0;
      while (cut < list.length && list[cut]!.created_at < cutoff) cut++;
      if (cut) list.splice(0, cut);
      if (!list.length) {
        this.geoHistory.delete(geohash);
        continue;
      }
      for (const msg of list) flat.push({ geohash, msg });
    }
    flat.sort((a, b) => b.msg.created_at - a.msg.created_at || (a.msg.id < b.msg.id ? -1 : 1));
    const byChannel = new Map<string, StoredChatMessage[]>();
    let count = 0;
    let chars = 0;
    for (const { geohash, msg } of flat) {
      if (count >= 4000) break;
      let list = byChannel.get(geohash);
      if (!list) {
        if (byChannel.size >= 60) continue;
        list = [];
        byChannel.set(geohash, list);
      }
      const size = msg.content.length + 200 + (msg.nickname?.length ?? 0) + (msg.tags ? JSON.stringify(msg.tags).length : 0);
      if (count > 0 && chars + size > 1_200_000) break;
      list.push(msg);
      count++;
      chars += size;
    }
    this.geoHistory.clear();
    const channels: Record<string, StoredChatMessage[]> = {};
    for (const [g, list] of byChannel) {
      list.reverse();
      this.geoHistory.set(g, list);
      channels[g] = list;
    }
    if (!count) {
      storageRemove(this.storage, GEO_CHAT_STORAGE_KEY);
      return;
    }
    const payload = JSON.stringify({ version: 1, channels });
    if (!storageSet(this.storage, GEO_CHAT_STORAGE_KEY, payload)) {
      // Quota exceeded: drop the oldest half of channels and retry once; history is best-effort.
      const keptEntries = [...byChannel.entries()];
      const reduced = keptEntries.slice(0, Math.max(1, Math.ceil(keptEntries.length / 2)));
      const fallback: Record<string, StoredChatMessage[]> = {};
      for (const [g, list] of reduced) fallback[g] = list;
      storageSet(this.storage, GEO_CHAT_STORAGE_KEY, JSON.stringify({ version: 1, channels: fallback }));
    }
  }

  private rememberStoredChat(geohash: string, msg: { id: string; pubkey: string; created_at: number; content: string; nickname?: string; tags?: string[][]; rawEvent?: { tags?: string[][] } }): void {
    if (!geohash || !/^[0-9a-f]{64}$/.test(msg.id) || !msg.content.trim()) return;
    let list = this.geoHistory.get(geohash);
    if (!list) {
      list = [];
      this.geoHistory.set(geohash, list);
    }
    const tags = msg.tags ?? msg.rawEvent?.tags;
    const record: StoredChatMessage = {
      id: msg.id,
      pubkey: msg.pubkey,
      created_at: msg.created_at,
      content: msg.content,
      ...(msg.nickname ? { nickname: msg.nickname } : {}),
      ...(tags?.length ? { tags } : {}),
    };
    const existing = list.findIndex((m) => m.id === msg.id);
    if (existing >= 0) list[existing] = record;
    else list.push(record);
    list = pruneStoredChatMessages(list, nowSec());
    this.geoHistory.set(geohash, list);
    this.resolvePendingGeoControls(msg.id);
    this.scheduleGeoHistoryPersist();
    if (existing < 0) {
      const stored = list.find((m) => m.id === record.id);
      if (stored) this.onHomeStoredMessage(geohash, stored);
    }
  }

  private onHomeStoredMessage(geohash: string, record: StoredChatMessage): void {
    this.onHomeStoredBatch([{ geohash, record }]);
  }

  private onHomeStoredBatch(items: { geohash: string; record: StoredChatMessage }[]): void {
    if (this.view !== 'home') return;
    if (this.homeRefreshTimer !== null) {
      this.homeRefreshDirty = true;
      return;
    }
    const scroll = this.refs?.content.querySelector<HTMLElement>('.home-feed-wrap .feed-scroll');
    if (!scroll) {
      this.scheduleHomeRefresh();
      return;
    }
    const rows = scroll.querySelectorAll<HTMLElement>('.home-msg[data-created-at]');
    const last = rows.length ? rows[rows.length - 1]! : null;
    const lastTs = last ? Number(last.dataset.createdAt ?? 0) : 0;
    const lastId = last?.dataset.messageId ?? '';
    const batchIds = new Set<string>();
    const clean = items.filter(({ record }) => {
      if (this.blocked.has(record.pubkey) || batchIds.has(record.id)) return false;
      if (this.storedMessageHidden(record.content)) return false;
      if (scroll.querySelector(`.home-msg[data-message-id="${CSS.escape(record.id)}"]`)) return false;
      batchIds.add(record.id);
      return true;
    });
    if (!clean.length) {
      this.updateChromeTitleOnly();
      return;
    }
    clean.sort((a, b) => a.record.created_at - b.record.created_at || a.record.id.localeCompare(b.record.id));
    const first = clean[0]!.record;
    if (last && (first.created_at < lastTs || (first.created_at === lastTs && first.id < lastId))) {
      this.scheduleHomeRefresh();
      return;
    }
    const wasAtBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 80;
    const frag = document.createDocumentFragment();
    let prevDay = last?.dataset.day ?? '';
    for (const { geohash, record } of clean) {
      const dtime = displayTime(record.created_at);
      const day = dayKey(dtime);
      if (day !== prevDay) {
        prevDay = day;
        frag.append(createEl('div', { class: 'day-sep', attrs: { role: 'separator' } }, createEl('span', { text: dayLabel(dtime) })));
      }
      const row = this.buildHomeStoredRow(geohash, record);
      if (row) frag.append(row);
    }
    scroll.append(frag);
    this.scheduleHomeReactionSubs(clean.map(({ geohash, record }) => ({ geohash, msg: record })));
    if (scroll.querySelectorAll('.home-msg').length > DEFAULTS.maxMessagesPerView + 30) {
      this.scheduleHomeRefresh();
    } else if (wasAtBottom || !last) {
      scroll.scrollTop = scroll.scrollHeight;
    }
    this.updateChromeTitleOnly();
  }

  private clearStoredChat(geohash: string): void {
    this.geoHistory.delete(geohash);
    this.flushGeoHistory();
  }

  // ── global geohash collector: log every message from every geohash for Home ──

  private async startGeoGlobalCollector(session: number): Promise<void> {
    if (!this.pool || !this.auth) return;
    await ensureGeoRelays();
    if (session !== this.session || !this.pool || !this.auth) return;
    this.geoGlobalSub?.close();
    // Subscribe to the built-in relays plus every geo relay in the bundled directory so
    // recent messages from any geohash (published to that geohash's five closest geo relays)
    // reach Home without having to open the channel first.
    const globalRelays = [...new Set([...this.settings.relays, ...allGeoRelayUrls()])];
    this.geoGlobalSub = this.pool.subscribe(
      globalRelays,
      [{ kinds: [KINDS.ephemeral], since: nowSec() - GEO_CHAT_RETENTION_SECS, limit: DEFAULTS.geoGlobalLimit }],
      {
        onevent: (raw) => {
          if (session !== this.session || !this.auth) return;
          this.ingestGlobalGeohashEvent(raw);
        },
      },
    );
    if (this.geoGlobalTimer !== null) clearInterval(this.geoGlobalTimer);
    // Keep scanning for recent geohash messages from every room, even if a relay stops pushing.
    this.geoGlobalTimer = window.setInterval(() => {
      if (session !== this.session || !this.auth || document.visibilityState === 'hidden') return;
      void this.scanRecentGeohashMessages(session);
    }, DEFAULTS.geoGlobalScanMs);
  }

  private async scanRecentGeohashMessages(session = this.session): Promise<void> {
    if (!this.pool || !this.auth || session !== this.session || this.geoScanInFlight) return;
    this.geoScanInFlight = true;
    try {
      const raw = await this.pool.query(
        this.settings.relays,
        [{ kinds: [KINDS.ephemeral], since: nowSec() - GEO_CHAT_RETENTION_SECS, limit: DEFAULTS.geoGlobalLimit }],
        4200,
      );
      if (session !== this.session || !this.auth) return;
      for (const item of raw) this.ingestGlobalGeohashEvent(item.event);
    } catch {
      // The live global subscription remains active; the next scan retries.
    } finally {
      this.geoScanInFlight = false;
    }
  }

  private ingestGlobalGeohashEvent(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const r = raw as Record<string, unknown>;
    if (r.kind !== KINDS.ephemeral || typeof r.id !== 'string') return;
    if (this.geoGlobalSeen.has(r.id) || this.geoIngestPending.has(r.id)) return;
    if (!/^[0-9a-f]{64}$/.test(r.id)) return;
    if (typeof r.pubkey === 'string' && this.blocked.has(r.pubkey)) return;
    if (typeof r.content !== 'string' || r.content.length > 16_000 || !Array.isArray(r.tags) || r.tags.length > 64) return;
    const tags: string[][] = [];
    for (const t of r.tags) {
      if (!Array.isArray(t) || t.length > 16) return;
      for (const v of t) if (typeof v !== 'string' || v.length > 2048) return;
      tags.push(t as string[]);
    }
    const geohashes = geohashTagsOf(tags);
    if (!geohashes.length) return;
    for (const gh of geohashes) {
      if (this.geoHistory.get(gh)?.some((m) => m.id === r.id)) return;
    }
    const item = { raw, geohash: geohashes[0]! };
    if (this.geoIngestQueue.length >= 2000) {
      // Keep a bounded overflow backlog instead of dropping live messages from geo relays.
      if (this.geoIngestBacklog.size >= 5000) return;
      this.geoIngestPending.add(r.id);
      this.geoIngestBacklog.set(r.id, item);
    } else {
      this.geoIngestPending.add(r.id);
      this.geoIngestQueue.push(item);
    }
    if (this.geoIngestTimer === null) {
      this.geoIngestTimer = window.setTimeout(() => {
        this.geoIngestTimer = null;
        this.pumpGeoIngest();
      }, 0);
    }
  }

  private markGeoGlobalSeen(id: string): void {
    if (this.geoGlobalSeen.size > 20000) {
      let drop = 5000;
      for (const seenId of this.geoGlobalSeen) {
        this.geoGlobalSeen.delete(seenId);
        if (--drop <= 0) break;
      }
    }
    this.geoGlobalSeen.add(id);
  }

  private clearGeoIngest(): void {
    this.geoIngestQueue = [];
    this.geoIngestBacklog.clear();
    this.geoIngestPending.clear();
  }

  /** Time-sliced signature verification/ingestion so relay bursts never block the UI. */
  private pumpGeoIngest(): void {
    if (!this.auth) {
      this.clearGeoIngest();
      return;
    }
    try {
      if (this.geoIngestQueue.length < 500 && this.geoIngestBacklog.size) {
        let move = 2000 - this.geoIngestQueue.length;
        for (const [id, item] of this.geoIngestBacklog) {
          this.geoIngestQueue.push(item);
          this.geoIngestBacklog.delete(id);
          if (--move <= 0) break;
        }
      }
      const batch: ParsedGeohashChatEvent[] = [];
      const deadline = performance.now() + 8;
      while (this.geoIngestQueue.length) {
        if (batch.length && performance.now() >= deadline) break;
        const item = this.geoIngestQueue.shift()!;
        const rid = (item.raw as { id?: unknown }).id;
        if (typeof rid === 'string') this.geoIngestPending.delete(rid);
        if (typeof rid !== 'string' || this.geoGlobalSeen.has(rid)) continue;
        const parsed = parseGeohashChatEvent(item.raw, {
          geohash: item.geohash,
          publicMinBits: this.settings.pow.publicMin,
          blocked: this.blocked,
        });
        if (!parsed || parsed.kind !== 'message') continue;
        batch.push(parsed);
      }
      if (batch.length) {
        this.commitGlobalBatch(batch);
        for (const parsed of batch) this.markGeoGlobalSeen(parsed.id);
      }
    } catch {
      // One malformed batch must never stall the ingest loop or hide later messages.
    } finally {
      if (!this.auth) {
        this.clearGeoIngest();
      } else if (this.geoIngestQueue.length || this.geoIngestBacklog.size) {
        this.geoIngestTimer = window.setTimeout(() => {
          this.geoIngestTimer = null;
          this.pumpGeoIngest();
        }, 0);
      } else if (this.homeRefreshDirty) {
        this.scheduleHomeRefresh();
      }
    }
  }

  private commitGlobalBatch(batch: ParsedGeohashChatEvent[]): void {
    const now = nowSec();
    const cutoff = now - GEO_CHAT_RETENTION_SECS;
    const touched = new Set<string>();
    const homeNew: { geohash: string; record: StoredChatMessage }[] = [];
    const controls: { target: string; emoji: string; pubkey: string; eventId: string }[] = [];
    const profileAuthors = new Set<string>();
    const open = this.channelChat;
    for (const parsed of batch) {
      if (parsed.created_at < cutoff) continue;
      const geohashes = geohashTagsOf(parsed.raw.tags);
      if (open && geohashes.includes(open.geohash)) this.ingestChannelEvent(open, parsed);
      const control = parseReactionControl(parsed.content);
      if (control) {
        controls.push({ ...control, pubkey: parsed.pubkey, eventId: parsed.id });
        continue;
      }
      profileAuthors.add(parsed.pubkey);
      for (const pk of extractMentionPubkeys(parsed.content, parsed.raw.tags)) profileAuthors.add(pk);
      const record: StoredChatMessage = {
        id: parsed.id,
        pubkey: parsed.pubkey,
        created_at: parsed.created_at,
        content: parsed.content,
        ...(parsed.nickname ? { nickname: parsed.nickname } : {}),
        ...(parsed.raw.tags.length ? { tags: parsed.raw.tags } : {}),
      };
      for (const gh of geohashes) {
        let list = this.geoHistory.get(gh);
        if (!list) {
          list = [];
          this.geoHistory.set(gh, list);
        }
        if (list.some((m) => m.id === parsed.id)) continue;
        list.push(record);
        touched.add(gh);
        homeNew.push({ geohash: gh, record });
      }
    }
    if (touched.size) {
      for (const gh of touched) {
        const list = this.geoHistory.get(gh) ?? [];
        const pruned = pruneStoredChatMessages(list, now);
        if (pruned.length) this.geoHistory.set(gh, pruned);
        else this.geoHistory.delete(gh);
      }
      this.scheduleGeoHistoryPersist();
    }
    for (const item of homeNew) this.resolvePendingGeoControls(item.record.id);
    for (const c of controls) this.applyGeoControl(c);
    if (homeNew.length) this.onHomeStoredBatch(homeNew);
    if (profileAuthors.size) this.ensureProfiles([...profileAuthors]);
  }

  private scheduleHomeRefresh(): void {
    if (this.view !== 'home') return;
    this.homeRefreshDirty = true;
    if (this.homeRefreshTimer !== null || this.geoIngestQueue.length || this.geoIngestBacklog.size || this.geoIngestTimer !== null) return;
    this.homeRefreshTimer = window.setTimeout(() => {
      this.homeRefreshTimer = null;
      if (this.view === 'home' && this.auth) {
        if (this.geoIngestQueue.length || this.geoIngestBacklog.size) {
          this.scheduleHomeRefresh();
          return;
        }
        this.homeRefreshDirty = false;
        this.renderHomeFeed();
        this.updateChromeTitleOnly();
      }
    }, 400);
  }

  private allStoredChatMessages(): { geohash: string; msg: StoredChatMessage }[] {
    const cutoff = nowSec() - GEO_CHAT_RETENTION_SECS;
    const out: { geohash: string; msg: StoredChatMessage }[] = [];
    const seen = new Set<string>();
    for (const [geohash, list] of this.geoHistory) {
      for (const msg of list) {
        if (msg.created_at < cutoff || seen.has(msg.id)) continue;
        seen.add(msg.id);
        out.push({ geohash, msg });
      }
    }
    out.sort((a, b) => a.msg.created_at - b.msg.created_at || a.msg.id.localeCompare(b.msg.id));
    return out;
  }

  private storedChatCount(): number {
    const cutoff = nowSec() - GEO_CHAT_RETENTION_SECS;
    const seen = new Set<string>();
    for (const list of this.geoHistory.values()) {
      for (const msg of list) if (msg.created_at >= cutoff) seen.add(msg.id);
    }
    return seen.size;
  }

  private newChannelChat(geohash: string): ChannelChat {
    const chat: ChannelChat = {
      geohash,
      messages: new Map(),
      order: [],
      loading: true,
      loaded: false,
      relays: channelGeoRelays(geohash, this.settings.relays),
      reactions: this.geoReactions,
      reactionTargetSubs: [],
      reactionTargetSubscribed: new Set(),
      pendingReactions: [],
      participants: new Map(),
      ownPubkey: this.auth?.pubkey,
      seenRaw: new Set(),
      atBottom: true,
      newCount: 0,
    };
    const now = nowSec();
    const stored = pruneStoredChatMessages(this.geoHistory.get(geohash) ?? [], now);
    if (stored.length) {
      // Reconstruct roster names + last-seen from stored history before own presence is added.
      for (const m of stored) {
        const msg: ChatMessage = {
          id: m.id,
          pubkey: m.pubkey,
          created_at: m.created_at,
          content: m.content,
          nickname: m.nickname,
          fromMe: m.pubkey === chat.ownPubkey,
          tags: m.tags,
        };
        chat.messages.set(msg.id, msg);
        chat.order.push(msg.id);
        chat.seenRaw.add(msg.id);
        if (m.nickname || !chat.participants.has(m.pubkey)) {
          const prev = chat.participants.get(m.pubkey);
          chat.participants.set(m.pubkey, {
            pubkey: m.pubkey,
            nickname: m.nickname ?? prev?.nickname,
            lastSeen: Math.max(prev?.lastSeen ?? 0, m.created_at),
          });
        }
      }
      this.geoHistory.set(geohash, stored);
      pruneOldest(chat.participants, DEFAULTS.geoParticipantsMax);
    }
    if (chat.ownPubkey) {
      this.recordGeoParticipant(chat, chat.ownPubkey, this.ownBaseName(), now);
    }
    this.ensureProfiles([...chat.participants.keys()]);
    return chat;
  }

  private goHome(): void {
    if (!this.auth) return;
    void this.scanRecentGeohashMessages(this.session);
    if (this.view === 'home') {
      this.renderCurrentView();
      return;
    }
    this.leaveCurrentView();
    this.view = 'home';
    this.loadComposerForView();
    this.renderCurrentView();
    this.updateChrome();
    this.persistUiState();
    this.focusComposerForMode();
  }

  private async notesQuery(scope: string): Promise<{ relays: string[]; filter: Record<string, unknown> }> {
    if (scope === 'all') {
      return { relays: this.settings.relays, filter: { kinds: [KINDS.text], limit: DEFAULTS.homeSampleLimit } };
    }
    await ensureGeoRelays();
    const relays = [...new Set([...closestGeoRelays(scope, DEFAULTS.geoRelayCount), ...this.settings.relays])];
    return { relays, filter: { kinds: [KINDS.text], '#g': [scope], limit: DEFAULTS.geoLimit } };
  }

  private openNotes(rawScope = 'all'): void {
    if (!this.auth) return;
    const scope = rawScope === 'all' ? 'all' : normalizeGeohash(rawScope) ?? 'all';
    if (this.view === 'notes' && this.notesScope === scope) {
      void this.refreshNotes(true);
      return;
    }
    this.leaveCurrentView();
    this.notesScope = scope;
    this.view = 'notes';
    this.loadComposerForView();
    this.renderCurrentView();
    this.updateChrome();
    this.persistUiState();
    this.focusComposerForMode();
    const feed = this.notesFeed;
    if (feed.loaded) {
      this.restoreNotesScrollIfPossible();
      this.startNotesTimer();
      void this.refreshNotes(false);
    } else {
      void this.loadNotes(this.session);
    }
  }

  private async loadNotes(session: number): Promise<void> {
    if (!this.auth || !this.pool) return;
    const scope = this.notesScope;
    const feed = this.notesFeed;
    if (feed.loading) return;
    feed.loading = true;
    feed.error = undefined;
    if (this.view === 'notes' && this.notesScope === scope) {
      this.renderCurrentView();
      this.updateChrome();
    }
    const { relays, filter } = await this.notesQuery(scope);
    const raw = await this.pool.query(relays, [filter], 4200);
    if (session !== this.session || !this.auth || this.notesScope !== scope) return;
    const seenNow = new Set<string>();
    let verified = 0;
    for (const item of raw) {
      const rawEv = item.event as { id?: unknown };
      if (typeof rawEv?.id === 'string') {
        if (seenNow.has(rawEv.id) || feed.seenRaw.has(rawEv.id)) continue;
        seenNow.add(rawEv.id);
      }
      if (++verified % 8 === 0) {
        await yieldToMain();
        if (session !== this.session || !this.auth || this.notesScope !== scope) return;
      }
      const msg = this.publicMsgFromRaw(item.event, true, scope === 'all' ? undefined : scope);
      if (msg && !feed.items.has(msg.id)) {
        feed.seenRaw.add(msg.id);
        feed.items.set(msg.id, msg);
        this.attachPendingPublicReactions(feed, msg);
        this.ensureProfiles([msg.pubkey]);
      }
    }
    if (feed.seenRaw.size > 20_000) {
      let n = 5000;
      for (const id of feed.seenRaw) {
        feed.seenRaw.delete(id);
        if (--n <= 0) break;
      }
    }
    feed.order = [...feed.items.values()].sort(comparePublicMsg).map((m) => m.id);
    if (feed.order.length > DEFAULTS.maxMessagesPerView) {
      const drop = feed.order.splice(0, feed.order.length - DEFAULTS.maxMessagesPerView);
      for (const id of drop) feed.items.delete(id);
    }
    feed.loading = false;
    feed.loaded = true;
    feed.lastRefreshAt = Date.now();
    feed.newCount = 0;
    if (this.view === 'notes' && this.notesScope === scope) {
      this.renderCurrentView();
      this.updateChrome();
    }
    if (this.view === 'notes' && this.notesScope === scope) this.startNotesTimer();
  }

  private async openChannel(rawGeohash: string): Promise<void> {
    if (!this.auth) return;
    const geohash = normalizeGeohash(rawGeohash);
    if (!geohash) {
      this.showToast('Invalid geohash. Use 1-12 characters: 0123456789bcdefghjkmnpqrstuvwxyz.', 'error');
      return;
    }
    await ensureGeoRelays();
    if (!this.auth || !this.pool) return;
    if (this.view === 'channel' && this.channelChat?.geohash === geohash) return;
    this.leaveCurrentView();
    this.view = 'channel';
    const chat = this.newChannelChat(geohash);
    this.channelChat = chat;
    this.recentChannels = [geohash, ...this.recentChannels.filter((g) => g !== geohash)].slice(0, 10);
    this.loadComposerForView();
    this.renderCurrentView();
    this.updateChrome();
    this.persistUiState();
    this.focusComposerForMode();
    void this.startChannelChat(chat);
  }

  private leaveChannel(): void {
    if (this.view !== 'channel') return;
    this.goHome();
  }

  private closeChannelChat(): void {
    const chat = this.channelChat;
    if (!chat) return;
    chat.subscription?.close();
    chat.subscription = undefined;
    chat.reactionSub?.close();
    chat.reactionSub = undefined;
    this.closeChatReactionTargetSubs(chat);
    this.channelChat = null;
    this.flushGeoHistory();
  }

  private recordGeoParticipant(chat: ChannelChat, pubkey: string, nickname: string | undefined, seenAt: number): void {
    const now = nowSec();
    const cutoff = now - 3 * 24 * 60 * 60;
    if (seenAt < cutoff) return;
    const existing = chat.participants.get(pubkey);
    // Replay arrives newest-first: older nicknames may fill an empty slot but never overwrite a newer one.
    const newer = !existing || !existing.nickname || seenAt >= existing.lastSeen;
    const nick = (newer ? normalizeNickname(nickname ?? '') : '') || existing?.nickname;
    const lastSeen = Math.max(existing?.lastSeen ?? 0, seenAt);
    chat.participants.delete(pubkey);
    chat.participants.set(pubkey, { pubkey, nickname: nick, lastSeen } as GeoParticipant);
    if (nick) {
      // Refresh nickname on existing chat messages so mentions/display stay current.
      for (const id of chat.order) {
        const m = chat.messages.get(id);
        if (m && m.pubkey === pubkey && !m.nickname) m.nickname = nick;
      }
    }
    pruneOldest(chat.participants, DEFAULTS.geoParticipantsMax);
  }

  private activeGeoParticipants(chat: ChannelChat): number {
    const cutoff = nowSec() - DEFAULTS.geoParticipantCutoffSecs;
    let n = 0;
    for (const p of chat.participants.values()) {
      if (p.lastSeen >= cutoff && !this.blocked.has(p.pubkey)) n++;
    }
    return n;
  }

  private ingestChannelEvent(chat: ChannelChat, parsed: ParsedGeohashChatEvent): void {
    if (chat.seenRaw.has(parsed.id)) return;
    chat.seenRaw.add(parsed.id);
    if (chat.seenRaw.size > 5000) {
      while (chat.seenRaw.size > 2500) {
        const first = chat.seenRaw.values().next();
        if (first.done) break;
        chat.seenRaw.delete(first.value);
      }
    }
    const seenAt = chat.loading ? displayTime(parsed.created_at) : nowSec();
    this.recordGeoParticipant(chat, parsed.pubkey, parsed.nickname, seenAt);
    if (parsed.kind === 'presence') {
      if (!chat.loading && this.view === 'channel' && this.channelChat === chat) this.updateChromeTitleOnly();
      return;
    }
    const control = parseReactionControl(parsed.content);
    if (control) {
      this.applyChannelReactionControl(chat, { ...control, pubkey: parsed.pubkey, eventId: parsed.id });
      return;
    }
    this.ensureProfiles([parsed.pubkey, ...extractMentionPubkeys(parsed.content, parsed.raw.tags)]);
    const msg: ChatMessage = {
      id: parsed.id,
      pubkey: parsed.pubkey,
      created_at: parsed.created_at,
      content: parsed.content,
      nickname: parsed.nickname ?? chat.participants.get(parsed.pubkey)?.nickname,
      teleported: parsed.teleported,
      fromMe: parsed.pubkey === chat.ownPubkey,
      rawEvent: parsed.raw,
    };
    const added = this.insertChatMessage(chat, msg);
    if (!added) return;
    if (chat.loading) return; // render once after EOSE/history replay
    this.scheduleChatReactionTargets(chat);
    if (this.view === 'channel' && this.channelChat === chat) {
      if (added.atEnd && !added.trimmed) this.appendChatRowLive(chat, msg);
      else this.rerenderChatPreserving(chat);
      this.updateChromeTitleOnly();
    }
  }

  private async startChannelChat(chat: ChannelChat): Promise<void> {
    if (!this.pool || !this.auth) return;
    const session = this.session;
    const geohash = chat.geohash;
    chat.loading = true;
    chat.loaded = false;
    chat.error = undefined;
    let finished = false;
    const finish = (error?: string) => {
      if (finished) return;
      finished = true;
      chat.loading = false;
      chat.loaded = true;
      if (error && chat.messages.size === 0) chat.error = error;
      if (session !== this.session || this.channelChat !== chat) return;
      this.scheduleChatReactionTargets(chat, true);
      if (this.view === 'channel') {
        this.renderCurrentView();
        this.updateChrome();
      }
    };
    if (!chat.relays.length) {
      finish('No geohash relays are available for this channel.');
      return;
    }
    const fallback = window.setTimeout(() => finish(), 3000);
    const sub = this.pool.subscribe(
      chat.relays,
      [
        {
          kinds: [KINDS.ephemeral, KINDS.geohashPresence],
          '#g': [geohash],
          since: nowSec() - DEFAULTS.geoLookbackSecs,
          limit: DEFAULTS.geoLimit,
        },
      ],
      {
        onevent: (raw) => {
          if (session !== this.session || this.channelChat !== chat) return;
          const rid = (raw as { id?: unknown } | null)?.id;
          if (typeof rid === 'string' && chat.seenRaw.has(rid)) return; // skip duplicate relay copies before signature work
          const parsed = parseGeohashChatEvent(raw, {
            geohash,
            publicMinBits: this.settings.pow.publicMin,
            blocked: this.blocked,
          });
          if (parsed) this.ingestChannelEvent(chat, parsed);
        },
        oneose: () => {
          clearTimeout(fallback);
          finish();
        },
        onclosed: (_relay, _sub, message) => {
          if (/auth-required/i.test(message)) return;
          if (!finished) {
            clearTimeout(fallback);
            finish(message ? `Relay closed the channel: ${message}` : 'Relay closed the channel.');
          }
        },
      },
    );
    chat.subscription = sub;
    if (chat.reactionSub) chat.reactionSub.close();
    chat.reactionSub = this.pool.subscribe(
      chat.relays,
      [{ kinds: [KINDS.reaction, KINDS.delete], '#g': [geohash], since: nowSec() - 3 * 24 * 60 * 60, limit: 500 }],
      {
        onevent: (raw) => {
          if (session !== this.session || this.channelChat !== chat) return;
          this.handleChatReactionEvent(chat, raw);
        },
      },
    );
  }

  private restartChannelChat(chat: ChannelChat, clear: boolean): void {
    chat.subscription?.close();
    chat.subscription = undefined;
    chat.reactionSub?.close();
    chat.reactionSub = undefined;
    this.closeChatReactionTargetSubs(chat);
    if (clear) {
      for (const id of chat.messages.keys()) chat.reactions.delete(id);
      chat.messages.clear();
      chat.order = [];
      chat.pendingReactions = [];
      chat.participants.clear();
      chat.seenRaw.clear();
      chat.newCount = 0;
      chat.error = undefined;
      this.clearStoredChat(chat.geohash);
      if (chat.ownPubkey) this.recordGeoParticipant(chat, chat.ownPubkey, this.ownBaseName(), nowSec());
    }
    chat.loading = true;
    chat.loaded = false;
    if (this.view === 'channel' && this.channelChat === chat) {
      this.renderCurrentView();
      this.updateChrome();
    }
    void this.startChannelChat(chat);
  }

  private renderCurrentView(): void {
    if (!this.refs) return;
    if (this.view === 'home') {
      this.renderHomeFeed();
    } else if (this.view === 'channel' && this.channelChat) {
      this.renderChatView(this.channelChat, { restore: false });
    } else if (this.view === 'notes') {
      this.renderFeedView(this.notesFeed, { restore: true });
    } else if (this.view === 'dms') {
      this.renderDmsView();
    }
    this.renderComposerState();
  }

  private emptyReactions(): PublicMessage['reactions'] {
    return { byContent: new Map(), eventIds: new Set() };
  }

  private publicMsgFromRaw(raw: unknown, requireGeohash: boolean, channel: string | undefined): PublicMessage | null {
    if (!raw || typeof raw !== 'object') return null;
    const r = raw as Record<string, unknown>;
    if (typeof r.pubkey === 'string' && this.isBlocked(r.pubkey)) return null;
    // Cheap PoW threshold check before expensive signature verification.
    if (this.settings.pow.publicMin > 0) {
      if (typeof r.id !== 'string' || !Array.isArray(r.tags) || !r.tags.every((t) => Array.isArray(t))) return null;
      if (!passesPowThreshold({ id: r.id, tags: r.tags as string[][] }, this.settings.pow.publicMin)) return null;
    }
    const ev = validateEventShape(raw, {
      maxContentChars: DEFAULTS.maxPublicContent,
      maxContentBytes: DEFAULTS.maxPublicContentBytes,
    });
    if (!ev || ev.kind !== KINDS.text) return null;
    if (!passesPowThreshold(ev, this.settings.pow.publicMin)) return null;
    const gs = geohashesOf(ev.tags);
    if (requireGeohash && !gs.length) return null;
    if (channel && !gs.includes(channel)) return null;
    const reply = extractReplyRef(ev.tags);
    return {
      id: ev.id,
      pubkey: ev.pubkey,
      created_at: ev.created_at,
      content: ev.content,
      tags: ev.tags,
      geohashes: gs,
      nickname: nicknameFromTags(ev.tags),
      replyTo: reply.eId ? { id: reply.eId } : undefined,
      reactions: this.emptyReactions(),
      url: '',
      rawEvent: ev,
    };
  }

  /** Insert into sorted order. Returns insertion info; caller handles DOM/perf. */
  private insertPublicMessage(feed: PublicFeed, msg: PublicMessage): { atEnd: boolean; trimmed: boolean } | null {
    if (feed.items.has(msg.id)) return null;
    feed.items.set(msg.id, msg);
    const keyTime = displayTime(msg.created_at);
    let idx = feed.order.length;
    for (let i = feed.order.length - 1; i >= 0; i--) {
      const other = feed.items.get(feed.order[i]!);
      if (!other) continue;
      const ot = displayTime(other.created_at);
      if (ot < keyTime || (ot === keyTime && other.id < msg.id)) {
        idx = i + 1;
        break;
      }
      idx = i;
    }
    feed.order.splice(idx, 0, msg.id);
    let trimmed = false;
    if (feed.order.length > DEFAULTS.maxMessagesPerView) {
      const drop = feed.order.splice(0, feed.order.length - DEFAULTS.maxMessagesPerView);
      for (const id of drop) feed.items.delete(id);
      trimmed = true;
    }
    this.attachPendingPublicReactions(feed, msg);
    this.ensureProfiles([msg.pubkey, ...extractMentionPubkeys(msg.content, msg.tags)]);
    this.ensureReactionSubs(feed);
    return { atEnd: idx === feed.order.length - 1, trimmed };
  }

  private startNotesTimer(): void {
    this.stopNotesTimer();
    if (!this.auth) return;
    this.notesRefreshTimer = window.setInterval(() => {
      if (this.view === 'notes' && document.visibilityState === 'visible') void this.refreshNotes(false);
    }, DEFAULTS.homeRefreshMs);
  }

  private stopNotesTimer(): void {
    if (this.notesRefreshTimer !== null) {
      clearInterval(this.notesRefreshTimer);
      this.notesRefreshTimer = null;
    }
  }

  private async refreshNotes(manual: boolean): Promise<void> {
    if (!this.auth || !this.pool || this.notesRefreshing) return;
    if (this.view !== 'notes' && !manual) return;
    const session = this.session;
    const scope = this.notesScope;
    const feed = this.notesFeed;
    this.notesRefreshing = true;
    try {
      const { relays, filter } = await this.notesQuery(scope);
      const raw = await this.pool.query(relays, [filter], 4200);
      if (session !== this.session || !this.auth || this.notesScope !== scope) return;
      const fresh: PublicMessage[] = [];
      const seenNow = new Set<string>();
      let verified = 0;
      for (const item of raw) {
        const rawEv = item.event as { id?: unknown };
        if (typeof rawEv?.id === 'string') {
          if (seenNow.has(rawEv.id) || feed.seenRaw.has(rawEv.id)) continue;
          seenNow.add(rawEv.id);
        }
        if (++verified % 8 === 0) {
          await yieldToMain();
          if (session !== this.session || !this.auth || this.notesScope !== scope) return;
        }
        const msg = this.publicMsgFromRaw(item.event, true, scope === 'all' ? undefined : scope);
        if (msg && !feed.items.has(msg.id)) {
          feed.seenRaw.add(msg.id);
          feed.items.set(msg.id, msg);
          this.attachPendingPublicReactions(feed, msg);
          this.ensureProfiles([msg.pubkey]);
          fresh.push(msg);
        }
      }
      feed.lastRefreshAt = Date.now();
      if (fresh.length) {
        feed.order = [...feed.items.values()].sort(comparePublicMsg).map((m) => m.id);
        if (feed.order.length > DEFAULTS.maxMessagesPerView) {
          const drop = feed.order.splice(0, feed.order.length - DEFAULTS.maxMessagesPerView);
          for (const id of drop) feed.items.delete(id);
        }
        if (this.view === 'notes' && this.notesScope === scope) {
          const el = this.refs?.content.querySelector<HTMLElement>('.feed-scroll');
          if (el) this.captureFeedScroll(feed, el);
          if (!feed.atBottom) feed.newCount += fresh.length;
          this.renderFeedView(feed, { restore: true });
          this.updateChromeTitleOnly();
        }
      } else if (manual && this.view === 'notes' && this.notesScope === scope) {
        this.showToast('Notes are up to date.', 'info', 2200);
      }
      const conn = this.pool.connectedCount(this.settings.relays);
      if (conn.total > 0 && conn.connected === 0) {
        feed.refreshError = 'Relays unreachable; showing the last loaded notes.';
      } else {
        feed.refreshError = undefined;
      }
      if (manual && this.view === 'notes' && this.notesScope === scope) {
        renderRefreshError(this.refs?.content ?? null, feed.refreshError);
      }
    } catch {
      if (session === this.session && manual) this.showToast('Could not refresh notes.', 'error');
    } finally {
      this.notesRefreshing = false;
    }
  }

  private chromeInfo(): { title: string; sub: string } {
    if (this.view === 'home') {
      const n = this.storedChatCount();
      return { title: 'Home', sub: n ? `${n} message${n === 1 ? '' : 's'}` : '' };
    }
    if (this.view === 'channel' && this.channelChat) {
      const chat = this.channelChat;
      if (chat.loading) return { title: `#${chat.geohash}`, sub: 'connecting' };
      const here = this.activeGeoParticipants(chat);
      return { title: `#${chat.geohash}`, sub: `${here} here` };
    }
    if (this.view === 'notes') {
      const n = this.notesFeed.items.size;
      const label = this.notesFeed.loading ? 'loading' : `${n} note${n === 1 ? '' : 's'}`;
      return { title: 'Notes', sub: this.notesScope === 'all' ? `${label} · all geohashes` : `#${this.notesScope} · ${label}` };
    }
    if (this.view === 'dms') {
      if (this.dm.activePeer) return { title: `@${this.displayName(this.dm.activePeer)}`, sub: 'NIP-17' };
      return { title: 'Direct messages', sub: 'NIP-17' };
    }
    return { title: 'Home', sub: '' };
  }

  private updateChromeTitleOnly(): void {
    const r = this.refs;
    if (!r || !this.auth) return;
    const { title, sub } = this.chromeInfo();
    r.topTitle.textContent = title;
    r.topSub.textContent = sub;
    document.title = `${title} · heaven`;
  }

  private canLoadOlder(feed: PublicFeed): boolean {
    return feed.loaded && !feed.loading && !feed.loadingOlder && !feed.olderExhausted && feed.items.size > 0 && feed.items.size < DEFAULTS.maxMessagesPerView;
  }

  private async loadOlder(feed: PublicFeed): Promise<void> {
    if (!this.pool || !this.canLoadOlder(feed)) return;
    const session = this.session;
    const oldestMsg = (feed.order.map((id) => feed.items.get(id)).filter(Boolean) as PublicMessage[]).sort(comparePublicMsg)[0];
    if (!oldestMsg) return;
    feed.loadingOlder = true;
    feed.olderError = undefined;
    if (this.feedIsActive(feed)) {
      const el = this.refs?.content.querySelector<HTMLElement>('.feed-scroll');
      if (el) this.captureFeedScroll(feed, el);
      this.renderFeedView(feed, { restore: true });
    }
    const scope = this.notesScope;
    const { relays, filter: baseFilter } = await this.notesQuery(scope);
    const filter: Record<string, unknown> = { ...baseFilter, until: oldestMsg.created_at - 1 };
    try {
      const raw = await this.pool.query(relays, [filter], 4500);
      if (session !== this.session || this.notesScope !== scope) return;
      const candidates: PublicMessage[] = [];
      const seenOlder = new Set<string>();
      let checkedOlder = 0;
      for (const item of raw) {
        const rawEv = item.event as { id?: unknown };
        if (typeof rawEv?.id === 'string') {
          if (seenOlder.has(rawEv.id)) continue;
          seenOlder.add(rawEv.id);
        }
        if (++checkedOlder % 8 === 0) {
          await yieldToMain();
          if (session !== this.session) return;
        }
        const msg = this.publicMsgFromRaw(item.event, true, scope === 'all' ? undefined : scope);
        if (msg && !feed.items.has(msg.id)) candidates.push(msg);
      }
      candidates.sort((a, b) => comparePublicMsg(b, a)); // newest of the older page first
      const room = DEFAULTS.maxMessagesPerView - feed.items.size;
      for (const msg of candidates.slice(0, room)) {
        feed.items.set(msg.id, msg);
        feed.order.push(msg.id);
        this.attachPendingPublicReactions(feed, msg);
        this.ensureProfiles([msg.pubkey]);
      }
      feed.order = [...feed.items.values()].sort(comparePublicMsg).map((m) => m.id);
      if (!candidates.length) feed.olderExhausted = true;
      if (feed.items.size >= DEFAULTS.maxMessagesPerView) feed.olderExhausted = true;
    } catch {
      feed.olderError = 'Could not load older notes. Check your connection and try again.';
    } finally {
      feed.loadingOlder = false;
      if (session === this.session && this.feedIsActive(feed)) {
        this.renderFeedView(feed, { restore: true });
        this.updateChromeTitleOnly();
        this.ensureReactionSubs(feed);
      }
    }
  }

  private clearActiveFeed(): void {
    if (this.view !== 'notes') return;
    this.cleanupFeedSubs(this.notesFeed);
    this.notesFeed.items.clear();
    this.notesFeed.order = [];
    this.notesFeed.loaded = false;
    this.notesFeed.loading = false;
    this.notesFeed.newCount = 0;
    this.notesFeed.anchorId = undefined;
    this.notesFeed.anchorTime = undefined;
    this.notesFeed.scrollRatio = undefined;
    this.notesFeed.olderExhausted = false;
    this.notesFeed.olderError = undefined;
    this.notesFeed.refreshError = undefined;
    this.notesFeed.atBottom = true;
    this.notesFeed.seenRaw.clear();
    void this.loadNotes(this.session);
  }

  private captureFeedScroll(feed: PublicFeed, el: HTMLElement): void {
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    const atBottom = el.scrollTop >= max - 48;
    feed.atBottom = atBottom;
    feed.scrollTop = el.scrollTop;
    feed.scrollRatio = max > 0 ? el.scrollTop / max : 0;
    if (atBottom) {
      const lastId = feed.order[feed.order.length - 1];
      const last = lastId ? feed.items.get(lastId) : undefined;
      feed.anchorId = lastId;
      feed.anchorTime = last?.created_at;
      feed.anchorOffset = 0;
      return;
    }
    const rows = el.querySelectorAll<HTMLElement>('.msg[data-message-id]');
    for (const row of rows) {
      if (row.offsetTop + row.offsetHeight > el.scrollTop + 4) {
        feed.anchorId = row.dataset.messageId;
        feed.anchorTime = Number(row.dataset.createdAt ?? 0);
        feed.anchorOffset = el.scrollTop - row.offsetTop;
        return;
      }
    }
  }

  private restoreFeedScroll(feed: PublicFeed, el: HTMLElement): void {
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    if (feed.atBottom || !feed.anchorId) {
      el.scrollTop = el.scrollHeight;
      return;
    }
    const row = el.querySelector<HTMLElement>(`.msg[data-message-id="${CSS.escape(feed.anchorId)}"]`);
    if (row) {
      el.scrollTop = clamp(row.offsetTop + (feed.anchorOffset ?? 0), 0, max);
    } else if (feed.anchorTime) {
      const rows = Array.from(el.querySelectorAll<HTMLElement>('.msg[data-message-id]'));
      let best: HTMLElement | null = null;
      let bestDelta = Infinity;
      for (const r of rows) {
        const delta = Math.abs(Number(r.dataset.createdAt ?? 0) - feed.anchorTime);
        if (delta < bestDelta) {
          bestDelta = delta;
          best = r;
        }
      }
      el.scrollTop = best ? clamp(best.offsetTop - 8, 0, max) : clamp((feed.scrollRatio ?? 0) * max, 0, max);
    } else {
      el.scrollTop = clamp((feed.scrollRatio ?? 0) * max, 0, max);
    }
  }

  private restoreNotesScrollIfPossible(): void {
    const el = this.refs?.content.querySelector<HTMLElement>('.feed-scroll');
    if (el) this.restoreFeedScroll(this.notesFeed, el);
  }

  private rerenderFeedPreserving(feed: PublicFeed): void {
    const active = this.feedIsActive(feed);
    const el = active ? this.refs?.content.querySelector<HTMLElement>('.feed-scroll') : null;
    if (active && el) this.captureFeedScroll(feed, el);
    if (active) {
      this.renderFeedView(feed, { restore: true });
      this.updateChromeTitleOnly();
    }
  }

  private updateNewPill(feed: PublicFeed): void {
    if (!this.feedIsActive(feed)) return;
    const wrap = this.refs?.content.querySelector<HTMLElement>('.feed-wrap');
    if (!wrap) return;
    let pill = wrap.querySelector<HTMLElement>('.new-pill');
    const show = feed.newCount > 0 && !feed.atBottom && !feed.loading;
    if (!show) {
      if (pill) pill.remove();
      return;
    }
    if (!pill) {
      pill = createEl('button', { class: 'new-pill', type: 'button' });
      pill.addEventListener('click', () => {
        const el = wrap.querySelector<HTMLElement>('.feed-scroll');
        if (el) el.scrollTo({ top: el.scrollHeight, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
        feed.newCount = 0;
        feed.atBottom = true;
        this.updateNewPill(feed);
      });
      wrap.append(pill);
    }
    pill.textContent = `${feed.newCount} new message${feed.newCount === 1 ? '' : 's'}`;
  }

  private appendPublicRowLive(feed: PublicFeed, msg: PublicMessage): void {
    const el = this.refs?.content.querySelector<HTMLElement>('.feed-scroll');
    if (!el) return;
    const row = this.buildPublicRow(msg, feed);
    if (!row) return;
    const lastRow = el.querySelector<HTMLElement>('.msg[data-message-id]');
    const rows = el.querySelectorAll<HTMLElement>('.msg[data-message-id]');
    const prev = rows.length ? rows[rows.length - 1]! : null;
    void lastRow;
    const prevDay = prev?.dataset.day;
    if (prevDay !== dayKey(displayTime(msg.created_at))) {
      el.append(createEl('div', { class: 'day-sep', attrs: { role: 'separator' } }, createEl('span', { text: dayLabel(displayTime(msg.created_at)) })));
    }
    el.append(row);
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
    if (feed.atBottom || atBottom) {
      el.scrollTop = el.scrollHeight;
      feed.atBottom = true;
      feed.newCount = 0;
    } else {
      feed.newCount += 1;
    }
    this.updateNewPill(feed);
  }

  private renderFeedView(feed: PublicFeed, opts: { restore?: boolean } = {}): void {
    if (!this.refs) return;
    this.runViewCleanups();
    this.runMediaCleanup();
    const content = this.refs.content;
    clearEl(content);
    const wrap = createEl('div', { class: 'feed-wrap' });
    const scroll = createEl('div', { class: 'feed-scroll', role: 'log', attrs: { 'aria-label': 'Geohash notes', 'aria-live': 'off' } });
    wrap.append(scroll);
    content.append(wrap);

    if (feed.loading && feed.items.size === 0) {
      scroll.append(this.buildFeedSkeleton(feed));
    } else if (feed.items.size === 0) {
      scroll.append(this.buildEmptyFeed(feed));
    } else {
      if (feed.refreshError) {
        const banner = createEl('div', { class: 'feed-banner', role: 'status' });
        banner.append(icon('info', 14), createEl('span', { text: feed.refreshError }));
        scroll.append(banner);
      }
      if (this.canLoadOlder(feed) || feed.loadingOlder || feed.olderError) {
        const top = createEl('div', { class: 'feed-top' });
        if (feed.loadingOlder) {
          const b = createEl('button', { class: 'load-older', type: 'button', disabled: true });
          b.append(createEl('span', { class: 'spinner tiny', attrs: { 'aria-hidden': 'true' } }), createEl('span', { text: 'Loading...' }));
          top.append(b);
        } else if (feed.olderError) {
          const b = createEl('button', { class: 'load-older is-error', type: 'button' });
          b.append(icon('retry', 13), createEl('span', { text: 'Load failed; retry' }));
          b.addEventListener('click', () => void this.loadOlder(feed));
          top.append(b);
        } else {
          const b = createEl('button', { class: 'load-older', type: 'button' });
          b.append(icon('chevron', 13), createEl('span', { text: 'Load older' }));
          b.addEventListener('click', () => void this.loadOlder(feed));
          top.append(b);
        }
        scroll.append(top);
      }
      // Append rows in small chunks so a full 250-note window never blocks a click or keypress.
      let prevDay = '';
      let chunkTimer: number | null = null;
      const appendRows = (ids: string[]): void => {
        const frag = document.createDocumentFragment();
        for (const id of ids) {
          const msg = feed.items.get(id);
          if (!msg) continue;
          if (this.blocked.has(msg.pubkey)) continue;
          const row = this.buildPublicRow(msg, feed);
          if (!row) continue;
          const day = dayKey(displayTime(msg.created_at));
          if (day !== prevDay) {
            prevDay = day;
            frag.append(createEl('div', { class: 'day-sep', attrs: { role: 'separator' } }, createEl('span', { text: dayLabel(displayTime(msg.created_at)) })));
          }
          frag.append(row);
        }
        scroll.append(frag);
      };
      const ids = [...feed.order];
      appendRows(ids.slice(0, 60));
      let cursor = 60;
      const pump = (): void => {
        if (cursor >= ids.length) return;
        chunkTimer = window.setTimeout(() => {
          chunkTimer = null;
          if (!this.feedIsActive(feed) || !scroll.isConnected) return;
          appendRows(ids.slice(cursor, cursor + 60));
          cursor += 60;
          if (feed.atBottom) scroll.scrollTop = scroll.scrollHeight;
          else if (opts.restore) this.restoreFeedScroll(feed, scroll);
          pump();
        }, 0);
      };
      const cleanupChunks = () => {
        if (chunkTimer !== null) {
          window.clearTimeout(chunkTimer);
          chunkTimer = null;
        }
      };
      pump();
      this.viewCleanups.push(cleanupChunks);
    }

    let raf = 0;
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const max = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
        const atBottom = scroll.scrollTop >= max - 48;
        feed.atBottom = atBottom;
        if (atBottom && feed.newCount > 0) {
          feed.newCount = 0;
          this.updateNewPill(feed);
        }
      });
    };
    scroll.addEventListener('scroll', onScroll, { passive: true });
    this.viewCleanups.push(() => {
      scroll.removeEventListener('scroll', onScroll);
      if (raf) cancelAnimationFrame(raf);
    });

    if (opts.restore) this.restoreFeedScroll(feed, scroll);
    else {
      feed.atBottom = true;
      scroll.scrollTop = scroll.scrollHeight;
    }
    this.updateNewPill(feed);
    if (feed.loaded) {
      this.ensureReactionSubs(feed);
    }
  }

  private buildFeedSkeleton(_feed: PublicFeed): HTMLElement {
    const box = createEl('div', { class: 'feed-skeleton', attrs: { 'aria-label': 'Loading geohash notes', role: 'status' } });
    for (let i = 0; i < 4; i++) {
      const row = createEl('div', { class: 'skeleton-row' });
      row.append(createEl('span', { class: 'sk sk-time' }), createEl('div', { class: 'sk-body' }, createEl('span', { class: 'sk sk-name' }), createEl('span', { class: 'sk sk-line' }), createEl('span', { class: 'sk sk-line short' })));
      box.append(row);
    }
    box.append(createEl('span', { class: 'sr-only', text: 'Loading messages...' }));
    return box;
  }

  private buildEmptyFeed(feed: PublicFeed): HTMLElement {
    const box = createEl('div', { class: 'empty-state' });
    const art = createEl('div', { class: 'empty-mark', attrs: { 'aria-hidden': 'true' } });
    art.append(icon('file', 26));
    box.append(art);
    box.append(
      createEl('h3', { text: feed.error ? 'Notes could not be loaded' : 'No recent notes' }),
      createEl('p', { text: feed.error ?? 'No geohash notes found.' }),
    );
    const actions = createEl('div', { class: 'empty-actions' });
    actions.append(
      button('refresh', {
        class: 'btn primary',
        icon: icon('retry', 15),
        onClick: () => {
          if (!feed.loaded) void this.loadNotes(this.session);
          else void this.refreshNotes(true);
        },
      }),
      button('open channels', { class: 'btn ghost', onClick: () => this.goHome() }),
    );
    box.append(actions);
    return box;
  }

  private messageAria(base: string, createdAt: number): string {
    return this.settings.hideTimestamps ? base : `${base}, ${formatFullTime(createdAt)}`;
  }

  private refreshMessageAriaLabels(): void {
    document.querySelectorAll<HTMLElement>('.msg[data-aria-base]').forEach((el) => {
      const base = el.dataset.ariaBase ?? '';
      const createdAt = Number(el.dataset.createdAt ?? 0);
      el.setAttribute('aria-label', createdAt > 0 ? this.messageAria(base, createdAt) : base);
    });
  }

  // ───────────────────────────── home (all logged geohash chat messages) ─────────────────────────────

  private homeMessageName(nickname: string | undefined, pubkey: string): string {
    let base = normalizeNickname(nickname ?? '');
    if (!base) {
      const p = this.profiles.get(pubkey);
      base = normalizeNickname(p?.display_name || p?.name || '');
    }
    if (base && this.isWordFiltered(base)) base = '';
    return geohashDisplayName(base, pubkey);
  }

  private buildHomeStoredRow(geohash: string, stored: StoredChatMessage): HTMLElement | null {
    const quoted = parseQuotedReply(stored.content);
    const bodyText = quoted ? quoted.body : stored.content;
    if (this.shouldHideFilteredMessage(bodyText)) return null;
    const color = userColorIndex(stored.pubkey);
    const dtime = displayTime(stored.created_at);
    const action = this.isActionContent(bodyText);
    const own = stored.pubkey === this.auth?.pubkey;
    const display = this.homeMessageName(stored.nickname, stored.pubkey);
    const fullTime = formatFullTime(stored.created_at);
    const ariaBase = `Message from ${display} in #${geohash}`;
    const row = createEl('article', {
      class: `msg home-msg u${color}${own ? ' own' : ''}${action ? ' action-line' : ''}`,
      attrs: { 'aria-label': this.messageAria(ariaBase, stored.created_at) },
      dataset: { messageId: stored.id, author: stored.pubkey, geohash, createdAt: String(stored.created_at), day: dayKey(dtime), scope: 'home', ariaBase },
    });
    const body = createEl('div', { class: 'msg-body' });
    if (quoted) body.append(this.buildQuotedReplyEl(quoted));
    const flow = createEl('div', { class: 'msg-flow' });
    flow.append(
      createEl('button', {
        class: 'origin-badge',
        type: 'button',
        text: `#${geohash}`,
        title: `Open #${geohash}`,
        attrs: { 'aria-label': `Open geohash channel ${geohash}` },
        dataset: { action: 'open-geohash', geohash },
      }),
    );
    if (!action) {
      flow.append(
        createEl('button', {
          class: 'nick',
          type: 'button',
          text: display,
          title: `Open profile · ${this.npubFor(stored.pubkey)}`,
          attrs: { 'aria-label': `Open profile for ${display}` },
          dataset: { action: 'profile', pubkey: stored.pubkey },
        }),
      );
    }
    const markerOnly = isStandaloneMediaMarker(bodyText);
    const filtered = !markerOnly && this.isWordFiltered(bodyText) && !this.revealedIds.has(stored.id);
    if (!markerOnly) {
      if (filtered) {
        const textEl = createEl('span', { class: 'msg-text' });
        textEl.append(this.buildFilteredContent(stored.id));
        flow.append(textEl);
      } else {
        this.appendMessageText(flow, bodyText, display, stored.id);
      }
    }
    const time = document.createElement('time');
    time.className = 'msg-time';
    time.dateTime = new Date(stored.created_at * 1000).toISOString();
    time.title = fullTime;
    time.textContent = formatStamp(dtime);
    flow.append(time);
    body.append(flow);
    const reactions = createEl('div', { class: 'reactions-row', dataset: { reactionsFor: stored.id } });
    this.fillReactionsRow(reactions, this.geoReactions.get(stored.id) ?? this.emptyReactions(), stored.id, 'home');
    body.append(reactions);
    if (!filtered) {
      const media = this.buildMediaSection(extractMedia(bodyText, stored.tags ?? []), stored.id);
      if (media) body.append(media);
    }
    row.append(body);
    return row;
  }

  private renderHomeFeed(): void {
    if (!this.refs) return;
    if (this.homeRefreshTimer !== null) {
      clearTimeout(this.homeRefreshTimer);
      this.homeRefreshTimer = null;
    }
    const prev = this.view === 'home' ? this.refs.content.querySelector<HTMLElement>('.home-feed-wrap .feed-scroll') : null;
    const prevAtBottom = prev ? prev.scrollHeight - prev.scrollTop - prev.clientHeight < 80 : true;
    const prevTop = prev ? prev.scrollTop : 0;
    this.runViewCleanups();
    this.runMediaCleanup();
    const content = this.refs.content;
    clearEl(content);
    const wrap = createEl('div', { class: 'feed-wrap home-feed-wrap' });
    const scroll = createEl('div', { class: 'feed-scroll', role: 'log', attrs: { 'aria-label': 'All geohash messages', 'aria-live': 'off' } });
    wrap.append(scroll);
    content.append(wrap);
    this.homeRefreshDirty = false;
    const items = this.allStoredChatMessages()
      .filter((item) => !this.blocked.has(item.msg.pubkey) && !this.storedMessageHidden(item.msg.content))
      .slice(-DEFAULTS.maxMessagesPerView);
    if (items.length) {
      // Render every logged message synchronously so live updates never restart a partial chunk.
      const frag = document.createDocumentFragment();
      let prevDay = '';
      for (const item of items) {
        const row = this.buildHomeStoredRow(item.geohash, item.msg);
        if (!row) continue;
        const dtime = displayTime(item.msg.created_at);
        const day = dayKey(dtime);
        if (day !== prevDay) {
          prevDay = day;
          frag.append(createEl('div', { class: 'day-sep', attrs: { role: 'separator' } }, createEl('span', { text: dayLabel(dtime) })));
        }
        frag.append(row);
      }
      scroll.append(frag);
    }
    this.scheduleHomeReactionSubs(items);
    scroll.scrollTop = prevAtBottom ? scroll.scrollHeight : prevTop;
  }

  // ───────────────────────────── geohash chat (kind 20000) ─────────────────────────────

  private applyChannelReactionControl(chat: ChannelChat, c: { target: string; emoji: string; pubkey: string; eventId: string }): void {
    let target: string | undefined;
    for (const id of chat.messages.keys()) {
      if (id.toLowerCase().startsWith(c.target)) {
        target = id;
        break;
      }
    }
    if (!target) {
      const pending = (chat.pendingReactions ??= []);
      pending.push(c);
      if (pending.length > 200) pending.shift();
      return;
    }
    this.applyGeoControl(c, target);
  }

  private insertChatMessage(chat: ChannelChat, msg: ChatMessage): { atEnd: boolean; trimmed: boolean } | null {
    if (chat.messages.has(msg.id)) return null;
    chat.messages.set(msg.id, msg);
    const keyTime = displayTime(msg.created_at);
    let idx = chat.order.length;
    for (let i = chat.order.length - 1; i >= 0; i--) {
      const other = chat.messages.get(chat.order[i]!);
      if (!other) continue;
      const ot = displayTime(other.created_at);
      if (ot < keyTime || (ot === keyTime && other.id < msg.id)) {
        idx = i + 1;
        break;
      }
      idx = i;
    }
    chat.order.splice(idx, 0, msg.id);
    let trimmed = false;
    if (chat.order.length > DEFAULTS.geoChatMax) {
      const drop = chat.order.splice(0, chat.order.length - DEFAULTS.geoChatMax);
      for (const id of drop) chat.messages.delete(id);
      trimmed = true;
    }
    this.rememberStoredChat(chat.geohash, msg);
    const pending = chat.pendingReactions;
    if (pending?.length) {
      const rest: typeof pending = [];
      for (const c of pending) {
        if (msg.id.toLowerCase().startsWith(c.target)) this.applyGeoControl(c, msg.id);
        else rest.push(c);
      }
      chat.pendingReactions = rest;
    }
    return { atEnd: idx === chat.order.length - 1, trimmed };
  }

  private fillChatStatusEl(el: HTMLElement, msg: ChatMessage): void {
    if (!msg.fromMe || !msg.delivery || msg.delivery === 'sent') {
      el.hidden = true;
      el.textContent = '';
      el.className = 'msg-status chat-status';
      return;
    }
    el.hidden = false;
    if (msg.delivery === 'sending') {
      el.className = 'msg-status chat-status status-pending';
      el.textContent = 'sending...';
    } else {
      el.className = 'msg-status chat-status status-failed';
      el.textContent = 'not relayed';
    }
  }

  private updateChatStatusDom(chat: ChannelChat, id: string): void {
    if (this.view !== 'channel' || this.channelChat !== chat) return;
    const msg = chat.messages.get(id);
    if (!msg) return;
    const els = this.refs?.content.querySelectorAll<HTMLElement>(`.chat-status[data-chat-status="${CSS.escape(id)}"]`);
    if (!els) return;
    for (const el of els) this.fillChatStatusEl(el, msg);
  }

  private buildQuotedReplyEl(quoted: QuotedReply): HTMLElement {
    const el = createEl('div', { class: 'reply-ref quoted-reply' });
    const hidden = this.isWordFiltered(quoted.snippet);
    el.append(
      createEl('span', { class: 'reply-arrow', text: '->' }),
      createEl('span', { class: 'reply-who', text: `@${quoted.sender}` }),
      createEl('span', { class: 'reply-excerpt', text: `: ${hidden ? 'hidden by filter' : quoted.snippet}` }),
    );
    return el;
  }

  private buildChatRow(msg: ChatMessage, chat: ChannelChat): HTMLElement | null {
    const own = msg.fromMe || msg.pubkey === chat.ownPubkey;
    const color = userColorIndex(msg.pubkey);
    const dtime = displayTime(msg.created_at);
    const quoted = parseQuotedReply(msg.content);
    const bodyText = quoted ? quoted.body : msg.content;
    if (this.shouldHideFilteredMessage(bodyText)) return null;
    const action = this.isActionContent(bodyText);
    const display = this.chatName(msg.pubkey, msg.nickname, true);
    const fullTime = formatFullTime(msg.created_at);
    const ariaBase = `Message from ${display}`;
    const row = createEl('article', {
      class: `msg chat-msg u${color}${own ? ' own' : ''}${action ? ' action-line' : ''}`,
      tabIndex: 0,
      attrs: { 'aria-label': this.messageAria(ariaBase, msg.created_at) },
      dataset: { messageId: msg.id, author: msg.pubkey, createdAt: String(msg.created_at), day: dayKey(dtime), scope: 'chat', ariaBase },
    });
    const body = createEl('div', { class: 'msg-body' });
    if (quoted) body.append(this.buildQuotedReplyEl(quoted));
    const flow = createEl('div', { class: 'msg-flow' });
    if (!action) {
      flow.append(this.buildNickButton(msg.pubkey, own, msg.nickname));
    }
    const markerOnly = isStandaloneMediaMarker(bodyText);
    const filtered = !markerOnly && this.isWordFiltered(bodyText) && !this.revealedIds.has(msg.id);
    if (!markerOnly) {
      if (filtered) {
        const textEl = createEl('span', { class: 'msg-text' });
        textEl.append(this.buildFilteredContent(msg.id));
        flow.append(textEl);
      } else {
        this.appendMessageText(flow, bodyText, display, msg.id);
      }
    }
    const time = document.createElement('time');
    time.className = 'msg-time';
    time.dateTime = new Date(msg.created_at * 1000).toISOString();
    time.title = fullTime;
    time.textContent = formatStamp(dtime);
    flow.append(time);
    flow.append(
      createEl('button', {
        class: 'icon-btn ghost msg-more',
        type: 'button',
        text: '...',
        title: 'Message menu',
        attrs: { 'aria-label': `Message menu for ${display}`, 'aria-haspopup': 'menu' },
        dataset: { action: 'menu' },
      }),
    );
    body.append(flow);
    const status = createEl('span', { class: 'msg-status chat-status', dataset: { chatStatus: msg.id } });
    this.fillChatStatusEl(status, msg);
    body.append(status);
    const reactions = createEl('div', { class: 'reactions-row', dataset: { reactionsFor: msg.id } });
    const info = chat.reactions.get(msg.id) ?? this.emptyReactions();
    this.fillReactionsRow(reactions, info, msg.id, 'chat', chat.ownPubkey);
    body.append(reactions);
    if (!filtered) {
      const media = this.buildMediaSection(extractMedia(bodyText, msg.rawEvent?.tags ?? msg.tags ?? []), msg.id);
      if (media) body.append(media);
    }
    row.append(body);
    return row;
  }

  private buildEmptyChat(chat: ChannelChat): HTMLElement {
    const box = createEl('div', { class: 'empty-state' });
    const art = createEl('div', { class: 'empty-mark', attrs: { 'aria-hidden': 'true' } });
    art.append(icon('hash', 26));
    box.append(art);
    box.append(
      createEl('h3', { text: chat.error ? `#${chat.geohash} could not be loaded` : `#${chat.geohash} is quiet` }),
      createEl('p', { text: chat.error ?? 'No geohash messages in the last hour. Say hello or refresh.' }),
    );
    const actions = createEl('div', { class: 'empty-actions' });
    actions.append(
      button('refresh', { class: 'btn primary', icon: icon('retry', 15), onClick: () => this.restartChannelChat(chat, true) }),
      button('i: start typing', { class: 'btn ghost', onClick: () => this.focusComposer() }),
    );
    box.append(actions);
    return box;
  }

  private captureChatScroll(chat: ChannelChat, el: HTMLElement): void {
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    const atBottom = el.scrollTop >= max - 48;
    chat.atBottom = atBottom;
    chat.scrollTop = el.scrollTop;
    chat.scrollRatio = max > 0 ? el.scrollTop / max : 0;
    if (atBottom) {
      const lastId = chat.order[chat.order.length - 1];
      const last = lastId ? chat.messages.get(lastId) : undefined;
      chat.anchorId = lastId;
      chat.anchorTime = last?.created_at;
      chat.anchorOffset = 0;
      return;
    }
    const rows = el.querySelectorAll<HTMLElement>('.msg[data-message-id]');
    for (const row of rows) {
      if (row.offsetTop + row.offsetHeight > el.scrollTop + 4) {
        chat.anchorId = row.dataset.messageId;
        chat.anchorTime = Number(row.dataset.createdAt ?? 0);
        chat.anchorOffset = el.scrollTop - row.offsetTop;
        return;
      }
    }
  }

  private restoreChatScroll(chat: ChannelChat, el: HTMLElement): void {
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    if (chat.atBottom || !chat.anchorId) {
      el.scrollTop = el.scrollHeight;
      return;
    }
    const row = el.querySelector<HTMLElement>(`.msg[data-message-id="${CSS.escape(chat.anchorId)}"]`);
    if (row) {
      el.scrollTop = clamp(row.offsetTop + (chat.anchorOffset ?? 0), 0, max);
    } else if (chat.anchorTime) {
      const rows = Array.from(el.querySelectorAll<HTMLElement>('.msg[data-message-id]'));
      let best: HTMLElement | null = null;
      let bestDelta = Infinity;
      for (const r of rows) {
        const delta = Math.abs(Number(r.dataset.createdAt ?? 0) - chat.anchorTime);
        if (delta < bestDelta) {
          bestDelta = delta;
          best = r;
        }
      }
      el.scrollTop = best ? clamp(best.offsetTop - 8, 0, max) : clamp((chat.scrollRatio ?? 0) * max, 0, max);
    } else {
      el.scrollTop = clamp((chat.scrollRatio ?? 0) * max, 0, max);
    }
  }

  private updateChatNewBar(chat: ChannelChat): void {
    if (this.view !== 'channel' || this.channelChat !== chat) return;
    const wrap = this.refs?.content.querySelector<HTMLElement>('.feed-wrap');
    const bar = wrap?.querySelector<HTMLElement>('.chat-new-bar');
    const el = wrap?.querySelector<HTMLElement>('.feed-scroll');
    if (!bar || !el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const show = chat.newCount > 0 && !chat.loading && dist > 120;
    bar.hidden = !show;
    if (show) bar.textContent = `${chat.newCount} new message${chat.newCount === 1 ? '' : 's'} - jump to latest`;
  }

  private appendChatRowLive(chat: ChannelChat, msg: ChatMessage): void {
    const el = this.refs?.content.querySelector<HTMLElement>('.feed-scroll');
    if (!el) return;
    // The empty/quiet placeholder and skeleton must disappear as soon as a real message exists.
    if (el.querySelector('.empty-state, .feed-skeleton')) {
      this.rerenderChatPreserving(chat);
      return;
    }
    const rows = el.querySelectorAll<HTMLElement>('.msg[data-message-id]');
    const prev = rows.length ? rows[rows.length - 1]! : null;
    const prevDay = prev?.dataset.day;
    const row = this.buildChatRow(msg, chat);
    if (!row) return;
    if (prevDay !== dayKey(displayTime(msg.created_at))) {
      el.append(createEl('div', { class: 'day-sep', attrs: { role: 'separator' } }, createEl('span', { text: dayLabel(displayTime(msg.created_at)) })));
    }
    el.append(row);
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = dist < 64;
    if (chat.atBottom || atBottom) {
      el.scrollTop = el.scrollHeight;
      chat.atBottom = true;
      chat.newCount = 0;
    } else if (dist > 120) {
      chat.newCount += 1;
    }
    this.updateChatNewBar(chat);
  }

  private rerenderChatPreserving(chat: ChannelChat): void {
    if (this.view !== 'channel' || this.channelChat !== chat) return;
    const el = this.refs?.content.querySelector<HTMLElement>('.feed-scroll');
    if (el) this.captureChatScroll(chat, el);
    this.renderChatView(chat, { restore: true });
    this.updateChromeTitleOnly();
  }

  private renderChatView(chat: ChannelChat, opts: { restore?: boolean } = {}): void {
    if (!this.refs) return;
    this.runViewCleanups();
    this.runMediaCleanup();
    const content = this.refs.content;
    clearEl(content);
    const wrap = createEl('div', { class: 'feed-wrap chat-wrap' });
    const scroll = createEl('div', { class: 'feed-scroll', role: 'log', attrs: { 'aria-label': `#${chat.geohash} geohash chat`, 'aria-live': 'off' } });
    const newBar = createEl('button', { class: 'chat-new-bar', type: 'button', text: '', hidden: true, attrs: { 'aria-label': 'Jump to newest messages' } });
    newBar.addEventListener('click', () => {
      const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
      scroll.scrollTo({ top: scroll.scrollHeight, behavior: reduce ? 'auto' : 'smooth' });
      chat.newCount = 0;
      chat.atBottom = true;
      this.updateChatNewBar(chat);
    });
    wrap.append(scroll, newBar);
    content.append(wrap);

    if (chat.loading && chat.messages.size === 0) {
      scroll.append(this.buildChatSkeleton(chat));
    } else if (chat.messages.size === 0) {
      scroll.append(this.buildEmptyChat(chat));
    } else {
      if (chat.error) {
        const banner = createEl('div', { class: 'feed-banner', role: 'status' });
        banner.append(icon('info', 14), createEl('span', { text: chat.error }));
        scroll.append(banner);
      }
      const top = createEl('div', { class: 'feed-top' });
      const refresh = createEl('button', { class: 'load-older', type: 'button' });
      refresh.append(icon('retry', 13), createEl('span', { text: 'refresh' }));
      refresh.addEventListener('click', () => this.restartChannelChat(chat, false));
      top.append(refresh);
      scroll.append(top);
      let prevDay = '';
      let chunkTimer: number | null = null;
      const appendRows = (ids: string[]): void => {
        const frag = document.createDocumentFragment();
        for (const id of ids) {
          const msg = chat.messages.get(id);
          if (!msg) continue;
          if (this.blocked.has(msg.pubkey)) continue;
          const row = this.buildChatRow(msg, chat);
          if (!row) continue;
          const day = dayKey(displayTime(msg.created_at));
          if (day !== prevDay) {
            prevDay = day;
            frag.append(createEl('div', { class: 'day-sep', attrs: { role: 'separator' } }, createEl('span', { text: dayLabel(displayTime(msg.created_at)) })));
          }
          frag.append(row);
        }
        scroll.append(frag);
      };
      const ids = [...chat.order];
      appendRows(ids.slice(0, 60));
      let cursor = 60;
      const pump = (): void => {
        if (cursor >= ids.length) return;
        chunkTimer = window.setTimeout(() => {
          chunkTimer = null;
          if (this.view !== 'channel' || this.channelChat !== chat || !scroll.isConnected) return;
          appendRows(ids.slice(cursor, cursor + 60));
          cursor += 60;
          if (chat.atBottom) scroll.scrollTop = scroll.scrollHeight;
          else if (opts.restore) this.restoreChatScroll(chat, scroll);
          pump();
        }, 0);
      };
      pump();
      this.viewCleanups.push(() => {
        if (chunkTimer !== null) {
          window.clearTimeout(chunkTimer);
          chunkTimer = null;
        }
      });
    }

    let raf = 0;
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const max = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
        const atBottom = scroll.scrollTop >= max - 48;
        const dist = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight;
        chat.atBottom = atBottom;
        if (chat.newCount > 0 && (atBottom || dist <= 120)) {
          chat.newCount = 0;
        }
        this.updateChatNewBar(chat);
      });
    };
    scroll.addEventListener('scroll', onScroll, { passive: true });
    this.viewCleanups.push(() => {
      scroll.removeEventListener('scroll', onScroll);
      if (raf) cancelAnimationFrame(raf);
    });

    if (opts.restore) this.restoreChatScroll(chat, scroll);
    else {
      chat.atBottom = true;
      scroll.scrollTop = scroll.scrollHeight;
    }
    this.updateChatNewBar(chat);
  }

  private buildChatSkeleton(chat: ChannelChat): HTMLElement {
    const box = createEl('div', { class: 'feed-skeleton', attrs: { 'aria-label': `Loading #${chat.geohash} chat`, role: 'status' } });
    for (let i = 0; i < 4; i++) {
      const row = createEl('div', { class: 'skeleton-row' });
      row.append(createEl('span', { class: 'sk sk-time' }), createEl('div', { class: 'sk-body' }, createEl('span', { class: 'sk sk-name' }), createEl('span', { class: 'sk sk-line' }), createEl('span', { class: 'sk sk-line short' })));
      box.append(row);
    }
    box.append(createEl('span', { class: 'sr-only', text: 'Loading messages...' }));
    return box;
  }

  /**
   * Mine the configured outgoing NIP-13 bits for public events, then sign.
   * The nonce tag commits to the target and is included in the signed event id so other
   * clients' validated-difficulty filters see the full configured PoW.
   */
  private async signPublicEvent(
    template: { kind: number; created_at: number; tags: string[][]; content: string },
    failMessage: string,
    minPowBits = 0,
  ): Promise<Event> {
    if (!this.auth) throw new Error('No session');
    const powBits = Math.max(this.settings.pow.publicMine, minPowBits);
    let tags = template.tags;
    if (powBits > 0) {
      const handle = minePowTag({ pubkey: this.auth.pubkey, ...template }, powBits);
      let nonceTag: string[] | null = null;
      try {
        nonceTag = await handle.promise;
      } catch (err) {
        if (err instanceof MiningCancelledError) throw err;
        throw new Error(failMessage);
      }
      if (!nonceTag) throw new Error(failMessage);
      tags = [...template.tags, nonceTag];
    }
    return this.auth.signer.signEvent({ ...template, tags });
  }

  private async signGeohashChatEvent(template: ReturnType<typeof buildGeohashChatTemplate>): Promise<Event> {
    return this.signPublicEvent(template, 'Proof-of-work mining failed for the geohash message.', GEOHASH_CHAT_MIN_POW);
  }

  /** Send a kind-20000 message to any geohash without joining; logged to Home immediately. */
  private async sendGeohashMessageTo(geohash: string, content: string, opts: { extraTags?: string[][] } = {}): Promise<string | null> {
    if (!this.auth || !this.pool) return 'No session.';
    const g = normalizeGeohash(geohash);
    if (!g) return 'Invalid geohash. Use 1-12 characters: 0123456789bcdefghjkmnpqrstuvwxyz.';
    const text = content.trim();
    if (!text) return 'Write a message first.';
    if (Array.from(text).length > 16_000 || utf8Len(text) > 64_000) return 'Message is too long (max 16,000 characters).';
    const ownPubkey = this.auth.pubkey;
    const nickname = this.ownBaseName();
    let event: Event;
    try {
      event = await this.signGeohashChatEvent(
        buildGeohashChatTemplate({
          content: text,
          geohash: g,
          nickname: nickname === 'anon' ? '' : nickname,
          extraTags: opts.extraTags,
        }),
      );
    } catch {
      return 'Could not mine and sign the geohash message.';
    }
    const msg: ChatMessage = {
      id: event.id,
      pubkey: ownPubkey,
      created_at: event.created_at,
      content: event.content,
      nickname: nickname === 'anon' ? undefined : nickname,
      fromMe: true,
      delivery: 'sending',
      rawEvent: event,
    };
    const chat = this.channelChat;
    if (this.view === 'channel' && chat && chat.geohash === g) {
      chat.ownPubkey = ownPubkey;
      chat.seenRaw.add(event.id);
      const added = this.insertChatMessage(chat, msg);
      if (added) {
        this.recordGeoParticipant(chat, ownPubkey, msg.nickname, msg.created_at);
        if (chat.loaded) this.scheduleChatReactionTargets(chat);
        if (chat.loading || chat.messages.size === 1) this.renderChatView(chat, { restore: false });
        else if (added.atEnd && !added.trimmed) this.appendChatRowLive(chat, msg);
        else this.rerenderChatPreserving(chat);
        this.updateChromeTitleOnly();
      }
    } else {
      this.rememberStoredChat(g, msg);
    }
    await ensureGeoRelays();
    const relays = geohashPublishRelays(g);
    const session = this.session;
    const chatRef = chat && chat.geohash === g ? chat : null;
    void this.pool
      .publish(relays, event)
      .then((results) => {
        if (session !== this.session || !chatRef || this.channelChat !== chatRef) return;
        const stored = chatRef.messages.get(event.id);
        if (!stored) return;
        stored.delivery = results.some((r) => r.ok) ? 'sent' : 'failed';
        this.updateChatStatusDom(chatRef, event.id);
      })
      .catch(() => {
        if (session !== this.session || !chatRef || this.channelChat !== chatRef) return;
        const stored = chatRef.messages.get(event.id);
        if (!stored) return;
        stored.delivery = 'failed';
        this.updateChatStatusDom(chatRef, event.id);
      });
    return null;
  }

  /** Send a kind-20000 geohash chat message. Returns null on success or an error string. */
  private async sendChatPayload(content: string, opts: { action?: boolean; replyTo?: ReplyRef } = {}): Promise<string | null> {
    if (!this.auth || !this.pool) return 'No session.';
    const chat = this.channelChat;
    if (this.view !== 'channel' || !chat) return 'Join a geohash channel first.';
    const text = content.trim();
    if (!text) return 'Write a message first.';
    if (!chat.relays.length) return 'No geohash relays are available for this channel.';
    const ownPubkey = this.auth.pubkey;
    chat.ownPubkey = ownPubkey;
    const nickname = this.ownBaseName();
    let wireText = text;
    if (opts.replyTo && !opts.action) {
      const sender = opts.replyTo.author ? cleanReplySender(this.chatName(opts.replyTo.author, this.geoNicknameFor(opts.replyTo.author), false)) : '';
      const snippet = firstLine(opts.replyTo.excerpt ?? '', 80);
      if (sender && snippet) wireText = `> @${sender}: ${snippet}\n${text}`;
    }
    if (Array.from(wireText).length > 16_000 || utf8Len(wireText) > 64_000) return 'Message is too long (max 16,000 characters).';
    let event: Event;
    try {
      event = await this.signGeohashChatEvent(
        buildGeohashChatTemplate({
          content: wireText,
          geohash: chat.geohash,
          nickname: nickname === 'anon' ? '' : nickname,
        }),
      );
    } catch {
      return 'Could not mine and sign the geohash message.';
    }
    chat.seenRaw.add(event.id);
    const msg: ChatMessage = {
      id: event.id,
      pubkey: ownPubkey,
      created_at: event.created_at,
      content: event.content,
      nickname: nickname === 'anon' ? undefined : nickname,
      fromMe: true,
      delivery: 'sending',
      rawEvent: event,
    };
    const added = this.insertChatMessage(chat, msg);
    if (added) {
      this.recordGeoParticipant(chat, ownPubkey, msg.nickname, msg.created_at);
      if (chat.loaded) this.scheduleChatReactionTargets(chat);
      if (this.view === 'channel' && this.channelChat === chat) {
        if (chat.loading || chat.messages.size === 1) this.renderChatView(chat, { restore: false });
        else if (added.atEnd && !added.trimmed) this.appendChatRowLive(chat, msg);
        else this.rerenderChatPreserving(chat);
        this.updateChromeTitleOnly();
      }
    }
    const session = this.session;
    const chatRef = chat;
    const publishRelays = geohashPublishRelays(chat.geohash);
    if (!publishRelays.length) {
      msg.delivery = 'failed';
      this.updateChatStatusDom(chat, event.id);
      return 'No geohash relays are available for this channel.';
    }
    void this.pool
      .publish(publishRelays, event)
      .then((results) => {
        if (session !== this.session || this.channelChat !== chatRef) return;
        const stored = chatRef.messages.get(event.id);
        if (!stored) return;
        stored.delivery = results.some((r) => r.ok) ? 'sent' : 'failed';
        this.updateChatStatusDom(chatRef, event.id);
      })
      .catch(() => {
        if (session !== this.session || this.channelChat !== chatRef) return;
        const stored = chatRef.messages.get(event.id);
        if (!stored) return;
        stored.delivery = 'failed';
        this.updateChatStatusDom(chatRef, event.id);
      });
    return null;
  }

  // ───────────────────────────── profiles ─────────────────────────────

  private npubFor(pubkey: string): string {
    let v = this.npubCache.get(pubkey);
    if (!v) {
      v = pubkeyToNpub(pubkey);
      if (this.npubCache.size > 1000) this.npubCache.clear();
      this.npubCache.set(pubkey, v);
    }
    return v;
  }

  /** Geohash-chat nickname learned from event `n` tags for a pubkey in the active channel. */
  private geoNicknameFor(pubkey: string): string {
    const chat = this.channelChat;
    if (!chat) return '';
    const p = chat.participants.get(pubkey);
    if (p?.nickname) return p.nickname;
    for (let i = chat.order.length - 1; i >= 0; i--) {
      const m = chat.messages.get(chat.order[i]!);
      if (m && m.pubkey === pubkey && m.nickname) return m.nickname;
    }
    return '';
  }

  /** Base username without the #xxxx suffix. Never falls back to an npub. */
  private baseName(pubkey: string, nicknameOverride?: string): string {
    const direct = normalizeNickname(nicknameOverride ?? '');
    if (direct) return direct;
    if (this.view === 'channel' && this.channelChat) {
      const geo = this.geoNicknameFor(pubkey);
      if (geo) return geo;
    }
    const p = this.profiles.get(pubkey);
    const raw = normalizeNickname(p?.display_name || p?.name || this.blockedNames.get(pubkey) || '');
    if (raw) return raw;
    if (this.auth && pubkey === this.auth.pubkey) {
      const own = normalizeNickname(this.auth.defaultName ?? '');
      if (own) return own;
    }
    return 'anon';
  }

  private rawDisplayName(pubkey: string, nicknameOverride?: string): string {
    return this.baseName(pubkey, nicknameOverride);
  }

  /** Username: `<name>#<last 4 hex of pubkey>` (or `anon#xxxx`). */
  private displayName(pubkey: string, applyFilter = true, nicknameOverride?: string): string {
    let base = this.baseName(pubkey, nicknameOverride);
    if (applyFilter && this.isWordFiltered(base)) base = '';
    return geohashDisplayName(base === 'anon' ? '' : base, pubkey);
  }

  private mentionLabel(pubkey: string, nicknameOverride?: string): string {
    return `@${this.displayName(pubkey, true, nicknameOverride)}`;
  }

  private resolvePlainMention(token: string): string {
    const t = token.replace(/^@+/, '').toLowerCase();
    const chat = this.channelChat;
    if (chat) {
      for (const p of chat.participants.values()) {
        if (!p.nickname) continue;
        const suffixed = this.chatName(p.pubkey, p.nickname, false).toLowerCase();
        const base = p.nickname.toLowerCase();
        const tail = `#${p.pubkey.slice(-4).toLowerCase()}`;
        if (suffixed === t || base === t || `${base}${tail}` === t) return p.pubkey;
      }
    }
    for (const pk of this.profiles.keys()) {
      const suff = this.displayName(pk, false).toLowerCase();
      const base = this.rawDisplayName(pk).toLowerCase();
      if (suff === t || base === t) return pk;
    }
    return '';
  }

  /** Known display names (with spaces/symbols and #suffix forms) for mention highlighting. */
  private mentionHighlightNames(actorName?: string): string[] {
    const names = new Set<string>();
    const add = (raw: string | undefined): void => {
      const n = normalizeNickname(raw ?? '');
      if (!n || n === 'anon') return;
      if (n.length > 64) return;
      names.add(n);
    };
    const chat = this.channelChat;
    if (chat) {
      for (const p of chat.participants.values()) {
        if (!p.nickname) continue;
        add(p.nickname);
        add(this.chatName(p.pubkey, p.nickname, false));
      }
      for (const m of chat.messages.values()) {
        if (!m.nickname) continue;
        add(m.nickname);
        add(this.chatName(m.pubkey, m.nickname, false));
      }
    }
    for (const list of this.geoHistory.values()) {
      for (const m of list) {
        if (m.nickname) add(m.nickname);
      }
    }
    for (const pk of this.profiles.keys()) {
      add(this.rawDisplayName(pk));
      add(this.displayName(pk, false));
    }
    if (this.auth) {
      add(this.ownBaseName());
      add(this.displayName(this.auth.pubkey, false));
    }
    add(actorName);
    return [...names].sort((a, b) => b.length - a.length);
  }

  /** Strict geohash-chat name: event/roster nickname or anon, always #last4 of the signing key. */
  private chatName(pubkey: string, nickname?: string, applyFilter = true): string {
    const chat = this.channelChat;
    let base = normalizeNickname(nickname ?? chat?.participants.get(pubkey)?.nickname ?? '');
    if (!base) {
      const p = this.profiles.get(pubkey);
      base = normalizeNickname(p?.display_name || p?.name || '');
    }
    if (applyFilter && base && this.isWordFiltered(base)) base = '';
    return geohashDisplayName(base, pubkey);
  }

  private ownBaseName(): string {
    if (!this.auth) return 'anon';
    return this.baseName(this.auth.pubkey);
  }

  private ensureProfiles(pubkeys: string[]): void {
    let changed = false;
    for (const raw of pubkeys) {
      const pk = typeof raw === 'string' ? raw.toLowerCase() : '';
      if (!isValidPubkeyHex(pk) || pk === this.auth?.pubkey) continue;
      if (this.blocked.has(pk) || this.profiles.has(pk) || this.profileRequests.has(pk) || this.profileQueue.has(pk)) continue;
      const missAt = this.profileMissing.get(pk);
      if (missAt && Date.now() - missAt < 20_000) continue;
      this.profileQueue.add(pk);
      changed = true;
    }
    if (changed && this.profileFlushTimer === null) {
      this.profileFlushTimer = window.setTimeout(() => {
        this.profileFlushTimer = null;
        void this.flushProfileQueue();
      }, 30);
    }
  }

  private loadProfileFetch(): Promise<typeof import('./nostr/profileFetch')> {
    return (this.profileFetchPromise ??= import('./nostr/profileFetch'));
  }

  /** Relays asked first for kind-0 profiles: built-ins, active channel and DM inbox relays. */
  private profileFetchRelays(): string[] {
    return [...new Set([...this.settings.relays, ...(this.channelChat?.relays ?? []), ...this.inboxRelays])];
  }

  private setProfile(p: Profile): boolean {
    const existing = this.profiles.get(p.pubkey);
    if (existing && (existing.created_at > p.created_at || (existing.created_at === p.created_at && existing.eventId <= p.eventId))) {
      // Same or older metadata: keep existing; touch LRU only if same event.
      return false;
    }
    this.profiles.delete(p.pubkey);
    this.profiles.set(p.pubkey, p);
    if (this.profiles.size > DEFAULTS.maxProfiles) {
      const first = this.profiles.keys().next();
      if (!first.done) this.profiles.delete(first.value);
    }
    if (this.blocked.has(p.pubkey)) {
      const name = normalizeNickname(p.display_name || p.name || '');
      if (name && name !== 'anon' && this.blockedNames.get(p.pubkey) !== name) {
        this.blockedNames.set(p.pubkey, name);
        this.persistBlocked();
      }
    }
    return true;
  }

  private async flushProfileQueue(): Promise<void> {
    if (!this.pool || !this.auth) return;
    const session = this.session;
    while (this.profileQueue.size > 0) {
      const batch: string[] = [];
      for (const pk of [...this.profileQueue]) {
        this.profileQueue.delete(pk);
        if (!this.profiles.has(pk) && !this.blocked.has(pk) && !this.profileRequests.has(pk)) {
          batch.push(pk);
          this.profileRequests.add(pk);
          if (batch.length >= DEFAULTS.profileBatch) break;
        }
      }
      if (!batch.length) break;
      let found = new Map<string, Profile>();
      try {
        const mod = await this.loadProfileFetch();
        if (session !== this.session || !this.pool) {
          for (const pk of batch) this.profileRequests.delete(pk);
          return;
        }
        found = await mod.fetchProfilesForPubkeys(this.pool, batch, { primaryRelays: this.profileFetchRelays() });
      } catch {
        found = new Map();
      }
      if (session !== this.session) {
        for (const pk of batch) this.profileRequests.delete(pk);
        return;
      }
      let changed = false;
      for (const pk of batch) {
        this.profileRequests.delete(pk);
        const profile = found.get(pk);
        if (profile) {
          if (this.setProfile(profile)) changed = true;
          this.profileMissing.delete(pk);
        } else {
          this.profileMissing.set(pk, Date.now());
        }
      }
      if (changed) this.onProfilesChanged();
    }
  }

  private async fetchProfileFresh(pubkey: string): Promise<Profile | null> {
    if (!this.pool || !isValidPubkeyHex(pubkey)) return null;
    const session = this.session;
    try {
      const mod = await this.loadProfileFetch();
      if (session !== this.session || !this.pool) return null;
      const found = await mod.fetchProfilesForPubkeys(this.pool, [pubkey], { primaryRelays: this.profileFetchRelays() });
      if (session !== this.session) return null;
      const profile = found.get(pubkey);
      if (profile) {
        const changed = this.setProfile(profile);
        this.profileMissing.delete(pubkey);
        if (changed) this.onProfilesChanged();
        return this.profiles.get(pubkey) ?? profile;
      }
    } catch {
      // fall through to cached value
    }
    return this.profiles.get(pubkey) ?? null;
  }

  private onProfilesChanged(): void {
    if (!this.auth) return;
    if (this.overlay?.type === 'profile') this.renderOverlay();
    if (this.refs) {
      if (this.view === 'home') {
        this.renderHomeFeed();
        this.updateChromeTitleOnly();
      } else if (this.view === 'channel' && this.channelChat) {
        this.rerenderChatPreserving(this.channelChat);
      } else {
        const feed = this.activeFeed();
        if (feed) {
          const el = this.refs.content.querySelector<HTMLElement>('.feed-scroll');
          if (el) this.captureFeedScroll(feed, el);
          this.renderFeedView(feed, { restore: true });
          this.updateChromeTitleOnly();
        } else if (this.view === 'dms') {
          this.saveDmViewPos();
          this.renderDmsView();
          this.updateChromeTitleOnly();
        }
      }
    }
    this.updateProfileMini();
    this.refreshBlockedListDom();
    if (document.activeElement === this.refs?.composerInput && this.mode === 'insert' && this.composerText.includes('@')) {
      this.updateAutocomplete();
    }
  }

  private kickProfileQueue(pubkeys: string[]): void {
    for (const pk of pubkeys) this.profileMissing.delete(pk);
    this.ensureProfiles(pubkeys);
  }

  // ───────────────────────────── reactions data ─────────────────────────────

  private closeChatReactionTargetSubs(chat: ChannelChat): void {
    if (chat.reactionTargetTimer !== undefined) {
      window.clearTimeout(chat.reactionTargetTimer);
      chat.reactionTargetTimer = undefined;
    }
    for (const sub of chat.reactionTargetSubs?.splice(0) ?? []) {
      try {
        sub.close();
      } catch {
        // ignore
      }
    }
    chat.reactionTargetSubscribed?.clear();
    chat.reactionTargetSubs = [];
  }

  private closeHomeReactionSubs(): void {
    if (this.homeReactionTimer !== null) {
      window.clearTimeout(this.homeReactionTimer);
      this.homeReactionTimer = null;
    }
    for (const sub of this.homeReactionSubs.splice(0)) {
      try {
        sub.close();
      } catch {
        // ignore
      }
    }
    this.homeReactionSubscribed.clear();
    this.homeReactionWanted.clear();
    this.homeReactionFlushed = false;
  }

  private scheduleChatReactionTargets(chat: ChannelChat, immediate = false): void {
    if (!this.pool || !this.auth || this.channelChat !== chat) return;
    if (chat.reactionTargetTimer !== undefined) window.clearTimeout(chat.reactionTargetTimer);
    if (immediate) {
      chat.reactionTargetTimer = undefined;
      this.ensureChatReactionTargets(chat);
      return;
    }
    chat.reactionTargetTimer = window.setTimeout(() => {
      chat.reactionTargetTimer = undefined;
      this.ensureChatReactionTargets(chat);
    }, 250);
  }

  private ensureChatReactionTargets(chat: ChannelChat): void {
    if (!this.pool || !this.auth || this.channelChat !== chat) return;
    const subs = (chat.reactionTargetSubs ??= []);
    const subscribed = (chat.reactionTargetSubscribed ??= new Set());
    const missing = [...chat.messages.keys()].filter((id) => !subscribed.has(id));
    if (!missing.length) return;
    const session = this.session;
    for (let i = 0; i < missing.length; i += 100) {
      const batch = missing.slice(i, i + 100);
      for (const id of batch) subscribed.add(id);
      const targets = new Set(batch);
      subs.push(
        this.pool.subscribe(
          chat.relays,
          [{ kinds: [KINDS.reaction], '#e': batch, since: nowSec() - 3 * 24 * 60 * 60 }],
          {
            onevent: (raw) => {
              if (session !== this.session || !this.auth) return;
              this.onGeoReactionEvent(raw, targets);
            },
          },
        ),
      );
    }
  }

  private scheduleHomeReactionSubs(items: { geohash: string; msg: StoredChatMessage }[]): void {
    if (!this.pool || !this.auth || this.view !== 'home') return;
    for (const { geohash, msg } of items.slice(-100)) {
      if (!this.homeReactionSubscribed.has(msg.id)) this.homeReactionWanted.set(msg.id, geohash);
    }
    if (!this.homeReactionWanted.size || this.homeReactionTimer !== null) return;
    const delay = this.homeReactionFlushed && this.homeReactionWanted.size < 20 ? 1500 : 60;
    this.homeReactionTimer = window.setTimeout(() => {
      this.homeReactionTimer = null;
      void this.flushHomeReactionSubs();
    }, delay);
  }

  private async flushHomeReactionSubs(): Promise<void> {
    if (!this.pool || !this.auth || this.view !== 'home') return;
    const session = this.session;
    const pool = this.pool;
    const pending = [...this.homeReactionWanted.entries()].filter(([id]) => !this.homeReactionSubscribed.has(id)).slice(0, 100);
    if (!pending.length) return;
    await ensureGeoRelays();
    if (session !== this.session || pool !== this.pool || !this.auth || this.view !== 'home') return;
    for (const [id] of pending) {
      this.homeReactionWanted.delete(id);
      this.homeReactionSubscribed.add(id);
    }
    this.homeReactionFlushed = true;
    const relays = new Set<string>(this.settings.relays);
    for (const [, gh] of pending) for (const r of geohashPublishRelays(gh)) relays.add(r);
    const targets = new Set(pending.map(([id]) => id));
    this.homeReactionSubs.push(
      pool.subscribe(
        [...relays],
        [{ kinds: [KINDS.reaction], '#e': [...targets], since: nowSec() - 3 * 24 * 60 * 60 }],
        {
          onevent: (raw) => {
            if (session !== this.session || !this.auth) return;
            this.onGeoReactionEvent(raw, targets);
          },
        },
      ),
    );
    if ([...this.homeReactionWanted.keys()].some((id) => !this.homeReactionSubscribed.has(id)) && this.homeReactionTimer === null) {
      this.homeReactionTimer = window.setTimeout(() => {
        this.homeReactionTimer = null;
        void this.flushHomeReactionSubs();
      }, 60);
    }
  }

  private parseGeoReactionEvent(raw: unknown): { event: Event; content: string; eIds: string[] } | null {
    if (!raw || typeof raw !== 'object') return null;
    const r = raw as Record<string, unknown>;
    if (typeof r.pubkey === 'string' && this.blocked.has(r.pubkey)) return null;
    if (r.kind !== KINDS.reaction) return null;
    const event = validateEventShape(raw, { maxContentChars: 128, maxContentBytes: 128, checkFuture: false });
    if (!event || event.kind !== KINDS.reaction) return null;
    if (this.deletedPublicReactionIds.has(event.id)) return null;
    const content = normalizeIncomingReactionContent(event.content);
    if (!content) return null;
    const eIds = event.tags.filter((t) => t[0] === 'e' && /^[0-9a-f]{64}$/.test(t[1] ?? '')).map((t) => t[1]!);
    if (!eIds.length) return null;
    return { event, content, eIds };
  }

  private onGeoReactionEvent(raw: unknown, knownTargets: Set<string>): void {
    const parsed = this.parseGeoReactionEvent(raw);
    if (!parsed) return;
    for (let i = parsed.eIds.length - 1; i >= 0; i--) {
      const id = parsed.eIds[i]!;
      if (knownTargets.has(id)) {
        this.storeGeoReaction(parsed.event, parsed.content, id);
        return;
      }
    }
  }

  private storeGeoReaction(event: Event, content: string, targetId: string): void {
    if (this.deletedPublicReactionIds.has(event.id)) return;
    let info = this.geoReactions.get(targetId);
    if (!info) {
      info = this.emptyReactions();
      this.geoReactions.set(targetId, info);
    }
    if (!this.addReactionToInfo(info, content, event.pubkey, event.id)) return;
    // When a dual-sent NIP-25 reaction arrives after a compact control for the same reaction,
    // keep the NIP-25 id primary so a matching kind-5 deletion removes the chip too.
    const compact = this.compactReactions.get(`${targetId}:${content}:${event.pubkey}`);
    const map = info.byContent.get(content);
    if (compact?.active && map && compact.eventId && map.get(event.pubkey) === compact.eventId) {
      map.set(event.pubkey, event.id);
      compact.eventId = event.id;
    }
    if (this.geoReactions.size > 4000) {
      const first = this.geoReactions.keys().next();
      if (!first.done) this.geoReactions.delete(first.value);
    }
    this.updateReactionDom(targetId);
  }

  private markGeoControlSeen(id: string): void {
    if (this.seenGeoControlIds.size >= 5000) {
      let drop = 1000;
      for (const seenId of this.seenGeoControlIds) {
        this.seenGeoControlIds.delete(seenId);
        if (--drop <= 0) break;
      }
    }
    this.seenGeoControlIds.add(id);
  }

  private applyCompactReaction(targetId: string, emoji: string, pubkey: string, eventId: string): void {
    if (pubkey === this.auth?.pubkey) return;
    const key = `${targetId}:${emoji}:${pubkey}`;
    const prev = this.compactReactions.get(key);
    const active = !prev?.active;
    if (this.compactReactions.size >= 4000 && !prev) {
      const first = this.compactReactions.keys().next();
      if (!first.done) this.compactReactions.delete(first.value);
    }
    if (active) {
      let info = this.geoReactions.get(targetId);
      if (!info) {
        info = this.emptyReactions();
        this.geoReactions.set(targetId, info);
      }
      this.addReactionToInfo(info, emoji, pubkey, eventId);
      // If a NIP-25 reaction from the same sender/emoji is already present, track its id so a
      // kind-5 deletion and a compact off-control both clear the same chip without double-toggling.
      const tracked = info.byContent.get(emoji)?.get(pubkey) ?? eventId;
      this.compactReactions.set(key, { active: true, eventId: tracked });
      this.updateReactionDom(targetId);
      return;
    }
    this.compactReactions.set(key, { active: false });
    const info = this.geoReactions.get(targetId);
    const existing = info?.byContent.get(emoji)?.get(pubkey);
    if (info && existing && prev?.eventId === existing) {
      this.removeReactionById(info, existing);
      this.updateReactionDom(targetId);
      if (!info.byContent.size) this.geoReactions.delete(targetId);
    }
  }

  private applyGeoControl(control: { target: string; emoji: string; pubkey: string; eventId: string }, fallback?: string): void {
    if (control.pubkey === this.auth?.pubkey || this.seenGeoControlIds.has(control.eventId)) return;
    const targetId = fallback ?? this.resolveGeoControlTarget(control.target);
    if (!targetId) {
      if (this.pendingGeoControls.length < 300 && !this.pendingGeoControls.some((p) => p.eventId === control.eventId)) {
        this.pendingGeoControls.push(control);
      }
      return;
    }
    this.markGeoControlSeen(control.eventId);
    this.applyCompactReaction(targetId, control.emoji, control.pubkey, control.eventId);
  }

  private resolveGeoControlTarget(prefix: string): string | null {
    const p = prefix.toLowerCase();
    const chat = this.channelChat;
    if (chat) {
      for (const id of chat.messages.keys()) if (id.toLowerCase().startsWith(p)) return id;
    }
    for (const list of this.geoHistory.values()) {
      for (let i = list.length - 1; i >= 0; i--) if (list[i]!.id.startsWith(p)) return list[i]!.id;
    }
    return null;
  }

  private resolvePendingGeoControls(messageId: string): void {
    if (!this.pendingGeoControls.length) return;
    const lower = messageId.toLowerCase();
    const rest: typeof this.pendingGeoControls = [];
    for (const control of this.pendingGeoControls) {
      if (lower.startsWith(control.target)) this.applyGeoControl(control, messageId);
      else rest.push(control);
    }
    this.pendingGeoControls = rest;
  }

  private async buildGeoReactionControl(target: { id: string; geohash: string }, content: string): Promise<Event | null> {
    if (!this.auth) return null;
    const controlText = `[react:${target.id.slice(0, 8)}:${content}]`;
    if (!parseReactionControl(controlText)) return null;
    const nick = this.ownBaseName();
    try {
      return await this.signGeohashChatEvent(
        buildGeohashChatTemplate({
          content: controlText,
          geohash: target.geohash,
          nickname: nick === 'anon' ? '' : nick,
        }),
      );
    } catch {
      return null;
    }
  }

  private addReactionToInfo(reactions: PublicMessage['reactions'], content: string, pubkey: string, eventId: string): boolean {
    if (reactions.eventIds.has(eventId)) return false;
    let map = reactions.byContent.get(content);
    if (!map) {
      map = new Map();
      reactions.byContent.set(content, map);
    }
    if (!map.has(pubkey)) map.set(pubkey, eventId);
    reactions.eventIds.add(eventId);
    return true;
  }

  private removeReactionById(reactions: PublicMessage['reactions'], eventId: string): { content: string; pubkey: string } | null {
    for (const [content, map] of reactions.byContent) {
      for (const [pk, id] of map) {
        if (id === eventId) {
          map.delete(pk);
          reactions.eventIds.delete(eventId);
          if (map.size === 0) reactions.byContent.delete(content);
          return { content, pubkey: pk };
        }
      }
    }
    return null;
  }

  private ownReactionId(reactions: PublicMessage['reactions'], content: string): string | undefined {
    return this.auth ? reactions.byContent.get(content)?.get(this.auth.pubkey) : undefined;
  }

  private handleChatReactionEvent(chat: ChannelChat, raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const r = raw as Record<string, unknown>;
    if (typeof r.pubkey === 'string' && this.blocked.has(r.pubkey)) return;
    const kind = r.kind;
    if (kind !== KINDS.reaction && kind !== KINDS.delete) return;
    const tagsOk = Array.isArray(r.tags) && r.tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === 'string'));
    if (!tagsOk) return;
    const tags = r.tags as string[][];
    const gMatch = tags.some((t) => t.length >= 2 && t[0] === 'g' && t[1] === chat.geohash);
    if (kind === KINDS.delete) {
      if (!gMatch) return;
      const ev = validateEventShape(raw, { maxContentChars: 128, maxContentBytes: 128, checkFuture: false });
      if (!ev || ev.kind !== KINDS.delete) return;
      for (const rid of tagValues(ev.tags, 'e')) {
        if (this.deletedPublicReactionIds.has(rid)) continue;
        this.deletedPublicReactionIds.add(rid);
        for (const [msgId, info] of [...this.geoReactions]) {
          const removed = this.removeReactionById(info, rid);
          if (!removed) continue;
          this.updateReactionDom(msgId);
          if (!info.byContent.size) this.geoReactions.delete(msgId);
        }
      }
      return;
    }
    const parsed = this.parseGeoReactionEvent(raw);
    if (!parsed) return;
    const known = new Set(chat.messages.keys());
    let targetId = '';
    for (let i = parsed.eIds.length - 1; i >= 0; i--) {
      if (known.has(parsed.eIds[i]!)) {
        targetId = parsed.eIds[i]!;
        break;
      }
    }
    if (!targetId && gMatch) targetId = parsed.eIds[parsed.eIds.length - 1]!;
    if (!targetId) return;
    this.storeGeoReaction(parsed.event, parsed.content, targetId);
  }

  private async toggleGeoReaction(target: { id: string; pubkey: string; geohash: string }, rawContent: string, scope: 'chat' | 'home'): Promise<void> {
    if (!this.auth || !this.pool) return;
    const content = validateReactionContent(rawContent);
    if (!content) {
      this.showToast('Reaction must be 1-16 characters (max 64 bytes).', 'error');
      return;
    }
    const pendingKey = `${scope}:${target.id}:${content}`;
    if (this.reactionPending.has(pendingKey)) return;
    const own = this.auth.pubkey;
    const chat = this.channelChat?.geohash === target.geohash ? this.channelChat : null;
    if (chat) chat.ownPubkey = own;
    let info = this.geoReactions.get(target.id);
    if (!info) {
      info = this.emptyReactions();
      this.geoReactions.set(target.id, info);
    }
    const existingId = info.byContent.get(content)?.get(own);
    this.reactionPending.add(pendingKey);
    try {
      const relays = await this.geoPublishRelays(target.geohash);
      if (!relays.length) {
        this.showToast('No geohash relays are available for this channel.', 'error');
        return;
      }
      if (existingId) {
        this.removeReactionById(info, existingId);
        this.updateReactionDom(target.id);
        const del = await this.signPublicEvent(
          {
            kind: KINDS.delete,
            created_at: nowSec(),
            tags: [['e', existingId], ['k', String(KINDS.reaction)], ['g', target.geohash], ['client', 'heaven']],
            content: '',
          },
          'Proof-of-work mining failed for the reaction deletion.',
          GEOHASH_CHAT_MIN_POW,
        );
        void this.pool.publish(relays, del).catch(() => undefined);
        // Compact-control clients toggle reactions by receiving the same [react:target:emoji] control again.
        const offControl = await this.buildGeoReactionControl(target, content);
        if (offControl) void this.pool.publish(relays, offControl).catch(() => undefined);
      } else {
        const hint = relays[0] ?? this.dmEventRelayHint();
        const ev = await this.signPublicEvent(
          {
            kind: KINDS.reaction,
            created_at: nowSec(),
            tags: [
              ['e', target.id, hint, target.pubkey],
              ['p', target.pubkey, hint],
              ['k', String(KINDS.ephemeral)],
              ['g', target.geohash],
              ['client', 'heaven'],
            ],
            content,
          },
          'Proof-of-work mining failed for the reaction.',
          GEOHASH_CHAT_MIN_POW,
        );
        const controlEv = await this.buildGeoReactionControl(target, content);
        this.addReactionToInfo(info, content, own, ev.id);
        this.updateReactionDom(target.id);
        const publish = (e: Event) => this.pool!.publish(relays, e).catch(() => []);
        const [results, controlResults] = await Promise.all([publish(ev), controlEv ? publish(controlEv) : Promise.resolve([])]);
        if (!results.some((r) => r.ok) && !controlResults.some((r) => r.ok)) {
          this.removeReactionById(info, ev.id);
          this.updateReactionDom(target.id);
          this.showToast('Could not publish reaction.', 'error');
        }
      }
    } catch {
      this.showToast('Could not update reaction.', 'error');
    } finally {
      this.reactionPending.delete(pendingKey);
      this.updateReactionDom(target.id);
    }
  }

  private async toggleChatReaction(msg: ChatMessage, rawContent: string): Promise<void> {
    const chat = this.channelChat;
    if (!chat) return;
    await this.toggleGeoReaction({ id: msg.id, pubkey: msg.pubkey, geohash: chat.geohash }, rawContent, 'chat');
  }

  private async geoPublishRelays(geohash: string): Promise<string[]> {
    await ensureGeoRelays();
    return geohashPublishRelays(geohash);
  }

  private validatePublicReactionRaw(raw: unknown): { event: Event; targetId: string; content: string } | null {
    if (!raw || typeof raw !== 'object') return null;
    const r = raw as Record<string, unknown>;
    if (typeof r.pubkey === 'string' && this.blocked.has(r.pubkey)) return null;
    const eTags = Array.isArray(r.tags) ? (r.tags as unknown[]).filter((t) => Array.isArray(t) && t[0] === 'e' && typeof t[1] === 'string') : [];
    const lastE = eTags[eTags.length - 1] as unknown[] | undefined;
    const targetId = typeof lastE?.[1] === 'string' ? (lastE[1] as string) : '';
    if (!isValidPubkeyHex(typeof r.pubkey === 'string' ? r.pubkey : '') || !/^[0-9a-f]{64}$/.test(targetId)) return null;
    const ev = validateEventShape(raw, { maxContentChars: 128, maxContentBytes: 128, checkFuture: true });
    if (!ev || ev.kind !== KINDS.reaction) return null;
    if (this.deletedPublicReactionIds.has(ev.id)) return null;
    const content = normalizeIncomingReactionContent(ev.content);
    if (!content) return null;
    return { event: ev, targetId, content };
  }

  private applyPublicReactionToMessage(feed: PublicFeed, msg: PublicMessage, event: Event, content: string): boolean {
    if (this.deletedPublicReactionIds.has(event.id)) return false;
    if (!this.addReactionToInfo(msg.reactions, content, event.pubkey, event.id)) return false;
    this.ensureProfiles([event.pubkey]);
    if (this.feedIsActive(feed)) this.updateReactionDom(msg.id);
    return true;
  }

  private attachPendingPublicReactions(feed: PublicFeed, msg: PublicMessage): void {
    void feed;
    const pending = this.publicPendingReactionEvents.get(msg.id);
    if (!pending) return;
    this.publicPendingReactionEvents.delete(msg.id);
    for (const raw of pending) {
      const parsed = this.validatePublicReactionRaw(raw);
      if (parsed && parsed.targetId === msg.id) this.addReactionToInfo(msg.reactions, parsed.content, parsed.event.pubkey, parsed.event.id);
    }
  }

  private ensureReactionSubs(feed: PublicFeed): void {
    if (!this.pool || !this.auth || !this.feedIsActive(feed) || !feed.loaded) return;
    const missing = feed.order.filter((id) => !id.startsWith('local-') && !feed.subscribedReactionTargets.has(id) && feed.items.has(id));
    if (!missing.length) return;
    for (let i = 0; i < missing.length; i += DEFAULTS.reactionTargetBatch) {
      const batch = missing.slice(i, i + DEFAULTS.reactionTargetBatch);
      for (const id of batch) feed.subscribedReactionTargets.add(id);
      const sub = this.pool.subscribe(
        this.settings.relays,
        [{ kinds: [KINDS.reaction], '#e': batch }],
        {
          onevent: (raw) => this.onPublicReactionRaw(feed, raw),
        },
      );
      feed.reactionSubs.push(sub);
    }
  }

  private onPublicReactionRaw(feed: PublicFeed, raw: unknown): void {
    const parsed = this.validatePublicReactionRaw(raw);
    if (!parsed) return;
    const msg = feed.items.get(parsed.targetId);
    if (!msg) {
      if (this.publicPendingReactionEvents.size >= DEFAULTS.maxPendingReactions) return;
      const list = this.publicPendingReactionEvents.get(parsed.targetId) ?? [];
      if (list.length >= DEFAULTS.maxReactionsPerMessage) return;
      list.push(parsed.event);
      this.publicPendingReactionEvents.set(parsed.targetId, list);
      return;
    }
    this.applyPublicReactionToMessage(feed, msg, parsed.event, parsed.content);
  }

  private updateReactionDom(messageId: string): void {
    const content = this.refs?.content;
    if (!content) return;
    const row = content.querySelector<HTMLElement>(`.msg[data-message-id="${CSS.escape(messageId)}"]`);
    if (!row) return;
    const target = row.querySelector<HTMLElement>('.reactions-row');
    if (!target) return;
    const scope = row.dataset.scope;
    let reactions: PublicMessage['reactions'] | undefined;
    let ownKey = this.auth?.pubkey ?? '';
    if (scope === 'notes') {
      const feed = this.activeFeed();
      reactions = feed?.items.get(messageId)?.reactions;
    } else if (scope === 'dm') {
      const peer = row.dataset.peer ?? '';
      reactions = this.dm.convs.get(peer)?.messages.get(messageId)?.reactions;
    } else if (scope === 'chat') {
      reactions = this.geoReactions.get(messageId);
      ownKey = this.channelChat?.ownPubkey ?? ownKey;
    } else if (scope === 'home') {
      reactions = this.geoReactions.get(messageId);
    }
    if (!reactions) return;
    clearEl(target);
    this.fillReactionsRow(target, reactions, messageId, scope === 'dm' ? 'dm' : scope === 'chat' ? 'chat' : scope === 'home' ? 'home' : 'public', ownKey);
  }

  private fillReactionsRow(row: HTMLElement, reactions: PublicMessage['reactions'], targetId: string, scope: 'public' | 'dm' | 'chat' | 'home', ownKey = this.auth?.pubkey ?? ''): void {
    row.hidden = false;
    for (const [content, map] of reactions.byContent) {
      if (!map.size || this.isWordFiltered(content)) continue;
      // Remove reactions from blocked authors.
      let count = 0;
      let mine = false;
      for (const pk of map.keys()) {
        if (this.blocked.has(pk)) continue;
        count++;
        if (pk === ownKey) mine = true;
      }
      if (!count) continue;
      const pendingKey = `${scope}:${targetId}:${content}`;
      const pending = this.reactionPending.has(pendingKey);
      const chip = createEl('button', {
        class: `reaction-chip${mine ? ' mine' : ''}${pending ? ' pending' : ''}`,
        type: 'button',
        title: `React ${content}${mine ? ' (click to remove your reaction)' : ''}`,
        attrs: {
          'aria-label': `${content} ${count} reaction${count === 1 ? '' : 's'}${mine ? ', including yours' : ''}${pending ? ', pending' : ''}`,
          'aria-pressed': mine ? 'true' : 'false',
          'aria-busy': pending ? 'true' : 'false',
        },
        dataset: { action: 'reaction', reaction: content },
      });
      chip.append(createEl('span', { class: 'reaction-emoji', text: content }), createEl('span', { class: 'reaction-count', text: String(count) }));
      row.append(chip);
    }
    row.hidden = row.childElementCount === 0;
  }

  private toggleReactionPending(scope: 'public' | 'dm' | 'chat', targetId: string, content: string, on: boolean): void {
    const key = `${scope}:${targetId}:${content}`;
    if (on) this.reactionPending.add(key);
    else this.reactionPending.delete(key);
    this.updateReactionDom(targetId);
  }

  // ───────────────────────────── media DOM helpers ─────────────────────────────

  private buildMediaSection(attachments: MediaAttachment[], _msgId: string): HTMLElement | null {
    if (!attachments.length) return null;
    const wrap = createEl('div', { class: 'attachments' });
    for (const att of attachments) {
      wrap.append(this.buildMediaCard(att));
    }
    return wrap;
  }

  private buildMediaCard(att: MediaAttachment): HTMLElement {
    const card = createEl('div', { class: `media-card media-${att.kind}`, dataset: { mediaId: att.id } });
    if (att.kind === 'file') {
      const row = createEl('div', { class: 'file-card' });
      const ico = createEl('span', { class: 'file-icon', attrs: { 'aria-hidden': 'true' } });
      ico.append(icon('file', 18));
      const meta = createEl('div', { class: 'file-meta' });
      meta.append(createEl('span', { class: 'file-name', text: att.filename ?? mediaTypeLabel(att) }), createEl('span', { class: 'file-host', text: att.host }));
      const link = createEl('a', { class: 'file-open', text: 'Open', attrs: { href: att.url, target: '_blank', rel: 'noopener noreferrer nofollow', referrerpolicy: 'no-referrer', 'aria-label': `Open file ${att.filename ?? att.host} in a new tab` } });
      row.append(ico, meta, link);
      card.append(row);
      return card;
    }
    this.fillMediaPlaceholder(card, att);
    return card;
  }

  private fillMediaPlaceholder(card: HTMLElement, att: MediaAttachment): HTMLButtonElement {
    const placeholder = createEl('div', { class: 'media-placeholder' });
    const label = att.kind === 'bitchat' ? `Load ${att.bitchatKind ?? 'encrypted media'}` : `Load ${att.kind}`;
    const btn = button(label, {
      class: 'btn media-load-btn',
      icon: icon(att.kind === 'image' ? 'image' : att.kind === 'audio' ? 'volume' : 'play', 15),
      title: `Loads from ${att.host} only when you click`,
      onClick: () => {
        void this.loadMediaIntoCard(card, att);
      },
    });
    placeholder.append(btn);
    const metaBits = [att.host];
    if (att.bitchat) metaBits.push(att.bitchat.m.split('/')[1]?.toUpperCase() ?? 'media', `${(att.bitchat.s / 1024).toFixed(0)} KB`);
    else metaBits.push(att.mime ?? mediaTypeLabel(att));
    placeholder.append(createEl('div', { class: 'media-meta', text: metaBits.join(' · ') }));
    if (att.alt) placeholder.append(createEl('div', { class: 'media-alt', text: att.alt }));
    card.append(placeholder);
    return btn;
  }

  private detachCardMedia(card: HTMLElement): boolean {
    const cleanup = this.mediaCardCleanup.get(card);
    if (!cleanup) return false;
    this.mediaCardCleanup.delete(card);
    const idx = this.mediaCleanup.indexOf(cleanup);
    if (idx >= 0) this.mediaCleanup.splice(idx, 1);
    try {
      cleanup();
    } catch {
      // ignore
    }
    return true;
  }

  private releaseCardMedia(card: HTMLElement, decrementCount: boolean): void {
    const hadCleanup = this.detachCardMedia(card);
    card.classList.remove('is-loaded');
    if (hadCleanup && decrementCount) this.loadedMediaCount = Math.max(0, this.loadedMediaCount - 1);
  }

  private hideLoadedMediaCard(card: HTMLElement, att: MediaAttachment): void {
    this.releaseCardMedia(card, true);
    clearEl(card);
    const loadBtn = this.fillMediaPlaceholder(card, att);
    loadBtn.focus({ preventScroll: true });
  }

  private showMediaError(card: HTMLElement, att: MediaAttachment, message: string): void {
    clearEl(card);
    const box = createEl('div', { class: 'media-error', role: 'alert' });
    box.append(icon('info', 15), createEl('span', { text: message }));
    const actions = createEl('div', { class: 'media-error-actions' });
    actions.append(
      button('Retry', {
        class: 'btn tiny',
        icon: icon('retry', 12),
        onClick: () => {
          clearEl(card);
          card.append(this.buildMediaCardInnerRetry(att, card));
        },
      }),
    );
    if (att.kind !== 'bitchat') {
      actions.append(createEl('a', { class: 'btn tiny ghost', text: 'Open original', attrs: { href: att.url, target: '_blank', rel: 'noopener noreferrer nofollow', referrerpolicy: 'no-referrer' } }));
    }
    box.append(actions);
    card.append(box);
  }

  private buildMediaCardInnerRetry(att: MediaAttachment, card: HTMLElement): HTMLElement {
    // Recreate the placeholder then immediately load (click retry is an explicit user action).
    const fresh = this.buildMediaCard(att);
    queueMicrotask(() => {
      void this.loadMediaIntoCard(card, att);
    });
    void fresh;
    return createEl('div', { class: 'media-placeholder' }, createEl('span', { class: 'muted', text: 'Reloading...' }));
  }

  private cleanupMediaEl(el: HTMLMediaElement, revoke?: () => void): () => void {
    return () => {
      try {
        el.pause();
      } catch {
        // ignore
      }
      el.removeAttribute('src');
      try {
        el.load();
      } catch {
        // ignore
      }
      revoke?.();
    };
  }

  private pauseOtherMedia(except: HTMLMediaElement): void {
    const root = this.refs?.content;
    if (!root) return;
    for (const el of root.querySelectorAll<HTMLMediaElement>('audio, video')) {
      if (el !== except) {
        try {
          el.pause();
        } catch {
          // ignore
        }
      }
    }
  }

  private async loadMediaIntoCard(card: HTMLElement, att: MediaAttachment): Promise<void> {
    if (!card.isConnected) return;
    if (this.loadedMediaCount >= DEFAULTS.maxLoadedMedia) {
      this.showMediaError(card, att, 'Preview limit reached for this view. Refresh or switch views to unload previews.');
      return;
    }
    clearEl(card);
    const loading = createEl('div', { class: 'media-loading', role: 'status' });
    loading.append(createEl('span', { class: 'spinner tiny', attrs: { 'aria-hidden': 'true' } }), createEl('span', { text: att.kind === 'bitchat' ? 'Downloading and verifying...' : 'Loading...' }));
    card.append(loading);
    const session = this.session;

    if (att.kind === 'bitchat' && att.bitchat) {
      try {
        const plain = await (await import('./nostr/embedded')).decryptBitchatMedia(att.bitchat);
        if (session !== this.session || !card.isConnected) return;
        this.loadedMediaCount++;
        const blob = new Blob([plain.slice().buffer], { type: att.mime ?? 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        this.renderLoadedMedia(card, att, url, () => URL.revokeObjectURL(url));
      } catch (err) {
        if (session !== this.session || !card.isConnected) return;
        this.showMediaError(card, att, err instanceof Error ? err.message : 'Encrypted media could not be loaded.');
      }
      return;
    }

    this.loadedMediaCount++;
    this.renderLoadedMedia(card, att, att.url, undefined, 0);
  }

  private renderLoadedMedia(card: HTMLElement, att: MediaAttachment, src: string, revoke?: () => void, fallbackIndex = 0): void {
    // A fallback replaces the previous attempt inside the same card; drop its cleanup without touching the count.
    this.detachCardMedia(card);
    clearEl(card);
    const session = this.session;
    const mediaBox = createEl('div', { class: 'media-loaded' });
    let el: HTMLImageElement | HTMLMediaElement;
    const onError = () => {
      if (!card.isConnected || session !== this.session || !card.classList.contains('is-loaded')) return;
      const next = att.fallback[fallbackIndex];
      if (next) {
        this.renderLoadedMedia(card, att, next, undefined, fallbackIndex + 1);
        return;
      }
      this.releaseCardMedia(card, true);
      this.showMediaError(card, att, att.kind === 'image' ? 'Image could not be loaded from this host.' : 'Media could not be played from this host.');
    };
    if (att.kind === 'image' || (att.kind === 'bitchat' && att.bitchatKind === 'image')) {
      const img = createEl('img', { class: 'media-img', attrs: { alt: att.alt ?? `Image from ${att.host}`, referrerpolicy: 'no-referrer', decoding: 'async' } }) as HTMLImageElement;
      img.addEventListener('error', onError, { once: true });
      img.src = src;
      el = img;
      mediaBox.append(img);
    } else if (att.kind === 'video') {
      const video = document.createElement('video');
      video.className = 'media-video';
      video.controls = true;
      video.preload = 'none';
      video.playsInline = true;
      video.setAttribute('playsinline', '');
      video.setAttribute('referrerpolicy', 'no-referrer');
      video.addEventListener('error', onError, { once: true });
      video.addEventListener('play', () => this.pauseOtherMedia(video));
      video.src = src;
      el = video;
      mediaBox.append(video);
    } else {
      const audio = document.createElement('audio');
      audio.className = 'media-audio';
      audio.controls = true;
      audio.preload = 'none';
      audio.setAttribute('referrerpolicy', 'no-referrer');
      audio.addEventListener('error', onError, { once: true });
      audio.addEventListener('play', () => this.pauseOtherMedia(audio));
      audio.src = src;
      el = audio;
      mediaBox.append(audio);
    }
    const cleanup = el instanceof HTMLMediaElement ? this.cleanupMediaEl(el, revoke) : () => revoke?.();
    this.mediaCleanup.push(cleanup);
    this.mediaCardCleanup.set(card, cleanup);
    card.classList.add('is-loaded');
    const caption = createEl('div', { class: 'media-caption' });
    caption.append(createEl('span', { class: 'media-caption-name', text: att.filename ?? att.alt ?? mediaTypeLabel(att) }));
    if (att.kind === 'bitchat') {
      // The Blob URL is local; never link to the remote ciphertext blob.
      caption.append(createEl('span', { class: 'media-caption-link', text: 'decrypted locally' }));
    } else {
      caption.append(createEl('a', { class: 'media-caption-link', text: att.host, attrs: { href: att.url, target: '_blank', rel: 'noopener noreferrer nofollow', referrerpolicy: 'no-referrer' } }));
    }
    caption.append(
      button('hide', {
        class: 'btn tiny ghost media-hide-btn',
        title: 'Hide media',
        attrs: { 'aria-label': 'Hide loaded media' },
        onClick: () => this.hideLoadedMediaCard(card, att),
      }),
    );
    mediaBox.append(caption);
    card.append(mediaBox);
  }

  // ───────────────────────────── message rows & rich content ─────────────────────────────

  private appendMessageText(flow: HTMLElement, text: string, actorName: string, id: string): void {
    const chars = Array.from(text);
    const long = chars.length > MESSAGE_PREVIEW_CHARS;
    const expanded = this.expandedMessageIds.has(id);
    const shown = long && !expanded ? `${chars.slice(0, MESSAGE_PREVIEW_CHARS - 3).join('').trimEnd()}...` : text;
    const textEl = createEl('span', { class: 'msg-text' });
    textEl.append(this.renderRichContent(shown, actorName));
    flow.append(textEl);
    if (!long) return;
    flow.append(
      createEl('button', {
        class: 'btn tiny ghost msg-expand-btn',
        type: 'button',
        text: expanded ? 'hide' : 'show',
        title: expanded ? 'Hide full message' : 'Show full message',
        attrs: { 'aria-label': expanded ? 'Hide full message' : 'Show full message', 'aria-expanded': expanded ? 'true' : 'false' },
        dataset: { action: 'toggle-expand', messageId: id },
      }),
    );
  }

  private buildPublicRow(msg: PublicMessage, feed: PublicFeed): HTMLElement | null {
    if (this.shouldHideFilteredMessage(msg.content)) return null;
    const own = msg.pubkey === this.auth?.pubkey;
    const color = userColorIndex(msg.pubkey);
    const dtime = displayTime(msg.created_at);
    const action = this.isActionContent(msg.content);
    const fullTime = formatFullTime(msg.created_at);
    const ariaBase = `Message from ${this.displayName(msg.pubkey, true, msg.nickname)}`;
    const row = createEl('article', {
      class: `msg u${color}${own ? ' own' : ''}${action ? ' action-line' : ''}`,
      tabIndex: 0,
      attrs: { 'aria-label': this.messageAria(ariaBase, msg.created_at) },
      dataset: { messageId: msg.id, author: msg.pubkey, createdAt: String(msg.created_at), day: dayKey(dtime), scope: 'notes', ariaBase },
    });

    const body = createEl('div', { class: 'msg-body' });
    const replyEl = this.buildPublicReplyRef(msg.replyTo, feed);
    if (replyEl) body.append(replyEl);

    const flow = createEl('div', { class: 'msg-flow' });
    if (msg.geohashes.length) {
      const badges = createEl('span', { class: 'origin-badges' });
      for (const g of msg.geohashes.slice(0, 3)) {
        badges.append(
          createEl('button', {
            class: 'origin-badge',
            type: 'button',
            text: `#${g}`,
            title: `Open #${g}`,
            attrs: { 'aria-label': `Open geohash channel ${g}` },
            dataset: { action: 'open-geohash', geohash: g },
          }),
        );
      }
      if (msg.geohashes.length > 3) badges.append(createEl('span', { class: 'origin-more', text: `+${msg.geohashes.length - 3}`, title: msg.geohashes.slice(3).join(', ') }));
      flow.append(badges);
    }
    if (!action) {
      flow.append(this.buildNickButton(msg.pubkey, own, msg.nickname));
    }
    const markerOnly = isStandaloneMediaMarker(msg.content);
    const filtered = !markerOnly && this.isWordFiltered(msg.content) && !this.revealedIds.has(msg.id);
    if (!markerOnly) {
      if (filtered) {
        const textEl = createEl('span', { class: 'msg-text' });
        textEl.append(this.buildFilteredContent(msg.id));
        flow.append(textEl);
      } else {
        this.appendMessageText(flow, msg.content, this.displayName(msg.pubkey, true, msg.nickname), msg.id);
      }
    }
    const time = document.createElement('time');
    time.className = 'msg-time';
    time.dateTime = new Date(msg.created_at * 1000).toISOString();
    time.title = fullTime;
    time.textContent = formatStamp(dtime);
    flow.append(time);
    flow.append(
      createEl('button', {
        class: 'icon-btn ghost msg-more',
        type: 'button',
        text: '...',
        title: 'Message menu',
        attrs: { 'aria-label': `Message menu for ${this.displayName(msg.pubkey, true, msg.nickname)}`, 'aria-haspopup': 'menu' },
        dataset: { action: 'menu' },
      }),
    );
    body.append(flow);
    body.append(this.buildPublicStatusEl(msg.id));

    const reactions = createEl('div', { class: 'reactions-row', dataset: { reactionsFor: msg.id } });
    this.fillReactionsRow(reactions, msg.reactions, msg.id, 'public');
    body.append(reactions);

    if (!filtered) {
      const attachments = extractMedia(msg.content, msg.tags);
      const media = this.buildMediaSection(attachments, msg.id);
      if (media) body.append(media);
    }
    row.append(body);
    return row;
  }

  private buildDmRow(msg: DmMessage, peer: string): HTMLElement | null {
    const own = msg.fromMe;
    const color = userColorIndex(msg.sender);
    const dtime = displayTime(msg.created_at);
    const quoted = parseQuotedReply(msg.content);
    const bodyText = quoted ? quoted.body : msg.content;
    if (this.shouldHideFilteredMessage(bodyText)) return null;
    const action = this.isActionContent(bodyText);
    const fullTime = formatFullTime(msg.created_at);
    const ariaBase = `Message from ${this.displayName(msg.sender)}`;
    const row = createEl('article', {
      class: `msg dm-msg u${color}${own ? ' own' : ''}${action ? ' action-line' : ''}`,
      tabIndex: 0,
      attrs: { 'aria-label': this.messageAria(ariaBase, msg.created_at) },
      dataset: { messageId: msg.id, author: msg.sender, peer, createdAt: String(msg.created_at), day: dayKey(dtime), scope: 'dm', ariaBase },
    });

    const body = createEl('div', { class: 'msg-body' });
    if (quoted) body.append(this.buildQuotedReplyEl(quoted));
    else {
      const replyEl = this.buildDmReplyRef(msg.replyTo, peer);
      if (replyEl) body.append(replyEl);
    }

    const flow = createEl('div', { class: 'msg-flow' });
    if (!action) {
      flow.append(this.buildNickButton(msg.sender, own));
    }
    const markerOnly = isStandaloneMediaMarker(bodyText);
    const filtered = !markerOnly && this.isWordFiltered(bodyText) && !this.revealedIds.has(msg.id);
    if (!markerOnly) {
      if (filtered) {
        const textEl = createEl('span', { class: 'msg-text' });
        textEl.append(this.buildFilteredContent(msg.id));
        flow.append(textEl);
      } else {
        this.appendMessageText(flow, bodyText, this.displayName(msg.sender), msg.id);
      }
    }
    const time = document.createElement('time');
    time.className = 'msg-time';
    time.dateTime = new Date(msg.created_at * 1000).toISOString();
    time.title = fullTime;
    time.textContent = formatStamp(dtime);
    flow.append(time);
    flow.append(
      createEl('button', {
        class: 'icon-btn ghost msg-more',
        type: 'button',
        text: '...',
        title: 'Message menu',
        attrs: { 'aria-label': `Message menu for ${this.displayName(msg.sender)}`, 'aria-haspopup': 'menu' },
        dataset: { action: 'menu' },
      }),
    );
    body.append(flow);
    body.append(this.buildDmStatusEl(msg));

    const reactions = createEl('div', { class: 'reactions-row', dataset: { reactionsFor: msg.id } });
    this.fillReactionsRow(reactions, msg.reactions, msg.id, 'dm');
    body.append(reactions);

    if (!filtered) {
      const rawTags = (msg.rawEvent as { tags?: unknown } | undefined)?.tags;
      const attachments = extractMedia(msg.content, Array.isArray(rawTags) ? (rawTags as string[][]) : []);
      const media = this.buildMediaSection(attachments, msg.id);
      if (media) body.append(media);
    }
    row.append(body);
    return row;
  }

  private buildNickButton(pubkey: string, own: boolean, nicknameOverride?: string): HTMLButtonElement {
    const name = this.displayName(pubkey, true, nicknameOverride);
    const full = this.npubFor(pubkey);
    const b = createEl('button', {
      class: 'nick',
      type: 'button',
      text: name,
      title: `Open profile · ${full}`,
      attrs: { 'aria-label': `Open profile for ${name}${own ? ' (you)' : ''}` },
      dataset: { action: 'profile', pubkey },
    });
    return b;
  }

  private buildFilteredContent(messageId: string): DocumentFragment {
    const frag = document.createDocumentFragment();
    const wrap = createEl('span', { class: 'msg-filtered' });
    wrap.append(icon('eye', 14), createEl('span', { text: 'Hidden by filter' }));
    const reveal = button('reveal', {
      class: 'btn tiny ghost msg-reveal',
      dataset: { action: 'reveal', messageId },
      onClick: () => {
        this.revealedIds.add(messageId);
        this.showToast('Revealed.', 'info', 1800);
      },
    });
    wrap.append(reveal);
    frag.append(wrap);
    return frag;
  }

  private safeHttpUrl(raw: string): string | null {
    try {
      const u = new URL(raw);
      if (u.protocol === 'https:' || u.protocol === 'http:') return raw;
    } catch {
      // ignore
    }
    return null;
  }

  /** Any framed action message "* action *" (emotes, custom actions, incoming actions). */
  private framedActionInner(content: string): string | null {
    const c = content.trim();
    if (!c.startsWith('* ') || !c.endsWith(' *') || c.length < 6) return null;
    const inner = c.slice(2, -2).trim();
    if (!inner || inner.startsWith('*')) return null;
    return inner;
  }

  private isActionContent(text: string): boolean {
    return text.startsWith('/me ') || this.framedActionInner(text) !== null;
  }

  private renderRichContent(text: string, actorName: string): DocumentFragment {
    const frag = document.createDocumentFragment();
    let base = text;
    let trailingStar = false;
    const framed = this.framedActionInner(text);
    if (framed !== null) {
      frag.append(document.createTextNode('* '));
      base = framed;
      trailingStar = true;
    } else if (text.startsWith('/me ')) {
      frag.append(document.createTextNode('* '));
      const actor = createEl('span', { class: 'action-actor', text: this.isWordFiltered(actorName) ? 'someone' : actorName });
      frag.append(actor, document.createTextNode(' '));
      base = text.slice(4);
      trailingStar = true;
    }
    if (!/[@#:]/.test(base)) {
      frag.append(document.createTextNode(base));
      if (trailingStar) frag.append(document.createTextNode(' *'));
      return frag;
    }
    const escapeRe = (x: string): string => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const known = this.mentionHighlightNames(actorName);
    const dynamicMention = known.length ? `@(?:${known.map(escapeRe).join('|')})(?![\\p{L}\\p{N}_#-])` : '';
    const simpleMention = '@[\\p{L}\\p{N}_-]+(?:#[0-9a-fA-F]{4})?';
    const re = new RegExp(`nostr:(npub1[0-9a-z]+|nprofile1[0-9a-z]+)|https?:\\/\\/[^\\s<>"']+|${dynamicMention ? `${dynamicMention}|` : ''}${simpleMention}|#([0-9bcdefghjkmnpqrstuvwxyz]{2,12})`, 'giu');
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(base))) {
      if (m.index > last) frag.append(document.createTextNode(base.slice(last, m.index)));
      const token = m[0];
      if (m[1]) {
        const pk = parsePubkeyInput(m[1]);
        if (pk) {
          this.ensureProfiles([pk]);
          const label = this.mentionLabel(pk);
          const mention = createEl('button', {
            class: 'mention',
            type: 'button',
            text: label,
            title: `Open profile for ${label}`,
            attrs: { 'aria-label': `Mentioned user ${label}. Open profile.` },
            dataset: { action: 'profile', pubkey: pk },
          });
          frag.append(mention);
        } else {
          frag.append(document.createTextNode(token));
        }
      } else if (m[2]) {
        const prev = m.index > 0 ? base[m.index - 1]! : '';
        const next = base[m.index + token.length] ?? '';
        if ((prev && /[A-Za-z0-9_/#&]/.test(prev)) || (next && /[A-Za-z0-9_]/.test(next))) {
          frag.append(document.createTextNode(token));
        } else {
          const g = m[2].toLowerCase();
          frag.append(createEl('button', {
            class: 'mention geohash-link',
            type: 'button',
            text: `#${g}`,
            title: `Open #${g}`,
            attrs: { 'aria-label': `Open geohash channel ${g}` },
            dataset: { action: 'open-geohash', geohash: g },
          }));
        }
      } else if (token.startsWith('@')) {
        const prev = m.index > 0 ? base[m.index - 1]! : '';
        if (prev && !(prev === '(' || prev === '[' || /\s/.test(prev))) {
          frag.append(document.createTextNode(token));
        } else {
          const pk = this.resolvePlainMention(token.slice(1));
          if (pk) {
            const mention = createEl('button', {
              class: 'mention',
              type: 'button',
              text: token,
              title: `Open profile for ${token}`,
              attrs: { 'aria-label': `Mentioned user ${token}. Open profile.` },
              dataset: { action: 'profile', pubkey: pk },
            });
            frag.append(mention);
          } else {
            frag.append(createEl('span', { class: 'mention plain-mention', text: token }));
          }
        }
      } else {
        let url = token;
        let trail = '';
        while (/[),.;:!?\]}]$/.test(url)) {
          trail = url.slice(-1) + trail;
          url = url.slice(0, -1);
        }
        const safe = url.length <= 2048 ? this.safeHttpUrl(url) : null;
        if (safe) {
          const a = createEl('a', {
            class: 'msg-link',
            text: truncateEllipsis(url, 96),
            title: url,
            attrs: { href: url, target: '_blank', rel: 'noopener noreferrer nofollow', referrerpolicy: 'no-referrer' },
          });
          frag.append(a);
          if (trail) frag.append(document.createTextNode(trail));
        } else {
          frag.append(document.createTextNode(token));
        }
      }
      last = m.index + token.length;
    }
    if (last < base.length) frag.append(document.createTextNode(base.slice(last)));
    if (trailingStar) frag.append(document.createTextNode(' *'));
    return frag;
  }

  private buildReplyReference(parentId: string, parentAuthor: string | null, parentContent: string | null): HTMLElement {
    const exists = !!(parentAuthor && parentContent !== null);
    const el = createEl(exists ? 'button' : 'div', {
      class: `reply-ref${exists ? ' is-link' : ''}`,
      type: exists ? 'button' : undefined,
      dataset: { action: 'reply-jump', target: parentId },
      attrs: exists ? { 'aria-label': `Jump to replied message from ${parentAuthor ? this.displayName(parentAuthor) : 'someone'}` } : undefined,
    });
    el.append(createEl('span', { class: 'reply-arrow', text: '->' }));
    if (exists && parentAuthor && parentContent !== null) {
      const name = this.displayName(parentAuthor);
      el.append(createEl('span', { class: 'reply-who', text: `@${name}` }));
      const excerpt = firstLine(parentContent, 96);
      const hidden = this.isWordFiltered(parentContent);
      el.append(createEl('span', { class: 'reply-excerpt', text: `: ${hidden ? 'hidden by filter' : excerpt}` }));
    } else {
      el.append(createEl('span', { class: 'reply-missing', text: `reply to ${parentId.slice(0, 8)} (not loaded)` }));
    }
    return el;
  }

  private buildPublicReplyRef(reply: ReplyRef | undefined, feed: PublicFeed): HTMLElement | null {
    if (!reply) return null;
    const rawParent = feed.items.get(reply.id);
    const parent = rawParent && !this.blocked.has(rawParent.pubkey) ? rawParent : undefined;
    return this.buildReplyReference(reply.id, parent?.pubkey ?? (rawParent ? null : reply.author ?? null), parent ? parent.content : null);
  }

  private buildDmReplyRef(reply: ReplyRef | undefined, peer: string): HTMLElement | null {
    if (!reply) return null;
    const parent = this.dm.convs.get(peer)?.messages.get(reply.id);
    return this.buildReplyReference(reply.id, parent?.sender ?? reply.author ?? null, parent ? parent.content : null);
  }

  private buildPublicStatusEl(id: string): HTMLElement {
    const span = createEl('span', { class: 'msg-status', dataset: { statusFor: id } });
    this.fillPublicStatusEl(span, id);
    return span;
  }

  private fillPublicStatusEl(span: HTMLElement, id: string): void {
    const st = this.publicStatus.get(id);
    if (!st || st.state === 'sent') {
      span.hidden = true;
      clearEl(span);
      return;
    }
    span.hidden = false;
    span.className = `msg-status status-${st.state}`;
    clearEl(span);
    const label = st.state === 'pending' ? st.detail || 'sending...' : `failed: ${st.detail || 'not accepted'}`;
    span.append(createEl('span', { class: 'status-text', text: label, title: st.detail || label }));
    if (st.state === 'failed') {
      if (st.retry) {
        const retry = button('Retry', {
          class: 'status-btn',
          type: 'button',
          title: 'Retry sending the same event',
        });
        retry.addEventListener('click', (ev) => {
          ev.stopPropagation();
          st.retry?.();
        });
        span.append(retry);
      }
      if (st.morePow) {
        const more = button('More PoW', {
          class: 'status-btn',
          type: 'button',
          title: 'Re-mine with more proof of work and retry',
        });
        more.addEventListener('click', (ev) => {
          ev.stopPropagation();
          st.morePow?.();
        });
        span.append(more);
      }
    }
  }

  private updatePublicStatusDom(id: string): void {
    const els = this.refs?.content.querySelectorAll<HTMLElement>(`[data-status-for="${CSS.escape(id)}"]`);
    if (!els) return;
    for (const el of els) this.fillPublicStatusEl(el, id);
  }

  private buildDmStatusEl(msg: DmMessage): HTMLElement {
    const span = createEl('span', { class: `msg-status dm-status ${msg.status === 'pending' ? 'status-pending' : msg.status === 'sent' ? 'status-sent' : 'status-failed'}`, dataset: { dmStatusFor: msg.id } });
    this.fillDmStatusEl(span, msg);
    return span;
  }

  private fillDmStatusEl(span: HTMLElement, msg: DmMessage): void {
    clearEl(span);
    span.className = `msg-status dm-status ${msg.status === 'pending' ? 'status-pending' : msg.status === 'sent' ? 'status-sent' : 'status-failed'}`;
    if (msg.status === 'sent') {
      span.hidden = true;
      return;
    }
    span.hidden = false;
    const text = msg.status === 'pending' ? 'sending...' : `failed: ${msg.statusDetail || 'not accepted'}`;
    span.append(createEl('span', { class: 'status-text', text, title: msg.statusDetail || text }));
    if (msg.status === 'failed') {
      const retry = button('Retry', { class: 'status-btn', type: 'button', title: 'Retry encrypted delivery' });
      retry.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const conv = this.dm.convs.get(msg.peer);
        if (conv && msg.retryAction) msg.retryAction();
      });
      span.append(retry);
    }
  }

  private updateDmStatusDom(msg: DmMessage): void {
    const els = this.refs?.content.querySelectorAll<HTMLElement>(`[data-dm-status-for="${CSS.escape(msg.id)}"]`);
    if (!els) return;
    for (const el of els) this.fillDmStatusEl(el, msg);
  }

  private scrollToMessage(id: string): void {
    const row = this.refs?.content.querySelector<HTMLElement>(`.msg[data-message-id="${CSS.escape(id)}"]`);
    if (!row) {
      this.showToast('Message is not loaded.', 'info', 2400);
      return;
    }
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    row.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' });
    row.classList.add('flash');
    window.setTimeout(() => row.classList.remove('flash'), 1300);
  }

  // ───────────────────────────── DM inbox & wire processing ─────────────────────────────

  private startDmInbox(session: number): void {
    this.dm.sub?.close();
    this.dm.sub = null;
    if (!this.pool || !this.auth || !this.inboxRelays.length) return;
    const since = nowSec() - DEFAULTS.dmLookbackSecs;
    // Per-relay EOSE marker: events before a relay's EOSE are its stored backlog (historical).
    const liveRelays = new Set<string>();
    this.dm.sub = this.pool.subscribe(
      this.inboxRelays,
      [{ kinds: [KINDS.giftWrap], '#p': [this.auth.pubkey], since, limit: 500 }],
      {
        onevent: (raw, relay) => {
          if (session === this.session) this.enqueueDmRaw(raw, !liveRelays.has(relay));
        },
        oneose: (relay) => {
          liveRelays.add(relay);
        },
        onclosed: (_relay, _sub, message) => {
          if (session !== this.session || /auth-required/i.test(message)) return;
          this.dm.error = message ? `Relay closed the DM subscription: ${message}` : 'A relay closed the DM subscription.';
        },
      },
    );
  }

  private restartDmInbox(): void {
    this.dm.error = undefined;
    this.startDmInbox(this.session);
  }

  private async backfillDms(session = this.session): Promise<void> {
    if (!this.pool || !this.auth || !this.inboxRelays.length || this.dm.loading) return;
    this.dm.loading = true;
    this.dm.error = undefined;
    if (this.view === 'dms') this.renderDmsView();
    try {
      const raw = await this.pool.query(
        this.inboxRelays,
        [{ kinds: [KINDS.giftWrap], '#p': [this.auth.pubkey], since: nowSec() - DEFAULTS.dmLookbackSecs, limit: 200 }],
        4200,
      );
      if (session !== this.session) return;
      for (const item of raw) this.enqueueDmRaw(item.event, true);
      this.dm.backfillDone = true;
      const conn = this.pool.connectedCount(this.inboxRelays);
      if (conn.total > 0 && conn.connected === 0) this.dm.error = 'Relays unreachable; showing messages from this session.';
    } catch {
      if (session === this.session) this.dm.error = 'Could not check relays for messages.';
    } finally {
      if (session === this.session) {
        this.dm.loading = false;
        if (this.view === 'dms') this.renderDmsView();
      }
    }
  }

  private rememberWrapped(id: string): boolean {
    if (this.dm.seenWraps.has(id)) return false;
    this.dm.seenWraps.add(id);
    if (this.dm.seenWraps.size > 4000) {
      let n = 1000;
      for (const old of this.dm.seenWraps) {
        this.dm.seenWraps.delete(old);
        if (--n <= 0) break;
      }
    }
    return true;
  }

  private rememberRumor(id: string): boolean {
    if (this.dm.processedRumors.has(id)) return false;
    this.dm.processedRumors.add(id);
    if (this.dm.processedRumors.size > 5000) {
      let n = 1000;
      for (const old of this.dm.processedRumors) {
        this.dm.processedRumors.delete(old);
        if (--n <= 0) break;
      }
    }
    return true;
  }

  private enqueueDmRaw(raw: unknown, historical = false): void {
    if (!raw || typeof raw !== 'object' || !this.auth) return;
    const r = raw as Record<string, unknown>;
    if (r.kind !== KINDS.giftWrap || typeof r.id !== 'string' || !/^[0-9a-f]{64}$/.test(r.id)) return;
    if (typeof r.content !== 'string' || r.content.length > 120_000) return;
    if (!Array.isArray(r.tags)) return;
    let addressed = false;
    for (const t of r.tags) {
      if (Array.isArray(t) && t[0] === 'p' && t[1] === this.auth.pubkey) addressed = true;
    }
    if (!addressed) return;
    if (this.dm.queue.length >= DEFAULTS.maxDmQueue) return;
    if (!this.rememberWrapped(r.id)) return;
    this.dm.queue.push({ raw, historical });
    this.scheduleDmPump();
  }

  private scheduleDmPump(): void {
    if (this.dmQueueTimer !== null) return;
    this.dmQueueTimer = window.setTimeout(() => {
      this.dmQueueTimer = null;
      this.pumpDmQueue();
    }, 0);
  }

  private pumpDmQueue(): void {
    if (!this.auth) return;
    while (this.dm.active < 2 && this.dm.queue.length > 0) {
      const item = this.dm.queue.shift()!;
      this.dm.active++;
      const session = this.session;
      void this.processDmWrap(item.raw, session, item.historical).finally(() => {
        this.dm.active--;
        if (session === this.session && this.dm.queue.length > 0) this.scheduleDmPump();
      });
    }
  }

  private loadDmModule(): Promise<typeof import('./nostr/dm')> {
    return (this.dmModulePromise ??= import('./nostr/dm').then((m) => {
      if (!this.dmReactions) {
        this.dmReactions = new m.DmReactionStore((peer, msg, sender, active) => {
          if (active) this.ensureProfiles([sender]);
          if (this.view === 'dms' && this.dm.activePeer === peer) this.updateReactionDom(msg.id);
        });
      }
      return m;
    }));
  }

  private async processDmWrap(raw: unknown, session: number, historical = false): Promise<void> {
    if (!this.auth || session !== this.session) return;
    const signer = this.auth.signer;
    const me = this.auth.pubkey;
    try {
      // Cheap relevance filter before signature verification.
      if (!raw || typeof raw !== 'object') return;
      const rr = raw as Record<string, unknown>;
      if (rr.kind !== KINDS.giftWrap) return;
      if (this.settings.pow.dmMin > 0) {
        if (typeof rr.id !== 'string' || !Array.isArray(rr.tags) || !rr.tags.every((t) => Array.isArray(t))) return;
        if (!passesPowThreshold({ id: rr.id, tags: rr.tags as string[][] }, this.settings.pow.dmMin)) return;
      }
      const wrap = validateEventShape(raw, {
        maxContentChars: 120_000,
        maxContentBytes: 120_000,
        checkFuture: false,
        maxTags: 12,
        maxTagLength: 1500,
      });
      if (!wrap || wrap.kind !== KINDS.giftWrap) return;
      const pTags = tagValues(wrap.tags, 'p');
      if (!pTags.length || pTags.some((p) => p !== me)) return;
      if (session !== this.session) return;
      const dm = await this.loadDmModule();
      if (session !== this.session || !this.auth) return;

      if (wrap.content.startsWith('v2:')) {
        let rumor: Rumor;
        try {
          const out = await dm.unwrapLegacyWrap(wrap, signer, me);
          rumor = out.rumor;
        } catch {
          return;
        }
        if (session !== this.session) return;
        if (rumor.kind !== KINDS.dm) return;
        const part = dm.participantForRumor(rumor, me);
        if (!part || this.blocked.has(part.peer)) return;
        if (!isPlausibleRumorTime(rumor.created_at)) return;
        const decoded = await dm.decodeEmbeddedDmPayload(rumor.content);
        if (!decoded) return;
        if (session !== this.session) return;
        const control = parseReactionControl(decoded.content);
        if (control) {
          // Compact reaction controls are never displayed as messages and do not notify.
          if (rumor.pubkey === me) return;
          this.dmReactions?.applyCompact(this.dm.convs.get(part.peer), part.peer, control.target, control.emoji, rumor.pubkey, wrap.id, rumor.created_at);
          return;
        }
        const content = decoded.content;
        if (utf8Len(content) > DEFAULTS.maxDmReceiveBytes || !content.trim()) return;
        if (!this.rememberRumor(rumor.id)) return;
        const reply = extractReplyRef(rumor.tags);
        this.ingestDmText({
          id: rumor.id,
          peer: part.peer,
          sender: rumor.pubkey,
          fromMe: rumor.pubkey === me,
          created_at: rumor.created_at,
          historical: historical || rumor.created_at < this.sessionStartedAt,
          content,
          replyTo: reply.eId ? { id: reply.eId } : undefined,
          rawEvent: rumor as unknown as Record<string, unknown>,
          bitchatMessageId: decoded.messageId,
          aliases: [wrap.id, rumor.id, decoded.messageId].filter((x): x is string => !!x),
        });
        return;
      }

      let rumor: Rumor;
      try {
        const out = await dm.unwrapStandardWrap(wrap, signer, me);
        rumor = out.rumor;
      } catch {
        return;
      }
      if (session !== this.session || !this.auth) return;
      if (rumor.kind !== KINDS.dm && rumor.kind !== KINDS.reaction && rumor.kind !== KINDS.delete) return;
      if (!isPlausibleRumorTime(rumor.created_at)) return;
      const part = dm.participantForRumor(rumor, me);
      if (!part || this.blocked.has(part.peer)) return;

      if (rumor.kind === KINDS.dm) {
        const decoded = await dm.decodeEmbeddedDmPayload(rumor.content);
        if (!decoded) return;
        if (session !== this.session) return;
        const xTag = rumor.tags.find((t) => t[0] === 'x' && typeof t[1] === 'string' && t[1].length > 0 && t[1].length <= 128)?.[1];
        const midTag = rumor.tags.find((t) => t[0] === 'bitchat-mid' && typeof t[1] === 'string' && t[1].length > 0 && t[1].length <= 128)?.[1];
        const control = parseReactionControl(decoded.content);
        if (control) {
          if (rumor.pubkey === me) return;
          this.dmReactions?.applyCompact(this.dm.convs.get(part.peer), part.peer, control.target, control.emoji, rumor.pubkey, wrap.id, rumor.created_at);
          return;
        }
        const content = decoded.content;
        if (utf8Len(content) > DEFAULTS.maxDmReceiveBytes || !content.trim()) return;
        if (!this.rememberRumor(rumor.id)) return;
        const reply = extractReplyRef(rumor.tags);
        const aliases = [wrap.id, rumor.id, xTag, midTag, decoded.messageId].filter((x): x is string => !!x);
        this.ingestDmText({
          id: rumor.id,
          peer: part.peer,
          sender: rumor.pubkey,
          fromMe: rumor.pubkey === me,
          created_at: rumor.created_at,
          historical: historical || rumor.created_at < this.sessionStartedAt,
          content,
          replyTo: reply.eId ? { id: reply.eId } : undefined,
          rawEvent: rumor as unknown as Record<string, unknown>,
          nymMessageId: xTag,
          bitchatMessageId: decoded.messageId,
          aliases,
        });
        return;
      }

      if (rumor.kind === KINDS.reaction) {
        const hasP = rumor.tags.some((t) => t[0] === 'p');
        if (!hasP) return;
        const content = normalizeIncomingReactionContent(rumor.content);
        if (!content) return;
        const targets = rumor.tags
          .filter((t) => t[0] === 'e' && typeof t[1] === 'string' && t[1].length > 0 && t[1].length <= 128)
          .map((t) => t[1]!);
        const targetId = targets[targets.length - 1];
        if (!targetId) return;
        if (!this.rememberRumor(rumor.id)) return;
        const action = rumor.tags.some((t) => t[0] === 'action' && t[1] === 'remove') ? 'remove' : 'add';
        this.dmReactions?.applyStandard(this.dm.convs.get(part.peer), part.peer, targetId, content, rumor.pubkey, rumor.id, action, rumor.created_at);
        return;
      }

      // Kind 5: only reaction removal is supported in DMs.
      const targetId = lastETag(rumor.tags);
      if (!targetId) return;
      if (!this.rememberRumor(rumor.id)) return;
      this.dmReactions?.removeByReactionId(part.peer, targetId, rumor.pubkey, this.dm.convs.get(part.peer));
    } catch {
      // Malformed/unsupported/unauthenticated DMs are dropped quietly; nothing is displayed.
    }
  }

  private ingestDmText(p: {
    id: string;
    peer: string;
    sender: string;
    fromMe: boolean;
    created_at: number;
    content: string;
    replyTo?: ReplyRef;
    rawEvent?: Record<string, unknown>;
    historical?: boolean;
    nymMessageId?: string;
    bitchatMessageId?: string;
    aliases?: string[];
  }): void {
    const store = this.dmReactions;
    if (!store) return;
    const conv = this.ensureConversation(p.peer);
    const aliasList = [p.id, p.nymMessageId, p.bitchatMessageId, ...(p.aliases ?? [])].filter((x): x is string => !!x);
    const existing = store.findExistingForText(conv, p, aliasList);
    if (existing) {
      store.mergeAliases(existing, aliasList, p.nymMessageId, p.bitchatMessageId);
      store.resolveForMessage(p.peer, existing);
      if (this.view === 'dms' && this.dm.activePeer === p.peer) this.updateReactionDom(existing.id);
      return;
    }
    const msg: DmMessage = {
      id: p.id,
      peer: p.peer,
      sender: p.sender,
      fromMe: p.fromMe,
      created_at: p.created_at,
      content: p.content,
      kind: 14,
      replyTo: p.replyTo,
      reactions: this.emptyReactions(),
      status: 'sent',
      url: '',
      rawEvent: p.rawEvent,
      ...(p.nymMessageId ? { nymMessageId: p.nymMessageId } : {}),
      ...(p.bitchatMessageId ? { bitchatMessageId: p.bitchatMessageId } : {}),
      ...(aliasList.length > 1 ? { aliases: [...new Set(aliasList.filter((a) => a !== p.id))] } : {}),
    };
    store.resolveForMessage(p.peer, msg);
    this.insertDmMessageSorted(conv, msg);
    this.ensureProfiles([p.sender]);
    const historical = !!p.historical;
    const active = this.view === 'dms' && this.dm.activePeer === p.peer;
    if (active) {
      const thread = this.refs?.content.querySelector<HTMLElement>('.dm-thread-scroll');
      if (this.dmAtBottom(p.peer, thread ?? null)) this.appendDmRowLive(p.peer, msg);
      else if (!historical) {
        conv.unread += 1;
        this.renderDmsView();
      }
    } else if (!p.fromMe && !historical) {
      // Historical backlog replayed on reload is shown read-only in the conversation list,
      // never as unread/toast; only genuinely new arrivals notify.
      conv.unread += 1;
      this.updateDmBadge();
      this.showToast(`Encrypted message from @${this.displayName(p.peer)}`, 'info', 3200, p.peer);
      if (this.view === 'dms') this.renderDmsView();
    }
    if (this.view === 'dms') this.updateChromeTitleOnly();
  }

  private ensureConversation(peer: string): DmConversation {
    let conv = this.dm.convs.get(peer);
    if (!conv) {
      conv = { peer, messages: new Map(), order: [], unread: 0, loaded: true };
      this.dm.convs.set(peer, conv);
      this.ensureProfiles([peer]);
    }
    return conv;
  }

  private insertDmMessageSorted(conv: DmConversation, msg: DmMessage): void {
    if (conv.messages.has(msg.id)) return;
    conv.messages.set(msg.id, msg);
    const t = displayTime(msg.created_at);
    let idx = conv.order.length;
    for (let i = conv.order.length - 1; i >= 0; i--) {
      const other = conv.messages.get(conv.order[i]!);
      if (!other) continue;
      const ot = displayTime(other.created_at);
      if (ot < t || (ot === t && other.id < msg.id)) {
        idx = i + 1;
        break;
      }
      idx = i;
    }
    conv.order.splice(idx, 0, msg.id);
    if (conv.order.length > DEFAULTS.maxMessagesPerView) {
      const drop = conv.order.splice(0, conv.order.length - DEFAULTS.maxMessagesPerView);
      for (const id of drop) conv.messages.delete(id);
    }
  }

  private dmAtBottom(peer: string, el: HTMLElement | null): boolean {
    if (!el) return this.dm.viewPos.get(peer)?.atBottom ?? true;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 64;
  }

  private uniqueRelayUrls(urls: string[]): string[] {
    const out: string[] = [];
    for (const raw of urls) {
      const u = normalizeRelayUrl(raw, false);
      if (u && !out.includes(u)) out.push(u);
    }
    return out;
  }

  /** Pick the newest valid replaceable event of a kind from a multi-relay query result. */
  private newestEventOfKind(raw: { event: unknown }[], pubkey: string, kind: number): Event | null {
    const seen = new Set<string>();
    const candidates: Record<string, unknown>[] = [];
    for (const item of raw) {
      const r = item?.event as Record<string, unknown> | null;
      if (!r || typeof r !== 'object') continue;
      if (r.kind !== kind || r.pubkey !== pubkey) continue;
      if (typeof r.id !== 'string' || !/^[0-9a-f]{64}$/.test(r.id) || seen.has(r.id)) continue;
      seen.add(r.id);
      candidates.push(r);
    }
    candidates.sort((a, b) => (Number(b.created_at) || 0) - (Number(a.created_at) || 0) || String(a.id).localeCompare(String(b.id)));
    const maxFuture = nowSec() + 300;
    for (const cand of candidates.slice(0, 16)) {
      if (typeof cand.created_at !== 'number' || cand.created_at > maxFuture) continue;
      const ev = validateEventShape(cand, { maxContentChars: 2048, maxContentBytes: 2048, checkFuture: false });
      if (ev && ev.kind === kind && ev.pubkey === pubkey) return ev;
    }
    return null;
  }

  private dmRelayListFromEvents(raw: { event: unknown }[], pubkey: string): { relays: string[]; event: Event } | null {
    const newest = this.newestEventOfKind(raw, pubkey, KINDS.dmRelays);
    if (!newest) return null;
    const relays: string[] = [];
    for (const t of newest.tags) {
      if ((t[0] === 'relay' || t[0] === 'r') && typeof t[1] === 'string') {
        const u = normalizeRelayUrl(t[1], false);
        if (u && !relays.includes(u) && relays.length < 8) relays.push(u);
      }
    }
    return { relays, event: newest };
  }

  private nip65RelaysFromEvents(raw: { event: unknown }[], pubkey: string): { read: string[]; write: string[] } {
    const newest = this.newestEventOfKind(raw, pubkey, KINDS.relayList);
    const read: string[] = [];
    const write: string[] = [];
    if (!newest) return { read, write };
    for (const t of newest.tags) {
      if (t[0] !== 'r' || typeof t[1] !== 'string') continue;
      const marker = t[2];
      if (marker !== undefined && marker !== '' && marker !== 'read' && marker !== 'write') continue;
      const u = normalizeRelayUrl(t[1], false);
      if (!u) continue;
      if ((marker === undefined || marker === '') && !read.includes(u) && !write.includes(u)) {
        if (read.length < 8) read.push(u);
        if (write.length < 8) write.push(u);
        continue;
      }
      if (marker !== 'write' && !read.includes(u) && read.length < 8) read.push(u);
      if (marker !== 'read' && !write.includes(u) && write.length < 8) write.push(u);
    }
    return { read, write };
  }

  private async resolveRecipientInbox(pubkey: string, opts: { refresh?: boolean } = {}): Promise<RecipientInbox> {
    if (!this.pool || !this.auth) return { relays: [], hasDmList: false };
    if (pubkey === this.auth.pubkey && this.inboxRelays.length) {
      return { relays: [...this.inboxRelays], hasDmList: true };
    }
    if (opts.refresh) this.recipientInboxCache.delete(pubkey);
    const cached = this.recipientInboxCache.get(pubkey);
    if (cached) {
      const ttl = cached.hasDmList ? 300_000 : 15_000;
      if (Date.now() - cached.at < ttl) {
        return { relays: [...cached.relays], hasDmList: cached.hasDmList };
      }
    }
    const pool = this.pool;
    const base = this.uniqueRelayUrls([...this.settings.relays, ...this.inboxRelays]);
    const state: { dm: { relays: string[]; event: Event } | null; nip65: { read: string[]; write: string[] } } = {
      dm: null,
      nip65: { read: [], write: [] },
    };
    const hasDm = (): boolean => !!state.dm && state.dm.relays.length > 0;

    const absorb = (raw: { event: unknown }[]): void => {
      const foundDm = this.dmRelayListFromEvents(raw, pubkey);
      if (foundDm && foundDm.relays.length && !hasDm()) state.dm = foundDm;
      const foundRelays = this.nip65RelaysFromEvents(raw, pubkey);
      if ((foundRelays.read.length || foundRelays.write.length) && !state.nip65.read.length && !state.nip65.write.length) state.nip65 = foundRelays;
    };
    const query = async (urls: string[], wanted: number[], timeoutMs: number): Promise<void> => {
      if (!urls.length) return;
      try {
        const raw = await pool.query(
          urls,
          wanted.map((kind) => ({ kinds: [kind], authors: [pubkey], limit: 5 })),
          timeoutMs,
        );
        absorb(raw);
      } catch {
        // A failed lookup must never block delivery; built-in relays remain a fallback.
      }
    };

    // Fast path: query currently connected relay sockets first (avoids waiting on known-dead relays).
    const connected = new Set(pool.connectedUrls());
    const connectedBase = base.filter((u) => connected.has(u));
    await query(connectedBase, [KINDS.dmRelays, KINDS.relayList], 900);

    // NIP-17 lists are often published to the recipient's NIP-65 write relays; read relays are the fallback inbox.
    const queryDirectLists = async (timeoutMs: number): Promise<void> => {
      const direct = this.uniqueRelayUrls([...state.nip65.write, ...state.nip65.read]);
      if (direct.length) await query(direct, [KINDS.dmRelays], timeoutMs);
    };
    if (!hasDm()) await queryDirectLists(1000);

    // Ask every other currently connected relay (including geo relays already held open by the global
    // Home collector) for the recipient's DM relay list and NIP-65 relay list.
    if (!hasDm()) {
      const extras = this.uniqueRelayUrls(pool.connectingOrConnectedUrls()).filter((u) => !base.includes(u));
      if (extras.length) {
        await query(extras, [KINDS.dmRelays, KINDS.relayList], 1500);
        if (!hasDm()) await queryDirectLists(1000);
      }
    }

    // Slow last resort: query the full built-in + inbox list (including reconnecting relays) and any
    // NIP-65 relays learned from that pass.
    if (!hasDm()) {
      const disconnectedBase = base.filter((u) => !connected.has(u));
      if (disconnectedBase.length) {
        await query(base, [KINDS.dmRelays, KINDS.relayList], 2000);
        if (!hasDm()) await queryDirectLists(1500);
      }
    }

    const listed = state.dm?.relays ?? [];
    const listedOrNip = this.uniqueRelayUrls([...listed, ...state.nip65.read, ...state.nip65.write]);
    // Always include the built-in relays alongside any listed inbox/read relays: the recipient's inbox
    // subscription may include them, and a stale/dead custom relay list must never prevent delivery.
    const relays = this.uniqueRelayUrls([...listedOrNip, ...this.settings.relays]);
    const result: RecipientInbox = { relays, hasDmList: listed.length > 0 };
    this.recipientInboxCache.set(pubkey, { ...result, at: Date.now() });
    return result;
  }

  private dmEventRelayHint(): string {
    return this.settings.relays[0] ?? '';
  }

  // ───────────────────────────── DM view & rendering ─────────────────────────────

  private openDms(peer?: string): void {
    if (!this.auth) return;
    if (peer) {
      this.openDmConversation(peer);
      return;
    }
    if (this.view === 'dms') {
      if (this.dm.activePeer) {
        this.saveDmViewPos();
        this.saveComposerDraft();
        this.blurComposerSilently();
        this.dm.activePeer = null;
        this.ac = null;
        this.hideAutocomplete();
        this.loadComposerForView();
        this.renderDmsView();
        this.updateChrome();
        this.persistUiState();
        this.focusComposerForMode();
      }
      void this.backfillDms();
      return;
    }
    this.leaveCurrentView();
    this.view = 'dms';
    this.dm.activePeer = null;
    this.loadComposerForView();
    this.renderCurrentView();
    this.updateChrome();
    this.persistUiState();
    this.focusComposerForMode();
    void this.backfillDms();
  }

  private openDmConversation(pubkey: string): boolean {
    if (!this.auth) return false;
    const peer = pubkey.toLowerCase();
    if (!isValidPubkeyHex(peer)) {
      this.showToast('Invalid public key.', 'error');
      return false;
    }
    if (peer === this.auth.pubkey) {
      this.showToast('You cannot message yourself.', 'error');
      return false;
    }
    this.ensureConversation(peer);
    this.ensureProfiles([peer]);
    this.dismissToastForPeer(peer);
    if (this.view === 'dms') {
      if (this.dm.activePeer === peer) {
        this.renderDmsView();
        return true;
      }
      this.saveDmViewPos();
      this.saveComposerDraft();
      this.blurComposerSilently();
      this.ac = null;
      this.hideAutocomplete();
      this.dm.activePeer = peer;
      const conv = this.dm.convs.get(peer);
      if (conv) conv.unread = 0;
      this.navigationTick++;
      this.loadComposerForView();
      this.renderDmsView();
      this.updateChrome();
      this.persistUiState();
      this.focusComposerForMode();
      this.autoScrollDmThread(peer);
      if (!this.inboxReady) this.updateChrome();
      return true;
    }
    this.leaveCurrentView();
    this.view = 'dms';
    this.dm.activePeer = peer;
    const conv = this.dm.convs.get(peer);
    if (conv) conv.unread = 0;
    this.dm.newDmOpen = false;
    this.loadComposerForView();
    this.renderCurrentView();
    this.updateChrome();
    this.persistUiState();
    this.focusComposerForMode();
    void this.backfillDms();
    return true;
  }

  private autoScrollDmThread(peer: string): void {
    const el = this.refs?.content.querySelector<HTMLElement>('.dm-thread-scroll');
    if (el && this.dm.activePeer === peer) el.scrollTop = el.scrollHeight;
  }

  private submitNewDm(): void {
    const input = this.dm.newDmInput.trim();
    const pk = parsePubkeyInput(input);
    if (!pk) {
      this.dm.newDmError = 'Invalid key. Use an npub, nprofile or 64-character hex key, not a display name.';
      this.renderDmsView();
      return;
    }
    if (pk === this.auth?.pubkey) {
      this.dm.newDmError = 'You cannot message yourself.';
      this.renderDmsView();
      return;
    }
    this.dm.newDmError = undefined;
    this.dm.newDmInput = '';
    this.dm.newDmOpen = false;
    this.openDmConversation(pk);
  }

  private sortedConversations(): DmConversation[] {
    const list = [...this.dm.convs.values()].filter((c) => !this.isBlocked(c.peer));
    const latest = (c: DmConversation): number => {
      const id = c.order[c.order.length - 1];
      const m = id ? c.messages.get(id) : undefined;
      return m ? displayTime(m.created_at) : 0;
    };
    return list.sort((a, b) => latest(b) - latest(a) || a.peer.localeCompare(b.peer));
  }

  private renderDmsView(): void {
    if (!this.refs || !this.auth) return;
    this.runViewCleanups();
    this.runMediaCleanup();
    const content = this.refs.content;
    clearEl(content);
    const layout = createEl('div', { class: `dms-layout${this.dm.activePeer ? ' has-peer' : ''}` });
    content.append(layout);

    // ── conversation list pane ──
    const listPane = createEl('section', { class: 'dm-list-pane', attrs: { 'aria-label': 'Conversations' } });
    const listHead = createEl('div', { class: 'dm-list-head' });
    listHead.append(createEl('h3', { text: 'Direct messages' }));
    const newBtn = button('new', {
      class: 'btn tiny',
      attrs: { 'aria-label': 'New direct message', 'aria-expanded': this.dm.newDmOpen ? 'true' : 'false' },
      onClick: () => {
        this.dm.newDmOpen = !this.dm.newDmOpen;
        this.dm.newDmError = undefined;
        this.renderDmsView();
        if (this.dm.newDmOpen) {
          const inp = listPane.querySelector<HTMLInputElement>('.new-dm-input');
          inp?.focus();
        }
      },
    });
    listHead.append(newBtn);
    listPane.append(listHead);
    if (this.dm.newDmOpen) {
      const form = createEl('form', { class: 'new-dm-form' });
      const inp = createEl('input', {
        class: 'text-input mono new-dm-input',
        type: 'text',
        placeholder: 'npub / nprofile / hex',
        value: this.dm.newDmInput,
        attrs: { 'aria-label': 'Recipient public key', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' },
      });
      inp.addEventListener('input', () => {
        this.dm.newDmInput = inp.value;
      });
      const openBtn = button('open', { class: 'btn tiny primary', type: 'submit', attrs: { 'aria-label': 'Open conversation' } });
      const cancelBtn = button('cancel', {
        class: 'btn tiny ghost',
        onClick: () => {
          this.dm.newDmOpen = false;
          this.dm.newDmError = undefined;
          this.renderDmsView();
        },
      });
      const row = createEl('div', { class: 'new-dm-actions' }, openBtn, cancelBtn);
      form.append(inp, row);
      if (this.dm.newDmError) {
        const err = createEl('div', { class: 'form-error', role: 'alert' });
        err.append(icon('info', 13), createEl('span', { text: this.dm.newDmError }));
        form.append(err);
      }
      form.addEventListener('submit', (ev) => {
        ev.preventDefault();
        this.submitNewDm();
      });
      listPane.append(form);
    }

    const convs = this.sortedConversations();
    const list = createEl('div', { class: 'dm-list', role: 'list' });
    if (!convs.length) {
      const empty = createEl('div', { class: 'dm-list-empty' });
      if (this.dm.loading) {
        empty.append(createEl('span', { class: 'spinner', attrs: { 'aria-hidden': 'true' } }), createEl('span', { text: 'Checking relays...' }));
      } else {
        empty.append(createEl('p', { text: 'No conversations.' }), createEl('p', { class: 'muted', text: 'Start one with :msg <npub> or the new button.' }));
      }
      list.append(empty);
    }
    for (const conv of convs) {
      list.append(this.buildDmListItem(conv));
    }
    listPane.append(list);
    if (this.dm.error) {
      const alert = createEl('div', { class: 'dm-side-error', role: 'status' });
      alert.append(icon('info', 14), createEl('span', { text: this.dm.error }));
      listPane.append(alert);
    }
    layout.append(listPane);

    // ── thread pane ──
    const threadPane = createEl('section', { class: 'dm-thread-pane', attrs: { 'aria-label': 'Conversation' } });
    const peer = this.dm.activePeer;
    if (!peer) {
      const empty = createEl('div', { class: 'dm-empty' });
      const art = createEl('div', { class: 'empty-mark', attrs: { 'aria-hidden': 'true' } });
      art.append(icon('mail', 28));
      empty.append(createEl('h3', { text: 'Direct messages' }), createEl('p', { text: 'Pick a conversation or use :msg <npub>.' }));
      empty.append(
        button('new dm', {
          class: 'btn primary',
          icon: icon('plus', 15),
          onClick: () => {
            this.dm.newDmOpen = true;
            this.renderDmsView();
            this.refs?.content.querySelector<HTMLInputElement>('.new-dm-input')?.focus();
          },
        }),
      );
      threadPane.append(empty);
      layout.append(threadPane);
      return;
    }

    this.ensureConversation(peer);
    const conv = this.dm.convs.get(peer)!;
    this.ensureProfiles([peer]);
    const head = createEl('header', { class: 'dm-thread-head' });
    const back = createEl('button', {
      class: 'icon-btn dm-back',
      type: 'button',
      text: '<',
      title: 'Back',
      attrs: { 'aria-label': 'Back to conversations' },
    });
    back.addEventListener('click', () => this.openDms());
    const initial = Array.from(this.displayName(peer).replace(/^@/, ''))[0]?.toUpperCase() ?? '✦';
    const av = createEl('span', { class: `avatar u${userColorIndex(peer)}`, text: initial, attrs: { 'aria-hidden': 'true' } });
    const who = createEl('div', { class: 'dm-who' });
    who.append(createEl('span', { class: 'dm-name', text: this.displayName(peer) }), createEl('span', { class: 'dm-npub', text: shortNpub(this.npubFor(peer)) }));
    const headActions = createEl('div', { class: 'dm-head-actions' });
    const profileBtn = button('Profile', { class: 'btn tiny ghost', icon: icon('user', 14), onClick: () => this.openProfile(peer) });
    const refreshBtn = button('refresh', {
      class: 'btn tiny ghost dm-refresh',
      title: 'Refresh messages',
      attrs: { 'aria-label': 'Refresh messages' },
      onClick: () => void this.backfillDms(),
    });
    headActions.append(profileBtn, refreshBtn);
    head.append(back, av, who, headActions);
    threadPane.append(head);

    const scroll = createEl('div', { class: 'dm-thread-scroll', role: 'log', attrs: { 'aria-label': `Conversation with ${this.displayName(peer)}`, 'aria-live': 'off' } });
    threadPane.append(scroll);

    if (this.isBlocked(peer)) {
      const blocked = createEl('div', { class: 'dm-blocked' });
      const mark = createEl('div', { class: 'empty-mark', attrs: { 'aria-hidden': 'true' } });
      mark.append(icon('block', 26));
      blocked.append(createEl('h3', { text: `Blocked @${this.displayName(peer)}` }), createEl('p', { text: 'Their messages and reactions are hidden.' }));
      blocked.append(button('unblock', { class: 'btn primary', onClick: () => this.toggleBlock(peer) }));
      scroll.append(blocked);
    } else {
      if (this.dm.error) {
        const err = createEl('div', { class: 'feed-banner', role: 'status' });
        err.append(icon('info', 14), createEl('span', { text: this.dm.error }));
        err.append(button('Retry', { class: 'btn tiny ghost', onClick: () => void this.backfillDms() }));
        scroll.append(err);
      }
      if (!conv.order.length) {
        if (this.dm.loading) {
          scroll.append(this.buildFeedSkeleton(this.newFeed('notes')));
        } else {
          scroll.append(this.buildEmptyDmThread(peer));
        }
      } else {
        let prevDay = '';
        const frag = document.createDocumentFragment();
        for (const id of conv.order) {
          const msg = conv.messages.get(id);
          if (!msg) continue;
          const row = this.buildDmRow(msg, peer);
          if (!row) continue;
          const day = dayKey(displayTime(msg.created_at));
          if (day !== prevDay) {
            prevDay = day;
            frag.append(createEl('div', { class: 'day-sep', attrs: { role: 'separator' } }, createEl('span', { text: dayLabel(displayTime(msg.created_at)) })));
          }
          frag.append(row);
        }
        if (frag.childNodes.length) scroll.append(frag);
        else scroll.append(this.buildEmptyDmThread(peer));
      }
    }

    let raf = 0;
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        this.dm.viewPos.set(peer, { atBottom: this.dmAtBottom(peer, scroll), scrollTop: scroll.scrollTop });
      });
    };
    scroll.addEventListener('scroll', onScroll, { passive: true });
    this.viewCleanups.push(() => {
      scroll.removeEventListener('scroll', onScroll);
      if (raf) cancelAnimationFrame(raf);
    });
    layout.append(threadPane);

    const saved = this.dm.viewPos.get(peer);
    if (saved && !saved.atBottom) scroll.scrollTop = saved.scrollTop;
    else scroll.scrollTop = scroll.scrollHeight;
    conv.unread = 0;
    this.updateDmBadge();
  }

  private buildDmListItem(conv: DmConversation): HTMLElement {
    const peer = conv.peer;
    const name = this.displayName(peer);
    const lastId = conv.order[conv.order.length - 1];
    const last = lastId ? conv.messages.get(lastId) : undefined;
    const active = this.dm.activePeer === peer;
    const item = createEl('button', {
      class: `dm-item${active ? ' is-active' : ''}${conv.unread ? ' has-unread' : ''}`,
      type: 'button',
      attrs: { role: 'listitem', 'aria-current': active ? 'page' : 'false', 'aria-label': `Conversation with ${name}${conv.unread ? `, ${conv.unread} unread` : ''}` },
      onClick: () => this.openDmConversation(peer),
    });
    const initial = Array.from(name.replace(/^@/, ''))[0]?.toUpperCase() ?? '✦';
    const av = createEl('span', { class: `avatar u${userColorIndex(peer)}`, text: initial, attrs: { 'aria-hidden': 'true' } });
    const body = createEl('span', { class: 'dm-item-body' });
    const top = createEl('span', { class: 'dm-item-top' });
    top.append(createEl('span', { class: 'dm-item-name', text: name }));
    if (last) top.append(createEl('span', { class: 'dm-item-time', text: formatStamp(displayTime(last.created_at)), title: formatFullTime(last.created_at) }));
    const preview = createEl('span', { class: 'dm-item-preview' });
    if (last) {
      const hidden = this.isWordFiltered(last.content);
      const raw = hidden ? 'Hidden by word filter' : firstLine(last.content, 72);
      preview.textContent = `${last.fromMe ? 'You: ' : ''}${raw || 'Message'}`;
    } else {
      preview.textContent = 'No messages yet';
    }
    body.append(top, preview);
    item.append(av, body);
    if (conv.unread > 0) item.append(createEl('span', { class: 'dm-unread', text: conv.unread > 99 ? '99+' : String(conv.unread), attrs: { 'aria-label': `${conv.unread} unread` } }));
    return item;
  }

  private buildEmptyDmThread(peer: string): HTMLElement {
    const empty = createEl('div', { class: 'dm-empty-thread' });
    const art = createEl('div', { class: 'empty-mark small', attrs: { 'aria-hidden': 'true' } });
    art.append(icon('lock', 20));
    empty.append(art, createEl('h3', { text: `No messages with @${this.displayName(peer)}` }));
    return empty;
  }

  private appendDmRowLive(peer: string, msg: DmMessage): void {
    const scroll = this.refs?.content.querySelector<HTMLElement>('.dm-thread-scroll');
    if (!scroll) return;
    const row = this.buildDmRow(msg, peer);
    if (!row) return;
    const existingRows = scroll.querySelectorAll<HTMLElement>('.msg[data-message-id]');
    if (!existingRows.length) {
      const saved = { atBottom: true, scrollTop: 0 };
      this.dm.viewPos.set(peer, saved);
      this.renderDmsView();
      this.autoScrollDmThread(peer);
      return;
    }
    const prev = existingRows[existingRows.length - 1]!;
    if (prev.dataset.day !== dayKey(displayTime(msg.created_at))) {
      scroll.append(createEl('div', { class: 'day-sep', attrs: { role: 'separator' } }, createEl('span', { text: dayLabel(displayTime(msg.created_at)) })));
    }
    scroll.append(row);
    const atBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 80;
    if (atBottom || this.dm.viewPos.get(peer)?.atBottom) {
      scroll.scrollTop = scroll.scrollHeight;
      this.dm.viewPos.set(peer, { atBottom: true, scrollTop: scroll.scrollTop });
    }
  }

  private async publishReliableAwait(event: Event, relays: string[], maxAttempts = 2): Promise<PublishSummary> {
    if (!this.pool) return { ok: false, accepted: 0, total: relays.length, detail: 'not connected', results: [] };
    const pub = new RetryPublisher(this.pool, relays, event, { maxAttempts });
    this.addTracker(pub);
    pub.start();
    return pub.done;
  }

  private addTracker(pub: RetryPublisher): void {
    for (const t of [...this.trackers]) if (t.isFinished()) this.trackers.delete(t);
    if (this.trackers.size >= DEFAULTS.maxOutbox) {
      const oldest = this.trackers.values().next().value as RetryPublisher | undefined;
      oldest?.cancel();
      if (oldest) this.trackers.delete(oldest);
    }
    this.trackers.add(pub);
  }

  private createSignedPublicReaction(target: PublicMessage, content: string): Promise<Event> {
    const hint = this.dmEventRelayHint();
    const tags: string[][] = [
      ['e', target.id, hint, target.pubkey],
      ['p', target.pubkey, ...(hint ? [hint] : [])],
      ['k', String(KINDS.text)],
      ['client', 'heaven'],
    ];
    return this.signPublicEvent({ kind: KINDS.reaction, created_at: nowSec(), tags, content }, 'Proof-of-work mining failed for the reaction.');
  }

  private async togglePublicReaction(target: PublicMessage, content: string): Promise<void> {
    if (!this.auth || this.reactionPending.has(`public:${target.id}:${content}`)) return;
    const valid = validateReactionContent(content);
    if (!valid) {
      this.showToast('Reaction must be 1-16 characters (max 64 bytes).', 'error');
      return;
    }
    this.reactionPending.add(`public:${target.id}:${content}`);
    this.updateReactionDom(target.id);
    try {
      const ownId = this.ownReactionId(target.reactions, content);
      if (ownId) {
        const ev = await this.signPublicEvent(
          {
            kind: KINDS.delete,
            created_at: nowSec(),
            tags: [
              ['e', ownId],
              ['k', String(KINDS.reaction)],
            ],
            content: '',
          },
          'Proof-of-work mining failed for the reaction deletion.',
        );
        const res = await this.publishReliableAwait(ev, this.settings.relays, 2);
        if (!res.ok) {
          this.showToast(`Could not remove reaction: ${res.detail}`, 'error');
          return;
        }
        this.removeReactionById(target.reactions, ownId);
        this.deletedPublicReactionIds.add(ownId);
      } else {
        const ev = await this.createSignedPublicReaction(target, valid);
        const res = await this.publishReliableAwait(ev, this.settings.relays, 2);
        if (!res.ok) {
          this.showToast(`Could not send reaction: ${res.detail}`, 'error');
          return;
        }
        this.addReactionToInfo(target.reactions, valid, this.auth.pubkey, ev.id);
      }
    } catch (err) {
      this.showToast(err instanceof Error && /PoW|sign|lock/i.test(err.message) ? 'Reaction could not be signed.' : 'Could not update reaction.', 'error');
    } finally {
      this.reactionPending.delete(`public:${target.id}:${content}`);
      this.updateReactionDom(target.id);
    }
  }

  private async toggleDmReaction(msg: DmMessage, content: string): Promise<void> {
    if (!this.auth || this.reactionPending.has(`dm:${msg.id}:${content}`)) return;
    const valid = validateReactionContent(content);
    if (!valid) {
      this.showToast('Reaction must be 1-16 characters (max 64 bytes).', 'error');
      return;
    }
    this.reactionPending.add(`dm:${msg.id}:${content}`);
    this.updateReactionDom(msg.id);
    try {
      const dm = await this.loadDmModule();
      const own = this.auth.pubkey;
      const ownId = this.ownReactionId(msg.reactions, valid);
      const removing = !!ownId;
      const plan = dm.dmReactionPlan(this.dm.convs.get(msg.peer), msg, valid);
      // Longer custom reactions cannot fit Bitchat's 4-grapheme compact control; the
      // standard NIP-17 kind-7 reaction still goes out for standard/NYM clients.
      const compact = plan.compactAllowed && parseReactionControl(plan.compactText)
        ? { text: plan.compactText, messageId: dm.randomUuidUpper() }
        : undefined;
      let now = nowSec();
      const ownLower = own.toLowerCase();
      const prevTs = this.dmReactions?.standardTimestamp(msg, ownLower, valid);
      if (prevTs !== undefined && now <= prevTs) now = prevTs + 1;
      const reactionRumor = dm.buildDmReactionRumor(own, plan.target, msg.sender, valid, removing, now);
      const res = await this.deliverRumorNow(reactionRumor, msg.peer, this.settings.pow.dmMine, 2, compact);
      if (!res.ok) {
        this.showToast(`${removing ? 'Could not remove' : 'Could not send'} reaction: ${res.detail}`, 'error');
        return;
      }
      this.rememberRumor(reactionRumor.id);
      this.dmReactions?.applyOwnReaction(msg.peer, msg, ownLower, valid, !removing, reactionRumor.id, now);
      if (removing) {
        // Older heaven clients only understand NIP-17 kind-5 reaction deletion.
        const delRumor = dm.buildDmReactionDeleteRumor(own, ownId, msg.peer, now);
        this.rememberRumor(delRumor.id);
        void this.deliverRumorNow(delRumor, msg.peer).catch(() => undefined);
      }
    } catch {
      this.showToast('Could not update reaction.', 'error');
    } finally {
      this.reactionPending.delete(`dm:${msg.id}:${content}`);
      this.updateReactionDom(msg.id);
    }
  }

  /** Build wraps and deliver a rumor; resolves when a peer format is accepted or failed. Used for reactions and control rumors. */
  private async deliverRumorNow(
    rumor: Rumor,
    peer: string,
    powBits = this.settings.pow.dmMine,
    maxAttempts = 2,
    compact?: { text: string; messageId: string },
  ): Promise<PublishSummary> {
    if (!this.auth || !this.pool) return { ok: false, accepted: 0, total: 0, detail: 'no session', results: [] };
    const inbox = await this.resolveRecipientInbox(peer);
    if (!inbox.relays.length) return { ok: false, accepted: 0, total: 0, detail: 'no relays available', results: [] };
    let peerWrap: Event;
    let selfWrap: Event;
    try {
      const dm = await this.loadDmModule();
      const wraps = await dm.buildWrapsForRumor(rumor, this.auth.signer, this.auth.pubkey, peer, powBits);
      peerWrap = wraps.peerWrap;
      selfWrap = wraps.selfWrap;
    } catch (err) {
      return { ok: false, accepted: 0, total: inbox.relays.length, detail: err instanceof Error && err.message ? err.message : 'could not encrypt', results: [] };
    }
    let legacyWrap: Event | null = null;
    if (compact) {
      try {
        const dm = await this.loadDmModule();
        legacyWrap = await dm.buildBitchatLegacyControlPeerWrap(compact.text, compact.messageId, this.auth.signer, this.auth.pubkey, peer, rumor.created_at);
      } catch {
        legacyWrap = null;
      }
    }
    const tasks: Promise<PublishSummary>[] = [this.publishReliableAwait(peerWrap, inbox.relays, maxAttempts)];
    if (legacyWrap) tasks.push(this.publishReliableAwait(legacyWrap, inbox.relays, maxAttempts));
    const summaries = await Promise.all(tasks);
    const summary = summaries.find((r) => r.ok) ?? summaries[0]!;
    if (summary.ok) {
      const own = this.inboxRelays;
      if (own.length && this.pool) {
        const selfPub = new RetryPublisher(this.pool, own, selfWrap, { maxAttempts: 2 });
        this.addTracker(selfPub);
        selfPub.start();
      }
    }
    return summary;
  }

  // ───────────────────────────── sending DMs ─────────────────────────────

  private dmSendBlockReason(peer?: string): string | null {
    if (!this.auth) return 'No active session.';
    const target = peer ?? (this.view === 'dms' ? this.dm.activePeer : null);
    if (!target) return 'Open a conversation first.';
    if (this.isBlocked(target)) return 'You blocked this user. Unblock to send.';
    return null;
  }
  private async sendDmContent(peer: string, content: string, replyId?: string, extraTags?: string[][]): Promise<string | null> {
    const auth = this.auth;
    if (!auth) return 'No session.';
    const block = this.dmSendBlockReason(peer);
    if (block) return block;
    if (!content.trim()) return 'Write a message first.';
    if (utf8Len(content) > DEFAULTS.maxDmContentBytes) return 'Message is too long for a DM (max 8 KB UTF-8).';
    const conv = this.ensureConversation(peer);
    const sharedId = bytesToHexString(randomBytes(32));
    const tags: string[][] = [['p', peer], ['x', sharedId]];
    if (replyId) tags.push(['e', replyId]);
    if (extraTags?.length) tags.push(...extraTags);
    tags.push(['client', 'heaven']);
    // Standard NIP-17 plaintext outbound for every peer (current Bitchat explicitly accepts
    // plaintext NIP-17 rumors and switches to standard replies). Never send embedded or legacy
    // envelopes outbound: standard/other clients would display raw `bitchat1:` bytes.
    const dm = await this.loadDmModule();
    let createdAt = nowSec();
    let rumor = dm.buildRumor(auth.pubkey, KINDS.dm, tags, content, createdAt);
    // Two identical messages in the same second would otherwise share a rumor id and be
    // deduplicated silently by recipients; nudge created_at until the id is unique in this chat.
    for (let bump = 1; conv.messages.has(rumor.id) && bump <= 5; bump++) {
      createdAt = nowSec() + bump;
      rumor = dm.buildRumor(auth.pubkey, KINDS.dm, tags, content, createdAt);
    }
    const msg: DmMessage = {
      id: rumor.id,
      peer,
      sender: auth.pubkey,
      fromMe: true,
      created_at: rumor.created_at,
      content,
      kind: 14,
      replyTo: replyId ? { id: replyId } : undefined,
      reactions: this.emptyReactions(),
      status: 'pending',
      statusDetail: 'preparing...',
      url: '',
      rawEvent: rumor as unknown as Record<string, unknown>,
      nymMessageId: sharedId,
      bitchatMessageId: sharedId,
      aliases: [sharedId],
    };
    this.insertDmMessageSorted(conv, msg);
    this.dmReactions?.resolveForMessage(peer, msg);
    if (this.view === 'dms' && this.dm.activePeer === peer) {
      this.appendDmLocalRow(peer, msg);
    }
    void this.deliverDmText(rumor, peer, msg, this.settings.pow.dmMine);
    return null;
  }

  private appendDmLocalRow(peer: string, msg: DmMessage): void {
    const scroll = this.refs?.content.querySelector<HTMLElement>('.dm-thread-scroll');
    if (!scroll) return;
    const row = this.buildDmRow(msg, peer);
    if (!row) return;
    const rows = scroll.querySelectorAll<HTMLElement>('.msg[data-message-id]');
    if (!rows.length) {
      this.dm.viewPos.set(peer, { atBottom: true, scrollTop: 0 });
      this.renderDmsView();
      this.autoScrollDmThread(peer);
      this.updateChromeTitleOnly();
      return;
    }
    const prev = rows[rows.length - 1]!;
    if (prev.dataset.day !== dayKey(displayTime(msg.created_at))) {
      scroll.append(createEl('div', { class: 'day-sep', attrs: { role: 'separator' } }, createEl('span', { text: dayLabel(displayTime(msg.created_at)) })));
    }
    scroll.append(row);
    scroll.scrollTop = scroll.scrollHeight;
    this.dm.viewPos.set(peer, { atBottom: true, scrollTop: scroll.scrollTop });
    this.updateChromeTitleOnly();
  }

  private async deliverDmText(rumor: Rumor, peer: string, msg: DmMessage, powBits: number, refreshInbox = false): Promise<void> {
    if (!this.auth || !this.pool) return;
    const session = this.session;
    const alive = () => session === this.session && this.auth !== null && this.dm.convs.get(peer)?.messages.get(msg.id) === msg;
    const fail = (detail: string, morePow = false) => {
      if (!alive()) return;
      msg.status = 'failed';
      msg.statusDetail = detail;
      if (morePow) {
        msg.retryAction = () => {
          if (!alive() || msg.status !== 'failed') return;
          msg.status = 'pending';
          msg.statusDetail = `retrying with ${Math.min(32, powBits + 4)} bits`;
          this.updateDmStatusDom(msg);
          void this.deliverDmText(rumor, peer, msg, Math.min(32, powBits + 4), true);
        };
      } else {
        msg.retryAction = () => {
          if (!alive() || msg.status !== 'failed') return;
          msg.status = 'pending';
          msg.statusDetail = 'retrying...';
          this.updateDmStatusDom(msg);
          void this.deliverDmText(rumor, peer, msg, powBits, true);
        };
      }
      this.updateDmStatusDom(msg);
    };

    msg.status = 'pending';
    msg.statusDetail = 'resolving relays';
    this.updateDmStatusDom(msg);
    const inbox = await this.resolveRecipientInbox(peer, { refresh: refreshInbox });
    if (!alive()) return;
    if (!inbox.relays.length) {
      fail('no relays available');
      return;
    }
    msg.statusDetail = powBits > 0 ? `encrypting, mining ${powBits} bits` : 'encrypting';
    this.updateDmStatusDom(msg);
    let wraps: BuiltWraps;
    try {
      const dm = await this.loadDmModule();
      wraps = await dm.buildWrapsForRumor(rumor, this.auth.signer, this.auth.pubkey, peer, powBits);
    } catch (err) {
      if (!alive()) return;
      if (err instanceof MiningCancelledError) fail('mining cancelled');
      else fail(err instanceof Error && err.message ? err.message : 'could not encrypt the message');
      return;
    }
    if (!alive()) return;
    this.dmReactions?.addAliases(msg, [wraps.peerWrap.id, wraps.selfWrap.id]);
    let legacyWrap: Event | null = null;
    try {
      const dm = await this.loadDmModule();
      legacyWrap = await dm.buildBitchatLegacyPeerWrap(rumor, this.auth.signer, this.auth.pubkey, peer, {
        messageId: msg.nymMessageId ?? rumor.id,
      });
      if (legacyWrap) this.dmReactions?.addAliases(msg, [legacyWrap.id]);
    } catch {
      legacyWrap = null;
    }
    if (!alive()) return;
    msg.statusDetail = 'publishing...';
    this.updateDmStatusDom(msg);

    let sent = false;
    let finalizing = false;
    let failedFormats = 0;
    const formatPublishers = legacyWrap ? 2 : 1;
    const handleStatus = (state: OutboxState, detail: string) => {
      if (!alive() || finalizing) return;
      if (state === 'pending') {
        if (sent) return;
        msg.status = 'pending';
        msg.statusDetail = detail;
        this.updateDmStatusDom(msg);
      } else if (state === 'sent') {
        if (sent) return;
        sent = true;
        msg.status = 'sent';
        msg.statusDetail = detail;
        msg.retryAction = undefined;
        this.rememberRumor(rumor.id);
        this.updateDmStatusDom(msg);
      } else {
        if (sent) return;
        failedFormats += 1;
        if (failedFormats < formatPublishers) return;
        finalizing = true;
        fail(detail, /pow/i.test(detail));
      }
    };
    const startPublisher = (event: Event) => {
      if (!this.pool) return;
      const pub = new RetryPublisher(this.pool, inbox.relays, event, { maxAttempts: 4, onStatus: handleStatus });
      this.addTracker(pub);
      pub.start();
    };
    // Standard NIP-44 plaintext wrap for standard clients (Agnostr etc.) and a Bitchat/glub
    // legacy v2 + embedded wrap carrying the same message id for clients that only read v2.
    startPublisher(wraps.peerWrap);
    if (legacyWrap) startPublisher(legacyWrap);

    // Self-copy for other sessions/devices. Failures never block peer delivery.
    const own = this.inboxRelays;
    if (own.length) {
      const selfPub = new RetryPublisher(this.pool, own, wraps.selfWrap, { maxAttempts: 2 });
      this.addTracker(selfPub);
      selfPub.start();
    }
  }

  // ───────────────────────────── toast, clipboard, blocking ─────────────────────────────

  private showToast(text: string, kind: 'info' | 'success' | 'warn' | 'error' = 'info', ms = 4200, dmPeer?: string): void {
    if (this.toastTimer !== null) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    this.toastPeer = dmPeer ?? null;
    clearEl(this.toastRoot);
    const toast = createEl('div', { class: `toast toast-${kind}`, role: kind === 'error' ? 'alert' : 'status', attrs: { 'aria-live': kind === 'error' ? 'assertive' : 'polite' } });
    const glyph = kind === 'success' ? '+' : kind === 'error' ? '!' : kind === 'warn' ? '!' : 'i';
    toast.append(createEl('span', { class: 'glyph toast-glyph', text: glyph, attrs: { 'aria-hidden': 'true' } }), createEl('span', { class: 'toast-text', text }));
    const close = createEl('button', {
      class: 'icon-btn ghost toast-close',
      type: 'button',
      text: 'x',
      title: 'Dismiss',
      attrs: { 'aria-label': 'Dismiss' },
    });
    close.addEventListener('click', () => {
      this.toastPeer = null;
      clearEl(this.toastRoot);
    });
    toast.append(close);
    this.toastRoot.append(toast);
    this.toastTimer = window.setTimeout(() => {
      if (toast.isConnected) toast.remove();
      this.toastPeer = null;
      this.toastTimer = null;
    }, ms);
  }

  /** A new-DM toast is stale as soon as the reader opens that conversation. */
  private dismissToastForPeer(peer: string): void {
    if (this.toastPeer !== peer) return;
    if (this.toastTimer !== null) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    this.toastPeer = null;
    clearEl(this.toastRoot);
  }

  private async copyToClipboard(text: string, okMessage: string): Promise<void> {
    const ok = await safeClipboardCopy(text);
    if (ok) this.showToast(okMessage, 'success', 2200);
    else this.showToast('Clipboard unavailable. Copy the text manually.', 'error', 3800);
  }

  private isBlocked(pubkey: string): boolean {
    return this.blocked.has(pubkey);
  }

  /** Fetch kind-0 profiles for blocked pubkeys so the block list can show real usernames. */
  private async refreshBlockedProfiles(force = false): Promise<void> {
    if (!this.pool || !this.auth) return;
    if (force) this.blockedProfilesForce = true;
    if (this.blockedProfilesInFlight) {
      this.blockedProfilesQueued = true;
      return;
    }
    this.blockedProfilesInFlight = true;
    const session = this.session;
    try {
      do {
        this.blockedProfilesQueued = false;
        const forceNow = this.blockedProfilesForce;
        this.blockedProfilesForce = false;
        if (session !== this.session || !this.pool || !this.auth) return;
        const mod = await this.loadProfileFetch();
        if (session !== this.session || !this.pool || !this.auth) return;
        const res = await mod.refreshBlockedProfiles(
          this.pool,
          {
            blocked: this.blocked,
            profiles: this.profiles,
            requests: this.blockedProfileRequests,
            missing: this.profileMissing,
            relays: () => this.profileFetchRelays(),
            isAlive: () => session === this.session && this.pool !== null && this.auth !== null,
            onProfile: (profile) => this.setProfile(profile),
          },
          forceNow,
        );
        if (session !== this.session) return;
        if (res.changed) this.onProfilesChanged();
        else if (res.fetched) this.refreshBlockedListDom();
      } while (this.blockedProfilesQueued && session === this.session);
    } finally {
      this.blockedProfilesInFlight = false;
      if (session !== this.session) {
        this.blockedProfileRequests.clear();
        this.blockedProfilesQueued = false;
        this.blockedProfilesForce = false;
      } else if (this.blockedProfilesQueued) {
        this.blockedProfilesQueued = false;
        void this.refreshBlockedProfiles();
      }
    }
  }

  private toggleBlock(pubkey: string, nicknameOverride?: string): void {
    if (!this.auth) return;
    if (!isValidPubkeyHex(pubkey)) {
      this.showToast('Invalid public key.', 'error');
      return;
    }
    if (pubkey === this.auth.pubkey) {
      this.showToast('You cannot block yourself.', 'error');
      return;
    }
    const name = this.displayName(pubkey, false, nicknameOverride);
    if (this.blocked.has(pubkey)) {
      this.blocked.delete(pubkey);
      this.blockedNames.delete(pubkey);
      this.blockedProfileRequests.delete(pubkey);
      this.profileMissing.delete(pubkey);
      this.persistBlocked();
      this.showToast(`Unblocked @${name}.`, 'success', 2600);
    } else {
      if (this.blocked.size >= DEFAULTS.maxBlocked) {
        this.showToast(`Block list full (${DEFAULTS.maxBlocked}). Unblock someone first.`, 'error', 4200);
        return;
      }
      const knownName = this.baseName(pubkey, nicknameOverride);
      this.blocked.add(pubkey);
      if (knownName && knownName !== 'anon') this.blockedNames.set(pubkey, knownName);
      this.profileMissing.delete(pubkey);
      this.persistBlocked();
      this.showToast(`Blocked @${name}.`, 'success', 3000);
      void this.refreshBlockedProfiles(true);
    }
    this.afterFilterStateChanged();
  }

  private afterFilterStateChanged(): void {
    if (this.overlay?.type === 'profile') {
      this.renderOverlay();
    } else if (this.overlay) {
      // Settings / Help stay open; lists are refreshed by their own handlers.
    }
    if (this.view === 'home') {
      this.renderHomeFeed();
      this.updateChromeTitleOnly();
    } else if (this.view === 'channel' && this.channelChat) {
      this.rerenderChatPreserving(this.channelChat);
    } else if (this.view === 'notes') {
      const feed = this.activeFeed();
      if (!feed) return;
      const el = this.refs?.content.querySelector<HTMLElement>('.feed-scroll');
      if (el) this.captureFeedScroll(feed, el);
      this.renderFeedView(feed, { restore: true });
      this.updateChromeTitleOnly();
    } else if (this.view === 'dms') {
      this.saveDmViewPos();
      this.renderDmsView();
      this.updateChromeTitleOnly();
    }
    this.updateProfileMini();
    this.renderComposerState();
    this.updateDmBadge();
  }

  // ───────────────────────────── message pop-up menu ─────────────────────────────

  private openMessageMenu(scope: 'notes' | 'chat' | 'dm', msg: PublicMessage | DmMessage | ChatMessage, x: number, y: number, trigger?: HTMLElement | null): void {
    if (!this.auth) return;
    this.closePopup(false);
    this.ac = null;
    this.hideAutocomplete();
    const author = scope === 'dm' ? (msg as DmMessage).sender : scope === 'chat' ? (msg as ChatMessage).pubkey : (msg as PublicMessage).pubkey;
    const feed = scope === 'notes' ? this.activeFeed() ?? undefined : undefined;
    this.popupTrigger = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    this.popup = {
      messageId: msg.id,
      scope,
      feed,
      dmPeer: scope === 'dm' ? (msg as DmMessage).peer : undefined,
      message: msg,
      x,
      y,
      customReactionOpen: false,
      customInput: '',
      customError: undefined,
    };
    void author;
    this.renderPopup();
  }

  private closePopup(restoreFocus = true): void {
    if (!this.popup) return;
    const trigger = this.popupTrigger;
    this.popup = null;
    this.popupTrigger = null;
    clearEl(this.popupRoot);
    if (restoreFocus && trigger && trigger.isConnected) {
      trigger.focus({ preventScroll: true });
    }
  }

  private popupMessageAuthor(): string {
    if (!this.popup) return '';
    if (this.popup.scope === 'dm') return (this.popup.message as DmMessage).sender;
    if (this.popup.scope === 'chat') return (this.popup.message as ChatMessage).pubkey;
    return (this.popup.message as PublicMessage).pubkey;
  }

  private popupCurrentMessage(): { msg: PublicMessage | DmMessage | ChatMessage; feed?: PublicFeed; scope: 'notes' | 'chat' | 'dm' } | null {
    if (!this.popup) return null;
    if (this.popup.scope === 'dm') {
      const peer = this.popup.dmPeer ?? '';
      const msg = this.dm.convs.get(peer)?.messages.get(this.popup.messageId);
      return msg ? { msg, scope: 'dm' } : null;
    }
    if (this.popup.scope === 'chat') {
      const msg = this.channelChat?.messages.get(this.popup.messageId);
      return msg ? { msg, scope: 'chat' } : null;
    }
    const feed = this.activeFeed();
    if (!feed) return null;
    const msg = feed.items.get(this.popup.messageId);
    return msg ? { msg, feed, scope: 'notes' } : null;
  }

  private renderPopup(): void {
    const p = this.popup;
    if (!p) {
      clearEl(this.popupRoot);
      return;
    }
    clearEl(this.popupRoot);
    const sheet = window.innerWidth <= 640;
    const backdrop = createEl('div', { class: 'popup-backdrop', attrs: { 'aria-hidden': 'true' } });
    backdrop.addEventListener('click', () => this.closePopup(true));
    const menu = createEl('div', {
      class: `msg-menu${sheet ? ' sheet' : ''}`,
      role: 'menu',
      attrs: { 'aria-label': 'Message actions', tabindex: '-1' },
    });
    menu.addEventListener('click', (ev) => ev.stopPropagation());
    if (sheet) {
      const handle = createEl('div', { class: 'sheet-handle', attrs: { 'aria-hidden': 'true' } });
      menu.append(handle);
    }

    const author = this.popupMessageAuthor();
    const isOwn = author === this.auth?.pubkey || (p.scope === 'chat' && author === this.channelChat?.ownPubkey);
    const onNotes = p.scope === 'notes';
    const live = this.popupCurrentMessage();

    // Quick reactions (NIP-25; channel reactions carry a g tag on the chat relays)
    const reactWrap = createEl('div', { class: 'menu-reactions' });
    for (const emoji of PRESET_REACTIONS) {
      const b = createEl('button', {
        class: 'quick-react',
        type: 'button',
        text: emoji,
        title: `React ${emoji}`,
        attrs: { 'aria-label': `React with ${emoji}`, role: 'menuitem' },
        dataset: { quickReaction: emoji },
      });
      b.addEventListener('click', () => {
        this.reactToCurrentPopup(emoji, p);
      });
      reactWrap.append(b);
    }
    const customToggle = button('React...', {
      class: `btn tiny ghost quick-react-more${p.customReactionOpen ? ' is-open' : ''}`,
      icon: icon('smile', 14),
      attrs: { 'aria-expanded': p.customReactionOpen ? 'true' : 'false' },
      onClick: () => {
        p.customReactionOpen = !p.customReactionOpen;
        p.customError = undefined;
        this.renderPopup();
        if (p.customReactionOpen) this.popupRoot.querySelector<HTMLInputElement>('.custom-react-input')?.focus();
      },
    });
    reactWrap.append(customToggle);
    menu.append(reactWrap);

    if (p.customReactionOpen) {
      const form = createEl('form', { class: 'custom-react-form' });
      const input = createEl('input', {
        class: 'text-input custom-react-input',
        type: 'text',
        placeholder: 'Emoji or short text',
        value: p.customInput ?? '',
        attrs: { maxlength: String(DEFAULTS.maxReactionCodepoints), 'aria-label': 'Custom reaction', autocomplete: 'off' },
      });
      input.addEventListener('input', () => {
        p.customInput = input.value;
      });
      const add = button('React', { class: 'btn tiny primary', type: 'submit' });
      form.append(input, add);
      form.addEventListener('submit', (ev) => {
        ev.preventDefault();
        const raw = input.value.trim();
        const valid = validateReactionContent(raw);
        if (!valid) {
          p.customError = raw ? 'Use a short emoji or text (max 16 characters, 64 bytes, no control characters).' : 'Enter an emoji or short text first.';
          this.renderPopup();
          this.popupRoot.querySelector<HTMLInputElement>('.custom-react-input')?.focus();
          return;
        }
        this.reactToCurrentPopup(valid, p);
      });
      menu.append(form);
      if (p.customError) {
        const err = createEl('div', { class: 'form-error menu-form-error', role: 'alert' });
        err.append(icon('info', 13), createEl('span', { text: p.customError }));
        menu.append(err);
      }
    }

    menu.append(createEl('div', { class: 'menu-sep', attrs: { role: 'separator' } }));

    const addItem = (label: string, iconName: string, action: () => void, opts: { disabled?: boolean; reason?: string; danger?: boolean; meta?: string } = {}): HTMLButtonElement => {
      const b = createEl('button', {
        class: `menu-item${opts.danger ? ' danger' : ''}`,
        type: 'button',
        disabled: !!opts.disabled,
        role: 'menuitem',
        title: opts.disabled ? opts.reason : undefined,
        attrs: { 'aria-label': opts.disabled && opts.reason ? `${label}: ${opts.reason}` : label, 'aria-disabled': opts.disabled ? 'true' : undefined },
        dataset: { menuAction: action.name || label },
      });
      const ic = createEl('span', { class: 'menu-icon', attrs: { 'aria-hidden': 'true' } });
      ic.append(icon(iconName, 16));
      const tx = createEl('span', { class: 'menu-text' });
      tx.append(createEl('span', { class: 'menu-label', text: label }));
      b.append(ic, tx);
      if (!opts.disabled) b.addEventListener('click', action);
      return b;
    };

    const notesReason = 'Open a channel or DM first';
    const selfReason = 'Not available on your own message';
    const authorIsBlocked = this.blocked.has(author);
    const authorNickname =
      p.scope === 'chat'
        ? ((p.message as ChatMessage).nickname ?? this.geoNicknameFor(author))
        : p.scope === 'notes'
          ? (p.message as PublicMessage).nickname
          : undefined;

    menu.append(
      addItem('Mention', 'at', () => {
        this.closePopup(false);
        this.mentionComposerAuthor(author);
      }, { disabled: onNotes, reason: onNotes ? notesReason : undefined }),
      addItem('Reply', 'reply', () => {
        const cur = this.popupCurrentMessage();
        const snapshot = cur ? { id: cur.msg.id, content: cur.msg.content } : undefined;
        this.closePopup(false);
        this.startReplyToMessage(author, snapshot);
      }, { disabled: onNotes, reason: onNotes ? 'Open a channel or DM to reply' : undefined }),
      addItem('Profile', 'user', () => {
        this.closePopup(false);
        this.openProfile(author);
      }),
      addItem('Hug', 'hug', () => {
        this.closePopup(false);
        void this.sendActionEmote('hug', author).then((err) => {
          if (err) this.showToast(err, 'error');
        });
      }, { disabled: onNotes || isOwn, reason: onNotes ? notesReason : isOwn ? selfReason : undefined }),
      addItem('Slap', 'slap', () => {
        this.closePopup(false);
        void this.sendActionEmote('slap', author).then((err) => {
          if (err) this.showToast(err, 'error');
        });
      }, { disabled: onNotes || isOwn, reason: onNotes ? notesReason : isOwn ? selfReason : undefined }),
      addItem(authorIsBlocked ? 'Unblock' : 'Block', 'block', () => {
        this.closePopup(false);
        this.toggleBlock(author, authorNickname);
      }, { disabled: isOwn, reason: isOwn ? 'You cannot block yourself' : undefined, danger: !authorIsBlocked }),
      addItem('JSON', 'file', () => {
        this.closePopup(false);
        void this.openEventJson(p, live?.msg);
      }),
      addItem('Copy', 'copy', () => {
        const raw = live?.msg.content ?? p.message.content;
        this.closePopup(true);
        void this.copyToClipboard(raw, 'Message copied.');
      }),
    );

    if (onNotes && isOwn) {
      menu.append(
        addItem('Delete', 'trash', () => {
          this.closePopup(false);
          void this.deleteOwnPublicMessage(p.messageId);
        }, { danger: true }),
      );
    }

    this.popupRoot.append(backdrop, menu);

    if (!sheet) {
      const w = menu.offsetWidth || 260;
      const h = menu.offsetHeight || 340;
      let left = p.x;
      let top = p.y + 6;
      if (p.fromButton) {
        left = p.x - w;
        top = p.y + 6;
      }
      left = clamp(left, 8, Math.max(8, window.innerWidth - w - 8));
      if (top + h > window.innerHeight - 8) top = p.y - h - 6;
      top = clamp(top, 8, Math.max(8, window.innerHeight - h - 8));
      menu.style.setProperty('--menu-left', `${Math.round(left)}px`);
      menu.style.setProperty('--menu-top', `${Math.round(top)}px`);
    }
    const first = menu.querySelector<HTMLButtonElement>('.quick-react:not(:disabled), .menu-item:not(:disabled)');
    first?.focus({ preventScroll: true });
  }

  private async openEventJson(p: MessageMenuState, liveMsg?: PublicMessage | DmMessage | ChatMessage): Promise<void> {
    const session = this.session;
    const mod = await import('./ui/eventJson');
    if (session !== this.session || !this.auth) return;
    const formatted = mod.formatEventJson(p.scope, liveMsg ?? p.message, this.channelChat?.geohash ?? '');
    this.openOverlay({ type: 'json', jsonTitle: formatted.title, jsonBody: formatted.body });
  }

  private reactToCurrentPopup(content: string, p: MessageMenuState): void {
    const snapshot = {
      scope: p.scope,
      messageId: p.messageId,
      feed: p.scope === 'notes' ? p.feed ?? this.activeFeed() ?? undefined : undefined,
      peer: p.dmPeer,
    };
    this.closePopup(true);
    void this.applyReactionFromPopupSnapshot(content, snapshot.scope, snapshot.messageId, snapshot.feed, snapshot.peer);
  }

  private async applyReactionFromPopupSnapshot(content: string, scope: 'notes' | 'chat' | 'dm', messageId: string, feed?: PublicFeed, peer?: string): Promise<void> {
    if (scope === 'chat') {
      const msg = this.channelChat?.messages.get(messageId);
      if (!msg) {
        this.showToast('That message is no longer loaded.', 'error');
        return;
      }
      await this.toggleChatReaction(msg, content);
      return;
    }
    if (scope === 'dm') {
      const msg = this.dm.convs.get(peer ?? '')?.messages.get(messageId);
      if (!msg) {
        this.showToast('That message is no longer loaded.', 'error');
        return;
      }
      await this.toggleDmReaction(msg, content);
    } else {
      const f = feed ?? this.activeFeed();
      const msg = f?.items.get(messageId);
      if (!f || !msg) {
        this.showToast('That message is no longer loaded.', 'error');
        return;
      }
      await this.togglePublicReaction(msg, content);
    }
  }

  // ───────────────────────────── message actions ─────────────────────────────

  private mentionComposerAuthor(pubkey: string): void {
    if (this.view !== 'channel' && !(this.view === 'dms' && this.dm.activePeer)) {
      this.showToast('Join a channel or open a DM first.', 'info', 3000);
      return;
    }
    this.insertMentionToken(pubkey);
  }

  private startReplyToMessage(author: string, message?: { id: string; content: string }): void {
    const canReply = (this.view === 'dms' && !!this.dm.activePeer) || (this.view === 'channel' && !!this.channelChat);
    if (!canReply) {
      this.showToast('Open a channel or DM to reply.', 'info', 3000);
      return;
    }
    const current = this.popupCurrentMessage();
    const msg = message ?? (current ? { id: current.msg.id, content: current.msg.content } : null);
    if (!msg) {
      this.showToast('That message is no longer loaded.', 'error');
      return;
    }
    const quoted = parseQuotedReply(msg.content);
    const excerpt = firstLine(quoted ? quoted.body : msg.content, 140);
    this.replyTo = { id: msg.id, author, excerpt };
    this.focusComposer();
    this.renderReplyPreview();
  }

  private async sendActionEmote(kind: 'hug' | 'slap' | 'me', targetPubkey?: string, customAction?: string): Promise<string | null> {
    if (!this.auth) return 'No session.';
    const ownName = this.ownBaseName() || 'anon';
    const framedHug = (targetName: string): string => `* 🫂 ${ownName} syncs neural nets with ${targetName} *`;
    const framedSlap = (targetName: string): string => `* ⚡ ${ownName} overloads ${targetName} with a neural spike *`;
    if (kind === 'me') {
      const action = (customAction ?? '').trim();
      if (!action) return 'Usage: :me <action>';
      if (utf8Len(action) > 500) return 'Action text is too long (max 500 bytes).';
      const content = `* ${ownName} ${action} *`;
      if (this.view === 'channel' && this.channelChat) return await this.sendChatPayload(content, { action: true });
      if (this.view === 'dms' && this.dm.activePeer) return await this.sendDmContent(this.dm.activePeer, content);
      return 'Join a channel or open a DM first.';
    }
    const target = targetPubkey ?? (this.view === 'dms' ? this.dm.activePeer ?? undefined : undefined);
    if (!target) return `Usage: :${kind} [npub|nprofile|hex] (optional in a DM)`;
    if (!isValidPubkeyHex(target)) return 'Invalid public key.';
    if (this.view === 'channel' && this.channelChat) {
      const chat = this.channelChat;
      const selfKey = chat.ownPubkey ?? '';
      if (target === this.auth.pubkey || target === selfKey) return `You cannot ${kind} yourself.`;
      if (this.blocked.has(target)) return `You blocked @${this.displayName(target, false)}. Unblock first.`;
      // Framed action format: "* 🫂 <actor> hugs <target> *" and "* 🐟 <actor> slaps <target> around a bit with a large trout *".
      const targetName = this.chatName(target, undefined, false);
      return await this.sendChatPayload(kind === 'hug' ? framedHug(targetName) : framedSlap(targetName), { action: true });
    }
    if (this.view === 'dms' && this.dm.activePeer) {
      const peer = this.dm.activePeer;
      if (target !== peer) return `In a DM, :${kind} can only target @${this.displayName(peer)}. Omit the name to use them.`;
      // DM action format addresses the selected peer as "you".
      return await this.sendDmContent(peer, kind === 'hug' ? framedHug('you') : framedSlap('you'));
    }
    return 'Join a channel or open a DM first.';
  }

  private async deleteOwnPublicMessage(id: string): Promise<void> {
    if (!this.auth) return;
    const feed = this.activeFeed();
    const msg = feed?.items.get(id);
    if (!feed || !msg) {
      this.showToast('That message is no longer loaded.', 'error');
      return;
    }
    if (msg.pubkey !== this.auth.pubkey) {
      this.showToast('You can only delete your own messages.', 'error');
      return;
    }
    try {
      const ev = await this.auth.signer.signEvent({
        kind: KINDS.delete,
        created_at: nowSec(),
        tags: [
          ['e', msg.id],
          ['k', String(KINDS.text)],
          ['client', 'heaven'],
        ],
        content: '',
      });
      const res = await this.publishReliableAwait(ev, this.settings.relays, 2);
      if (!res.ok) {
        this.showToast(`Could not publish deletion: ${res.detail}`, 'error', 4200);
        return;
      }
      feed.items.delete(id);
      feed.order = feed.order.filter((x) => x !== id);
      this.publicStatus.delete(id);
      this.rerenderFeedPreserving(feed);
      this.updateChromeTitleOnly();
      this.showToast('Deletion requested. Relays may keep copies.', 'success', 3800);
    } catch {
      this.showToast('Could not sign deletion.', 'error');
    }
  }

  // ───────────────────────────── overlays: profile, help ─────────────────────────────

  private openOverlay(state: OverlayState): void {
    this.closePopup(false);
    this.ac = null;
    this.hideAutocomplete();
    if (!this.overlay && document.activeElement instanceof HTMLElement && document.activeElement !== this.refs?.composerInput) {
      this.overlayTrigger = document.activeElement;
    }
    this.overlay = state;
    this.renderOverlay();
  }

  private closeOverlay(): void {
    if (this.identityUi.waiting || this.identityUi.connectSession) this.cancelRemoteWait(false);
    this.identityUi.keyInput = '';
    this.identityUi.error = undefined;
    this.identityUi.revealNsec = false;
    if (this.overlayTrap) {
      this.overlayTrap();
      this.overlayTrap = null;
    }
    this.overlay = null;
    clearEl(this.overlayRoot);
    const trigger = this.overlayTrigger;
    this.overlayTrigger = null;
    if (trigger && trigger.isConnected) trigger.focus({ preventScroll: true });
  }

  private overlayShell(title: string, sub: string, panelClass: string): { overlay: HTMLElement; panel: HTMLElement; body: HTMLElement; header: HTMLElement } {
    clearEl(this.overlayRoot);
    const backdrop = createEl('div', { class: 'overlay-backdrop' });
    backdrop.addEventListener('pointerdown', (ev) => {
      if (ev.target === backdrop) this.closeOverlay();
    });
    const panel = createEl('section', { class: `overlay-panel ${panelClass}`, role: 'dialog', attrs: { 'aria-modal': 'true', 'aria-label': title, tabindex: '-1' } });
    const header = createEl('header', { class: 'overlay-head' });
    const titles = createEl('div', { class: 'overlay-titles' });
    titles.append(createEl('h2', { class: 'overlay-title', text: title }));
    if (sub) titles.append(createEl('p', { class: 'overlay-sub', text: sub }));
    const close = createEl('button', { class: 'icon-btn overlay-close', type: 'button', text: 'x', title: 'Close (Esc)', attrs: { 'aria-label': 'Close (Esc)' } });
    close.addEventListener('click', () => this.closeOverlay());
    header.append(titles, close);
    const body = createEl('div', { class: 'overlay-body' });
    panel.append(header, body);
    backdrop.append(panel);
    this.overlayRoot.append(backdrop);
    if (this.overlayTrap) this.overlayTrap();
    this.overlayTrap = trapFocus(panel);
    return { overlay: backdrop, panel, body, header };
  }

  private async openHelp(): Promise<void> {
    if (this.overlay) return;
    const session = this.session;
    if (!this.helpContent) {
      try {
        this.helpContent = await import('./helpContent');
      } catch {
        return;
      }
    }
    if (session !== this.session || !this.auth || this.overlay) return;
    this.openOverlay({ type: 'help' });
  }

  private isGeoOnlyPubkey(pubkey: string): boolean {
    if (pubkey === this.auth?.pubkey) return false;
    const chat = this.channelChat;
    if (!chat) return false;
    if (chat.ownPubkey === pubkey || chat.participants.has(pubkey)) return true;
    for (const m of chat.messages.values()) if (m.pubkey === pubkey) return true;
    return false;
  }

  private openProfile(pubkey: string): void {
    if (!isValidPubkeyHex(pubkey)) {
      this.showToast('Invalid public key.', 'error');
      return;
    }
    const cached = this.profiles.get(pubkey);
    const geoOnly = this.isGeoOnlyPubkey(pubkey);
    this.openOverlay({
      type: 'profile',
      pubkey,
      profileLoading: !cached && !geoOnly,
      profileRefreshing: !!cached && !geoOnly,
      profileError: geoOnly && !cached ? 'Chat-only identity.' : undefined,
      profileNotFound: geoOnly && !cached,
      avatarLoaded: false,
      bannerLoaded: false,
      avatarError: false,
      bannerError: false,
    });
    if (!geoOnly) this.loadProfileForOverlay(pubkey);
  }

  private async loadProfileForOverlay(pubkey: string): Promise<void> {
    const session = this.session;
    const attemptOverlay = this.overlay;
    const wasLoading = this.overlay?.profileLoading ?? false;
    const before = this.profiles.get(pubkey)?.eventId ?? '';
    const profile = await this.fetchProfileFresh(pubkey);
    if (session !== this.session) return;
    if (this.overlay?.type !== 'profile' || this.overlay.pubkey !== pubkey || this.overlay !== attemptOverlay) return;
    const cached = profile ?? this.profiles.get(pubkey) ?? null;
    this.overlay.profileLoading = false;
    this.overlay.profileRefreshing = false;
    if (!cached) {
      this.overlay.profileNotFound = true;
      this.overlay.profileError = 'No kind-0 profile found on your relays.';
    } else {
      this.overlay.profileNotFound = false;
      this.overlay.profileError = undefined;
    }
    if (!wasLoading && (this.profiles.get(pubkey)?.eventId ?? '') === before) {
      this.overlayRoot.querySelector('.profile-refreshing')?.remove();
      return;
    }
    this.renderOverlay();
  }

  private renderOverlay(): void {
    const ov = this.overlay;
    if (!ov) {
      clearEl(this.overlayRoot);
      return;
    }
    if (ov.type === 'profile') this.renderProfileViewer(ov);
    else if (ov.type === 'help') this.renderHelpOverlay();
    else if (ov.type === 'settings') this.renderSettingsOverlay(ov);
    else if (ov.type === 'confirm') this.renderConfirmOverlay();
    else if (ov.type === 'json') this.renderJsonOverlay(ov);
    else if (ov.type === 'users') this.renderUsersOverlay(ov);
  }

  private renderJsonOverlay(ov: OverlayState): void {
    const { body, header } = this.overlayShell('Event JSON', ov.jsonTitle ?? 'Raw event', 'json-panel');
    const wrap = createEl('div', { class: 'json-view-wrap' });
    const pre = createEl('pre', { class: 'json-view', text: ov.jsonBody ?? '{}', attrs: { tabindex: '0', 'aria-label': 'Event JSON' } });
    const actions = createEl('div', { class: 'form-actions' });
    actions.append(button('copy json', { class: 'btn', onClick: () => void this.copyToClipboard(ov.jsonBody ?? '{}', 'JSON copied.') }));
    wrap.append(pre, actions);
    body.append(wrap);
    header.querySelector<HTMLElement>('.overlay-close')?.focus({ preventScroll: true });
  }

  private renderUsersOverlay(ov: OverlayState): void {
    const chat = this.channelChat;
    const geohash = ov.usersGeohash ?? chat?.geohash ?? '';
    const now = nowSec();
    const people = chat && chat.geohash === geohash ? [...chat.participants.values()].sort((a, b) => b.lastSeen - a.lastSeen) : [];
    const active = people.filter((p) => p.lastSeen >= now - DEFAULTS.geoParticipantCutoffSecs && !this.blocked.has(p.pubkey)).length;
    const { body, header } = this.overlayShell('Users', `#${geohash} · ${active} active · ${people.length} known`, 'users-panel');
    const wrap = createEl('div', { class: 'settings-section users-section' });
    if (!people.length) {
      wrap.append(createEl('h3', { text: `#${geohash}` }), createEl('p', { class: 'settings-note', text: 'No users yet.' }));
    } else {
      wrap.append(createEl('h3', { text: `#${geohash}` }));
      const list = createEl('div', { class: 'setting-list user-list' });
      for (const p of people) {
        if (this.blocked.has(p.pubkey)) continue;
        const row = createEl('div', { class: 'setting-row user-row' });
        const text = createEl('div', { class: 'setting-row-text' });
        const name = this.chatName(p.pubkey, p.nickname, true);
        text.append(createEl('span', { class: 'setting-name user-name', text: name }));
        row.append(
          text,
          createEl('span', { class: `setting-sub user-status${p.lastSeen >= now - DEFAULTS.geoParticipantCutoffSecs ? ' is-active' : ''}`, text: formatLastActive(p.lastSeen, now) }),
        );
        list.append(row);
      }
      wrap.append(list);
    }
    body.append(wrap);
    header.querySelector<HTMLElement>('.overlay-close')?.focus({ preventScroll: true });
  }

  private renderConfirmOverlay(): void {
    const { body, header } = this.overlayShell('Panic wipe', '', 'confirm-panel');
    const box = createEl('div', { class: 'confirm-box' });
    box.append(
      createEl('p', { class: 'confirm-line', text: '! This cannot be undone.' }),
      createEl('p', { class: 'confirm-sub', text: 'Wipes keys, messages, drafts and settings.' }),
    );
    const actions = createEl('div', { class: 'confirm-actions' });
    actions.append(
      button('wipe everything', {
        class: 'btn danger-text',
        onClick: () => {
          this.closeOverlay();
          void this.panicWipe();
        },
      }),
      button('cancel', { class: 'btn', onClick: () => this.closeOverlay() }),
    );
    box.append(actions);
    body.append(box);
    header.querySelector<HTMLElement>('.overlay-close')?.focus({ preventScroll: true });
  }

  private buildOwnProfileEditor(profile: Profile | null): HTMLElement {
    const currentName = profile?.display_name || profile?.name || this.ownBaseName();
    const form = createEl('form', { class: 'profile-edit-form', attrs: { autocomplete: 'off', novalidate: 'true' } });
    form.append(createEl('h4', { text: 'Edit profile' }));
    const label = createEl('label', { class: 'field-label', text: 'Username', attrs: { for: 'own-username' } });
    const input = createEl('input', {
      class: 'text-input',
      id: 'own-username',
      type: 'text',
      value: currentName === 'anon' ? '' : currentName,
      placeholder: 'username',
      attrs: { maxlength: '64', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', 'aria-label': 'Username' },
    });
    const picLabel = createEl('label', { class: 'field-label', text: 'Picture', attrs: { for: 'own-picture' } });
    const picInput = createEl('input', {
      class: 'image-file-input',
      id: 'own-picture',
      type: 'file',
      hidden: true,
      tabIndex: -1,
      attrs: { accept: 'image/jpeg,image/png,image/webp,image/gif,image/bmp', tabindex: '-1', 'aria-label': 'Profile picture image file' },
    }) as HTMLInputElement;
    const picName = createEl('span', { class: 'file-pick-name', text: profile?.picture ? 'keep current picture' : 'no file selected' });
    const picPick = button('choose file', {
      class: 'btn',
      attrs: { 'aria-label': 'Choose profile picture file' },
      onClick: () => picInput.click(),
    });
    const picRow = createEl('div', { class: 'file-pick-row' }, picPick, picName);
    picInput.addEventListener('change', () => {
      const file = picInput.files?.[0];
      if (!file) {
        picName.textContent = profile?.picture ? 'keep current picture' : 'no file selected';
        return;
      }
      picName.textContent = `${stripControlChars(file.name, false).slice(0, 80)} · ${Math.max(1, Math.round(file.size / 1024))} KB`;
    });
    const msgSlot = createEl('div', { class: 'form-msg-slot', role: 'status' });
    const save = button('save', { class: 'btn primary', type: 'submit' });
    let busy = false;
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      if (busy) return;
      const username = this.validateUsernameInput(input.value);
      if (!username.ok) {
        this.setMsg(msgSlot, 'error', username.error);
        return;
      }
      const selected = picInput.files?.[0] ?? null;
      const session = this.session;
      const auth = this.auth;
      busy = true;
      save.disabled = true;
      clearEl(msgSlot);
      void (async () => {
        try {
          let picture: string | undefined;
          if (selected) {
            this.setMsg(msgSlot, 'info', 'Processing and uploading picture...');
            const mod = await import('./nostr/mediaUpload');
            const processed = await mod.processImageFile(selected, { maxDim: 512, maxBytes: 256 * 1024, fallbackName: 'avatar' });
            if (session !== this.session || this.auth !== auth) return;
            picture = await mod.uploadPublicProfilePicture(processed);
            if (session !== this.session || this.auth !== auth) return;
          }
          const err = await this.changeOwnProfileFields({ username: input.value, picture });
          if (session !== this.session) return;
          if (err) this.setMsg(msgSlot, 'error', err);
          else {
            this.showToast('Profile saved.', 'success', 2400);
            this.renderOverlay();
          }
        } catch (err) {
          if (session === this.session) this.setMsg(msgSlot, 'error', err instanceof Error && err.message ? err.message : 'Could not upload picture.');
        } finally {
          busy = false;
          save.disabled = false;
        }
      })();
    });
    form.append(
      label,
      input,
      picLabel,
      picRow,
      picInput,
      save,
      msgSlot,
    );
    return form;
  }

  private renderProfileViewer(ov: OverlayState): void {
    const pubkey = ov.pubkey ?? '';
    const profile = this.profiles.get(pubkey) ?? null;
    const own = pubkey === this.auth?.pubkey;
    const nameRaw = this.rawDisplayName(pubkey);
    const name = this.displayName(pubkey);
    const { panel, body, header } = this.overlayShell('Profile', `${shortNpub(this.npubFor(pubkey))}${profile ? ' · unverified' : ''}`, 'profile-panel');

    // Make the header avatar/profile actions compact on mobile via close button.
    const banner = createEl('div', { class: 'profile-banner' });
    if (profile?.banner) {
      if (ov.bannerLoaded && !ov.bannerError) {
        const img = createEl('img', { class: 'profile-banner-img', attrs: { alt: 'Profile banner', referrerpolicy: 'no-referrer', decoding: 'async' } }) as HTMLImageElement;
        img.loading = 'lazy';
        img.addEventListener('error', () => {
          ov.bannerError = true;
          ov.bannerLoaded = false;
          this.renderOverlay();
        });
        img.src = profile.banner;
        banner.append(img);
      } else {
        const load = button(ov.bannerError ? 'banner failed; retry' : 'load banner', {
          class: 'banner-load',
          icon: icon('image', 14),
          title: 'Loads a remote image from the host',
          onClick: () => {
            ov.bannerError = false;
            ov.bannerLoaded = true;
            this.renderOverlay();
          },
        });
        banner.append(load);
      }
    }
    body.append(banner);

    const identity = createEl('div', { class: 'profile-identity' });
    const avatar = createEl('div', { class: 'profile-avatar-wrap' });
    const initial = Array.from(nameRaw.replace(/^@/, ''))[0]?.toUpperCase() ?? '✦';
    if (profile?.picture && ov.avatarLoaded && !ov.avatarError) {
      const img = createEl('img', { class: 'profile-avatar-img', attrs: { alt: `Avatar of ${nameRaw}`, referrerpolicy: 'no-referrer', decoding: 'async' } }) as HTMLImageElement;
      img.loading = 'lazy';
      img.addEventListener('error', () => {
        ov.avatarError = true;
        ov.avatarLoaded = false;
        this.renderOverlay();
      });
      img.src = profile.picture;
      avatar.append(img);
    } else {
      const av = createEl('span', { class: `avatar xl u${userColorIndex(pubkey)}`, text: initial, attrs: { 'aria-hidden': 'true' } });
      avatar.append(av);
      if (profile?.picture) {
        const load = button(ov.avatarError ? 'retry avatar' : 'load avatar', {
          class: 'avatar-load btn tiny ghost',
          icon: icon('image', 13),
          title: 'Loads a remote image from the host',
          onClick: () => {
            ov.avatarError = false;
            ov.avatarLoaded = true;
            this.renderOverlay();
          },
        });
        avatar.append(load);
      }
    }
    const names = createEl('div', { class: 'profile-names' });
    names.append(createEl('h3', { class: 'profile-name', text: name }));
    const subBits: string[] = [shortNpub(this.npubFor(pubkey))];
    if (profile?.nip05) subBits.push(profile.nip05);
    names.append(createEl('div', { class: 'profile-handle', text: subBits.join(' · ') }));
    if (ov.profileRefreshing) names.append(createEl('span', { class: 'profile-refreshing muted', text: 'refreshing...' }));
    identity.append(avatar, names);
    body.append(identity);

    const actions = createEl('div', { class: 'profile-actions' });
    const dmDisabledReason = own ? 'This is your own profile' : undefined;
    const msgBtn = button('Message', {
      class: 'btn primary',
      icon: icon('mail', 15),
      disabled: !!dmDisabledReason,
      title: dmDisabledReason ?? 'Open an encrypted conversation',
      attrs: dmDisabledReason ? { 'aria-label': `Message: ${dmDisabledReason}` } : undefined,
      onClick: () => {
        this.closeOverlay();
        this.openDmConversation(pubkey);
      },
    });
    const blockBtn = button(this.blocked.has(pubkey) ? 'Unblock' : 'Block', {
      class: `btn${this.blocked.has(pubkey) ? '' : ' ghost danger-text'}`,
      icon: icon('block', 15),
      disabled: own,
      title: own ? 'You cannot block yourself' : this.blocked.has(pubkey) ? 'Unblock this user' : 'Hide this user everywhere in heaven',
      onClick: () => this.toggleBlock(pubkey),
    });
    const copyBtn = button('Copy npub', {
      class: 'btn ghost',
      icon: icon('copy', 15),
      onClick: () => void this.copyToClipboard(this.npubFor(pubkey), 'npub copied.'),
    });
    if (own) actions.append(copyBtn);
    else actions.append(msgBtn, blockBtn, copyBtn);
    body.append(actions);
    if (dmDisabledReason && !own) {
      actions.append(createEl('p', { class: 'profile-action-note', text: `Message unavailable: ${dmDisabledReason}.` }));
    }

    if (own) body.append(this.buildOwnProfileEditor(profile));

    const details = createEl('div', { class: 'profile-details' });
    if (ov.profileLoading) {
      const loading = createEl('div', { class: 'profile-loading', role: 'status' });
      loading.append(createEl('span', { class: 'spinner', attrs: { 'aria-hidden': 'true' } }), createEl('span', { text: 'Loading profile...' }));
      details.append(loading);
      body.append(details);
    } else if (!profile) {
      const missing = createEl('div', { class: 'profile-missing', role: 'status' });
      missing.append(icon('info', 18), createEl('h4', { text: 'No profile' }), createEl('p', { text: ov.profileError ?? 'No kind-0 profile found.' }));
      const retry = button('retry', {
        class: 'btn primary',
        icon: icon('retry', 15),
        onClick: () => {
          ov.profileLoading = true;
          ov.profileError = undefined;
          ov.profileNotFound = false;
          this.renderOverlay();
          void this.loadProfileForOverlay(pubkey);
        },
      });
      missing.append(retry);
      details.append(missing);
      body.append(details);
    } else {
      const aboutRaw = profile.about;
      if (aboutRaw) {
        const aboutHidden = this.isWordFiltered(aboutRaw);
        details.append(
          createEl('div', { class: 'profile-about-wrap' }, createEl('p', { class: 'profile-about', text: aboutHidden ? 'Hidden by word filter.' : aboutRaw })),
        );
      }
      const row = (label: string, value: string, opts: { copy?: string; mono?: boolean; hidden?: boolean } = {}): HTMLElement => {
        const r = createEl('div', { class: 'profile-row' });
        r.append(createEl('span', { class: 'profile-key', text: label }));
        const v = createEl('span', { class: `profile-val${opts.mono ? ' mono' : ''}${opts.hidden ? ' is-hidden-text' : ''}`, text: opts.hidden ? 'Hidden by word filter' : value });
        r.append(v);
        if (opts.copy) {
          r.append(
            button('copy', {
              class: 'btn tiny ghost profile-copy',
              title: `Copy ${label}`,
              attrs: { 'aria-label': `Copy ${label}` },
              onClick: () => void this.copyToClipboard(opts.copy!, `${label} copied.`),
            }),
          );
        }
        return r;
      };
      if (profile.nip05) {
        const hidden = this.isWordFiltered(profile.nip05);
        const r = row('NIP-05', profile.nip05, { copy: hidden ? undefined : profile.nip05, hidden });
        if (!hidden) r.querySelector('.profile-val')?.append(createEl('span', { class: 'unverified-tag', text: 'unverified' }));
        details.append(r);
      }
      if (!own) {
        details.append(row('npub', this.npubFor(pubkey), { copy: this.npubFor(pubkey), mono: true }));
        details.append(row('hex', pubkey, { copy: pubkey, mono: true }));
      }
      if (profile.website) {
        const hidden = this.isWordFiltered(profile.website);
        const r = createEl('div', { class: 'profile-row' });
        r.append(createEl('span', { class: 'profile-key', text: 'Website' }));
        if (hidden) r.append(createEl('span', { class: 'profile-val is-hidden-text', text: 'Hidden by word filter' }));
        else {
          const link = createEl('a', { class: 'profile-val profile-link', text: profile.website, attrs: { href: profile.website, target: '_blank', rel: 'noopener noreferrer nofollow', referrerpolicy: 'no-referrer' } });
          r.append(link);
        }
        details.append(r);
      }
      const ln = profile.lud16 || profile.lud06;
      if (ln) {
        const hidden = this.isWordFiltered(ln);
        details.append(row(profile.lud16 ? 'Lightning address' : 'LNURL', ln, { copy: hidden ? undefined : ln, mono: true, hidden }));
      }
      const metaText = this.settings.hideTimestamps ? 'kind-0 · unverified' : `kind-0 · unverified · ${formatStamp(displayTime(profile.created_at))}`;
      details.append(createEl('p', { class: 'profile-meta', text: metaText, title: this.settings.hideTimestamps ? undefined : formatFullTime(profile.created_at) }));
      const retry = button('refresh', {
        class: 'btn tiny ghost profile-refresh',
        icon: icon('retry', 13),
        onClick: () => {
          ov.profileRefreshing = true;
          this.renderOverlay();
          void this.loadProfileForOverlay(pubkey);
        },
      });
      details.append(retry);
      body.append(details);
    }
    // Focus close button only on initial render if focus is not already inside the panel.
    if (!panel.contains(document.activeElement)) header.querySelector<HTMLElement>('.overlay-close')?.focus({ preventScroll: true });
  }

  private renderHelpOverlay(): void {
    const { body, header } = this.overlayShell('Help', '', 'help-panel');
    const hc = this.helpContent;
    if (!hc) return;
    hc.buildHelpBody(body, header, COMMANDS);
  }

  // ───────────────────────────── settings overlay ─────────────────────────────

  private openSettings(tab: SettingsTab = 'account'): void {
    this.usernameNotice = '';
    this.settingsFolds.clear();
    this.openOverlay({ type: 'settings', settingsTab: tab });
  }

  private afterRelayListChanged(): void {
    this.applyBaseRelays();
    if (this.view === 'notes') {
      if (this.notesFeed.loaded) void this.refreshNotes(false);
      else if (!this.notesFeed.loading) void this.loadNotes(this.session);
    }
  }

  private renderSettingsOverlay(ov: OverlayState): void {
    const tabNames: { id: SettingsTab; label: string }[] = [
      { id: 'account', label: 'account' },
      { id: 'filters', label: 'filters' },
      { id: 'appearance', label: 'appearance' },
      { id: 'privacy', label: 'privacy' },
    ];
    const activeTab = ov.settingsTab && tabNames.some((t) => t.id === ov.settingsTab) ? ov.settingsTab : 'account';
    const { body, panel, header } = this.overlayShell('Settings', '', 'settings-panel');
    const tabs = createEl('div', { class: 'settings-tabs', role: 'tablist', attrs: { 'aria-label': 'Settings sections' } });
    for (const t of tabNames) {
      const b = createEl('button', {
        class: `settings-tab${t.id === activeTab ? ' is-active' : ''}`,
        type: 'button',
        role: 'tab',
        text: t.label,
        attrs: { 'aria-selected': t.id === activeTab ? 'true' : 'false' },
        dataset: { settingsTab: t.id },
      });
      b.addEventListener('click', () => {
        if (activeTab === 'account' && t.id !== 'account') {
          if (this.identityUi.waiting || this.identityUi.connectSession) this.cancelRemoteWait(false);
          this.identityUi.keyInput = '';
          this.identityUi.error = undefined;
          this.identityUi.busy = false;
        }
        ov.settingsTab = t.id;
        this.renderOverlay();
        this.overlayRoot.querySelector<HTMLElement>('.settings-tabs .is-active')?.focus({ preventScroll: true });
        this.overlayRoot.querySelector<HTMLElement>('.settings-tabs .is-active')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
      });
      tabs.append(b);
    }
    const content = createEl('div', { class: 'settings-content', role: 'tabpanel' });
    switch (activeTab) {
      case 'account':
        content.append(this.buildAccountSettings(ov));
        break;
      case 'filters':
        content.append(this.renderFilterSettings());
        break;
      case 'appearance':
        content.append(this.renderAppearanceSettings());
        break;
      case 'privacy':
        content.append(this.renderPrivacySettings());
        break;
    }
    body.append(tabs, content);
    if (!panel.contains(document.activeElement)) {
      const active = tabs.querySelector<HTMLElement>('.is-active');
      if (active) {
        active.focus({ preventScroll: true });
        active.scrollIntoView({ inline: 'nearest', block: 'nearest' });
      } else header.querySelector<HTMLElement>('.overlay-close')?.focus({ preventScroll: true });
    }
  }

  private setMsg(el: HTMLElement, kind: 'error' | 'success' | 'info', text: string): void {
    clearEl(el);
    el.className = `form-msg form-msg-${kind}`;
    el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    el.append(createEl('span', { text }));
  }

  private validateUsernameInput(raw: string): { ok: true; value: string } | { ok: false; error: string } {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: false, error: 'Enter a username.' };
    if (Array.from(trimmed).length > 64) return { ok: false, error: 'Username must be 64 characters or fewer.' };
    if (/[\r\n]/.test(trimmed)) return { ok: false, error: 'Username cannot contain line breaks.' };
    if (stripControlChars(trimmed, false) !== trimmed) return { ok: false, error: 'Username contains control or bidi-override characters.' };
    const normalized = normalizeNickname(trimmed);
    if (!normalized) return { ok: false, error: 'Enter a username.' };
    return { ok: true, value: normalized };
  }

  private validateProfilePictureInput(raw: string): { ok: true; value: string } | { ok: false; error: string } {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: true, value: '' };
    if (trimmed.length > 1000) return { ok: false, error: 'Picture URL must be 1000 characters or fewer.' };
    if (/[\r\n]/.test(trimmed) || stripControlChars(trimmed, false) !== trimmed) return { ok: false, error: 'Picture URL contains invalid characters.' };
    if (!isHttpsUrl(trimmed)) return { ok: false, error: 'Picture URL must be a valid https:// link.' };
    return { ok: true, value: trimmed };
  }

  /** Single consolidated username: geohash `n` tag + kind-0 `name` and `display_name` stay in lockstep. */
  private async changeOwnUsername(rawUsername: string, rawPicture?: string): Promise<string | null> {
    return this.changeOwnProfileFields({ username: rawUsername, picture: rawPicture });
  }

  private async changeOwnProfileFields(fields: { username?: string; picture?: string }): Promise<string | null> {
    if (!this.auth || !this.pool) return 'No session.';
    let username: string | undefined;
    if (fields.username !== undefined) {
      const res = this.validateUsernameInput(fields.username);
      if (!res.ok) return res.error;
      username = res.value;
    }
    let picture: string | undefined;
    if (fields.picture !== undefined) {
      const res = this.validateProfilePictureInput(fields.picture);
      if (!res.ok) return res.error;
      picture = res.value;
    }
    if (username === undefined && picture === undefined) return 'Nothing to update.';
    const fresh = await this.fetchProfileFresh(this.auth.pubkey).catch(() => null);
    const current = fresh ?? this.profiles.get(this.auth.pubkey) ?? null;
    if (!this.auth) return 'No session.';
    const rawObj: Record<string, unknown> = { ...(current?.raw ?? {}) };
    if (username !== undefined) {
      rawObj.name = username;
      rawObj.display_name = username;
    }
    if (picture !== undefined) {
      if (picture) rawObj.picture = picture;
      else delete rawObj.picture;
    }
    const tags: string[][] = (current?.tags ?? []).filter((t) => t[0] !== 'client').map((t) => [...t]);
    tags.push(['client', 'heaven']);
    const createdAt = Math.max(nowSec(), (current?.created_at ?? 0) + 1);
    const content = JSON.stringify(rawObj);
    let ev: Event;
    try {
      ev = await this.auth.signer.signEvent({ kind: KINDS.metadata, created_at: createdAt, tags, content });
    } catch {
      return 'Your signer rejected or could not sign the profile update.';
    }
    const targets = [...this.settings.relays];
    try {
      const raw65 = await this.pool.query(this.settings.relays, [{ kinds: [KINDS.relayList], authors: [this.auth.pubkey], limit: 3 }], 2200);
      const evs: Event[] = [];
      for (const item of raw65) {
        const r = validateEventShape(item.event, { maxContentChars: 2048, maxContentBytes: 2048, checkFuture: false });
        if (r && r.kind === KINDS.relayList && r.pubkey === this.auth.pubkey) evs.push(r);
      }
      const newest = evs.sort((a, b) => b.created_at - a.created_at)[0];
      if (newest) {
        for (const t of newest.tags) {
          if (t[0] === 'r' && typeof t[1] === 'string' && (t[2] === undefined || t[2] === 'write')) {
            const u = normalizeRelayUrl(t[1], false);
            if (u && !targets.includes(u)) targets.push(u);
          }
        }
      }
    } catch {
      // optional outbox improvement only
    }
    const published = await this.publishReliableAwait(ev, targets.slice(0, 12), 2);
    if (!published.ok) return `Could not publish your profile: ${published.detail}`;
    const parsed = parseProfileEvent(ev);
    if (parsed) {
      this.setProfile(parsed);
      if (username !== undefined) {
        this.auth.defaultName = undefined;
        this.usernameNotice = 'Username saved.';
        this.updatePersistedIdentityName(username);
      }
      this.refreshOwnNameUi();
    }
    this.showToast(username !== undefined && picture !== undefined ? 'Profile updated.' : username !== undefined ? 'Username updated.' : 'Profile picture updated.', 'success', 2600);
    return null;
  }

  private settingsFold(id: string, title: string, content: HTMLElement, meta?: string): HTMLElement {
    const details = createEl('details', { class: 'settings-fold', dataset: { fold: id } }) as HTMLDetailsElement;
    details.open = this.settingsFolds.has(id);
    const summary = createEl('summary', { class: 'settings-fold-summary' });
    summary.append(createEl('span', { class: 'settings-fold-title', text: title }));
    if (meta) summary.append(createEl('span', { class: 'settings-fold-meta', text: meta }));
    details.addEventListener('toggle', () => {
      if (details.open) this.settingsFolds.add(id);
      else this.settingsFolds.delete(id);
    });
    const body = createEl('div', { class: 'settings-fold-body' }, content);
    details.append(summary, body);
    return details;
  }

  private buildAccountSettings(_ov: OverlayState): HTMLElement {
    const wrap = createEl('div', { class: 'settings-section account-section' });
    const auth = this.auth;
    if (!auth) return wrap;
    const profile = this.profiles.get(auth.pubkey);
    const name = this.displayName(auth.pubkey);
    wrap.append(createEl('h3', { text: 'Account' }));

    // ── consolidated username ──
    const userForm = createEl('form', { class: 'settings-form username-form', attrs: { autocomplete: 'off' } });
    const currentBase = profile?.display_name || profile?.name || this.ownBaseName();
    const userInput = createEl('input', {
      class: 'text-input',
      id: 'set-username',
      type: 'text',
      value: currentBase === 'anon' ? '' : currentBase,
      placeholder: 'username',
      attrs: { maxlength: '64', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', 'aria-label': 'Username' },
    }) as HTMLInputElement;
    const userMsg = createEl('div', { class: 'form-msg-slot', role: 'status' });
    const userSave = button('save username', { class: 'btn primary', type: 'submit' });
    userForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      userSave.disabled = true;
      clearEl(userMsg);
      void this.changeOwnUsername(userInput.value)
        .then((err) => {
          if (err) this.setMsg(userMsg, 'error', err);
          else if (userInput.isConnected) userInput.value = this.ownBaseName();
        })
        .finally(() => {
          userSave.disabled = false;
        });
    });
    userForm.append(
      createEl('h4', { text: 'Username' }),
      userInput,
      userSave,
      userMsg,
    );
    if (this.usernameNotice) this.setMsg(userMsg, 'success', this.usernameNotice);
    wrap.append(userForm);

    const current = createEl('div', { class: 'identity-card' });
    current.append(
      createEl('div', { class: 'id-line' }, createEl('span', { class: 'id-key', text: 'user' }), createEl('span', { class: 'id-val id-name', text: `@${name}` })),
      createEl('div', { class: 'id-line' }, createEl('span', { class: 'id-key', text: 'signer' }), createEl('span', { class: 'id-val', text: this.signerLabel() + (canExportSecret(auth.signer) && this.identityStoredSecure ? ' · saved locally' : ' · session only') })),
      createEl('div', { class: 'id-line' }, createEl('span', { class: 'id-key', text: 'npub' }), createEl('span', { class: 'id-val mono id-npub', text: auth.npub })),
    );
    current.append(button('copy npub', { class: 'btn tiny ghost', onClick: () => void this.copyToClipboard(auth.npub, 'npub copied.') }));
    if (!profile?.eventId) {
      current.append(createEl('p', { class: 'settings-note', text: 'not published' }));
    }
    wrap.append(createEl('h4', { text: 'Identity' }), current);

    const keysBody = createEl('div', { class: 'keys-fold-body' });
    if (canExportSecret(auth.signer)) {
      const backup = createEl('div', { class: 'identity-backup' });
      backup.append(createEl('h4', { text: 'Secret key' }));
      if (!this.identityUi.revealNsec) {
        backup.append(
          button('reveal secret key', {
            class: 'btn',
            icon: icon('key', 14),
            onClick: () => {
              this.identityUi.revealNsec = true;
              this.renderOverlay();
            },
          }),
        );
      } else {
        let nsec = '';
        try {
          nsec = auth.signer.exportNsec();
        } catch {
          nsec = '';
        }
        const warning = createEl('div', { class: 'key-warning', role: 'note' });
        warning.append(createEl('span', { class: 'glyph', text: '!', attrs: { 'aria-hidden': 'true' } }), createEl('span', { text: 'Anyone with this key controls this account. heaven cannot recover it.' }));
        const code = createEl('code', { class: 'key-code', text: nsec || 'key unavailable' });
        const actions = createEl('div', { class: 'form-actions' });
        actions.append(
          button('copy nsec', { class: 'btn tiny', onClick: () => void this.copyToClipboard(nsec, 'nsec copied.') }),
          button('hide', {
            class: 'btn tiny ghost',
            onClick: () => {
              this.identityUi.revealNsec = false;
              this.renderOverlay();
            },
          }),
        );
        backup.append(warning, code, actions);
      }
      keysBody.append(backup);
    }

    // ── paste an existing secret key ──
    const switchForm = createEl('form', { class: 'settings-form identity-form', attrs: { autocomplete: 'off' } });
    switchForm.append(createEl('h4', { text: 'Import an existing key' }));
    const keyWrap = createEl('div', { class: 'input-wrap' });
    const keyInputEl = createEl('input', {
      class: 'text-input mono',
      id: 'identity-key-input',
      type: this.identityUi.keyShow ? 'text' : 'password',
      placeholder: 'nsec1... or 64-character hex',
      value: this.identityUi.keyInput,
      attrs: { autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', 'aria-label': 'Secret key to switch to' },
    }) as HTMLInputElement;
    keyInputEl.addEventListener('input', () => {
      this.identityUi.keyInput = keyInputEl.value;
    });
    const showToggle = createEl('button', {
      class: 'input-side-btn',
      type: 'button',
      text: this.identityUi.keyShow ? 'hide' : 'show',
      attrs: { 'aria-label': this.identityUi.keyShow ? 'Hide secret key' : 'Show secret key' },
      onClick: () => {
        this.identityUi.keyShow = !this.identityUi.keyShow;
        this.renderOverlay();
      },
    });
    keyWrap.append(keyInputEl, showToggle);
    const switchBtn = button(this.identityUi.busy ? 'switching...' : 'use this key', { class: 'btn primary', type: 'submit', icon: icon('key', 14), disabled: this.identityUi.busy });
    switchForm.append(keyWrap, switchBtn);
    if (this.identityUi.error) switchForm.append(this.identityErrorEl(this.identityUi.error));
    switchForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      void this.submitKeySwitch(this.identityUi.keyInput);
    });
    keysBody.append(switchForm);

    keysBody.append(
      button(this.identityUi.busy ? 'working...' : 'new random key', {
        class: 'btn ghost',
        icon: icon('retry', 14),
        disabled: this.identityUi.busy,
        onClick: () => {
          if (this.identityUi.busy) return;
          this.identityUi.busy = true;
          try {
            const bundle = generateKeyBundle();
            const signer = new LocalSigner(bundle.secretKey, 'generated');
            const defaultName = generateAngelName();
            wipeBytes(bundle.secretKey);
            bundle.nsec = '';
            void this.adoptSigner(signer, { defaultName, notice: `New random identity: ${defaultName}` });
          } catch {
            this.identityUi.busy = false;
            this.identityUi.error = 'Your browser could not generate a secure key. Nothing changed.';
            this.renderOverlay();
          }
        },
      }),
    );
    wrap.append(this.settingsFold('keys', 'keys & backup', keysBody));

    // ── remote signer (NIP-46) ──
    const remote = createEl('div', { class: 'identity-remote' });
    const modeRow = createEl('div', { class: 'segmented', role: 'tablist', attrs: { 'aria-label': 'Remote signer mode' } });
    for (const m of [
      { id: 'bunker' as const, label: 'bunker token' },
      { id: 'connect' as const, label: 'connection request' },
    ]) {
      modeRow.append(
        button(m.label, {
          class: `seg-btn${this.identityUi.remoteMode === m.id ? ' is-active' : ''}`,
          onClick: () => {
            if (this.identityUi.remoteMode === m.id) return;
            if (this.identityUi.remoteMode === 'connect') this.cancelRemoteWait(false);
            this.identityUi.remoteMode = m.id;
            this.identityUi.error = undefined;
            this.identityUi.busy = false;
            this.identityUi.waiting = false;
            this.identityUi.connectUri = undefined;
            this.identityUi.authUrl = undefined;
            this.renderOverlay();
          },
        }),
      );
    }
    remote.append(modeRow);
    if (this.identityUi.authUrl) {
      const authBox = createEl('div', { class: 'auth-url-box', role: 'status' });
      authBox.append(createEl('span', { text: 'Signer approval required: ' }));
      authBox.append(createEl('a', { class: 'auth-link', text: 'open approval page', attrs: { href: this.identityUi.authUrl, target: '_blank', rel: 'noopener noreferrer', referrerpolicy: 'no-referrer' } }));
      remote.append(authBox);
    }
    if (this.identityUi.remoteMode === 'bunker') {
      const ta = createEl('textarea', {
        class: 'text-input mono textarea',
        id: 'bunker-token',
        placeholder: 'bunker://<signer-pubkey>?relay=wss://...',
        value: this.identityUi.bunkerToken,
        attrs: { rows: 3, spellcheck: 'false', autocomplete: 'off', autocapitalize: 'none', 'aria-label': 'Bunker connection token' },
      }) as HTMLTextAreaElement;
      ta.addEventListener('input', () => {
        this.identityUi.bunkerToken = ta.value;
      });
      remote.append(
        ta,
        button(this.identityUi.busy ? 'connecting...' : 'connect remote signer', {
          class: 'btn primary',
          disabled: this.identityUi.busy,
          onClick: () => {
            void this.connectBunker();
          },
        }),
      );
    } else if (!this.identityUi.connectUri) {
      remote.append(
        button('create request', { class: 'btn primary', disabled: this.identityUi.busy, onClick: () => void this.startNostrConnect() }),
      );
    } else {
      const uriArea = createEl('textarea', {
        class: 'text-input mono textarea',
        value: this.identityUi.connectUri,
        attrs: { readonly: 'readonly', rows: 3, 'aria-label': 'Nostr Connect URI' },
      }) as HTMLTextAreaElement;
      uriArea.readOnly = true;
      remote.append(createEl('span', { class: 'field-label', text: 'paste this URI into your signer' }), uriArea);
      const buttons = createEl('div', { class: 'form-actions' });
      buttons.append(
        button('copy URI', { class: 'btn', onClick: () => void this.copyToClipboard(this.identityUi.connectUri ?? '', 'Connection request copied.') }),
        button('cancel', {
          class: 'btn ghost',
          onClick: () => {
            this.cancelRemoteWait(true);
            this.renderOverlay();
          },
        }),
      );
      remote.append(buttons);
      if (this.identityUi.waiting) {
        const waiting = createEl('div', { class: 'waiting-row', role: 'status' });
        waiting.append(createEl('span', { class: 'spinner', attrs: { 'aria-hidden': 'true' } }), createEl('span', { text: 'waiting for signer approval...' }));
        remote.append(waiting);
      }
    }
    wrap.append(this.settingsFold('remote', 'remote signer (NIP-46)', remote, this.identityUi.busy ? 'busy' : ''));

    // ── browser extension (NIP-07) ──
    const ext = createEl('div', { class: 'identity-extension' });
    if (!this.identityUi.extensionAvailable) {
      ext.append(createEl('p', { class: 'settings-note', text: 'No NIP-07 extension detected.' }));
    } else {
      if (!this.identityUi.extensionHas44) {
        const warn = createEl('div', { class: 'login-notice warn' });
        warn.append(createEl('span', { class: 'glyph', text: '!', attrs: { 'aria-hidden': 'true' } }), createEl('span', { text: 'No NIP-44 support. DMs disabled.' }));
        ext.append(warn);
      }
      ext.append(
        button(this.identityUi.busy ? 'waiting...' : 'connect extension', {
          class: 'btn primary',
          disabled: this.identityUi.busy,
          onClick: () => {
            void this.connectNip07();
          },
        }),
      );
    }
    wrap.append(this.settingsFold('extension', 'NIP-07 extension', ext, this.identityUi.extensionAvailable ? 'available' : 'not detected'));
    return wrap;
  }

  private fillBlockedList(list: HTMLElement): void {
    clearEl(list);
    if (!this.blocked.size) {
      list.append(createEl('div', { class: 'setting-empty', text: 'No blocked users.' }));
      return;
    }
    for (const pk of [...this.blocked].sort((a, b) => this.displayName(a, false).localeCompare(this.displayName(b, false)))) {
      const p = this.profiles.get(pk);
      const profileName = normalizeNickname(p?.display_name || p?.name || '');
      const name = this.displayName(pk, false, profileName || undefined);
      const row = createEl('div', { class: 'setting-row blocked-row' });
      const text = createEl('div', { class: 'setting-row-text' });
      text.append(createEl('span', { class: 'setting-name', text: name }), createEl('span', { class: 'setting-sub', text: shortNpub(this.npubFor(pk)) }));
      const unblock = button('unblock', {
        class: 'btn tiny',
        attrs: { 'aria-label': `Unblock ${name}` },
        onClick: () => {
          this.toggleBlock(pk);
          this.renderOverlay();
        },
      });
      row.append(text, unblock);
      list.append(row);
    }
  }

  private refreshBlockedListDom(): void {
    const list = this.overlayRoot.querySelector<HTMLElement>('.blocked-list');
    if (list) this.fillBlockedList(list);
  }

  private renderFilterSettings(): HTMLElement {
    const wrap = createEl('div', { class: 'settings-section filters-section' });
    wrap.append(createEl('h3', { text: 'Filters' }));

    const words = createEl('div', { class: 'word-filter-block' });
    const ta = createEl('textarea', { class: 'text-input textarea words-input', attrs: { rows: 5, 'aria-label': 'Word filter terms, one per line', spellcheck: 'false', placeholder: 'one term per line' } }) as HTMLTextAreaElement;
    ta.value = this.wordFilter.join('\n');
    const msgSlot = createEl('div', { class: 'form-msg-slot', role: 'status' });
    const actions = createEl('div', { class: 'form-actions word-form' });
    const save = button('save words', {
      class: 'btn primary',
      onClick: () => {
        const lines = ta.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        if (lines.length > DEFAULTS.maxWordTerms) {
          this.setMsg(msgSlot, 'error', `Too many terms (${lines.length}/${DEFAULTS.maxWordTerms}).`);
          return;
        }
        let bytes = 0;
        for (const line of lines) {
          if (line.length > DEFAULTS.maxWordTermLength) {
            this.setMsg(msgSlot, 'error', `Term too long (max ${DEFAULTS.maxWordTermLength} characters): ${truncateEllipsis(line, 24)}`);
            return;
          }
          if (stripControlChars(line, false) !== line) {
            this.setMsg(msgSlot, 'error', 'Control characters are not allowed in terms.');
            return;
          }
          bytes += utf8Len(line) + 1;
        }
        if (bytes > DEFAULTS.maxWordBytes) {
          this.setMsg(msgSlot, 'error', `Filter list too large (${bytes}/${DEFAULTS.maxWordBytes} bytes).`);
          return;
        }
        this.wordFilter = this.normalizeWords(lines);
        this.normalizedTerms = this.wordFilter.map((w) => normalizeForFilter(w)).filter(Boolean);
        this.persistWordFilter();
        this.revealedIds.clear();
        this.afterFilterStateChanged();
        ta.value = this.wordFilter.join('\n');
        this.setMsg(msgSlot, 'success', this.wordFilter.length ? `Saved ${this.wordFilter.length} term${this.wordFilter.length === 1 ? '' : 's'}.` : 'Filter cleared.');
      },
    });
    const clear = button('clear words', {
      class: 'btn',
      onClick: () => {
        this.wordFilter = [];
        this.normalizedTerms = [];
        this.persistWordFilter();
        this.revealedIds.clear();
        ta.value = '';
        this.afterFilterStateChanged();
        this.setMsg(msgSlot, 'info', 'Filter cleared.');
      },
    });
    actions.append(save, clear);
    words.append(ta, actions, msgSlot);
    wrap.append(this.settingsFold('words', 'word filter', words, `${this.wordFilter.length} term${this.wordFilter.length === 1 ? '' : 's'}`));

    const blockedBlock = createEl('div', { class: 'blocked-block' });
    wrap.append(this.settingsFold('blocked', 'blocked users', blockedBlock, `${this.blocked.size} blocked`));
    const list = createEl('div', { class: 'setting-list blocked-list' });
    this.fillBlockedList(list);
    blockedBlock.append(list);
    if (this.blocked.size) void this.refreshBlockedProfiles(true);

    // ── proof of work (outgoing + restored incoming filters) ──
    const powBlock = createEl('div', { class: 'pow-block' });
    const powForm = createEl('form', { class: 'settings-form pow-form', attrs: { novalidate: 'true' } });
    const mkPowRow = (id: string, label: string, value: number, aria: string): { row: HTMLElement; input: HTMLInputElement } => {
      const row = createEl('div', { class: 'pow-row' });
      const info = createEl('div', { class: 'pow-info' });
      info.append(createEl('label', { class: 'field-label', text: label, attrs: { for: id } }));
      const input = createEl('input', {
        class: 'text-input pow-input',
        id,
        type: 'number',
        value: String(value),
        attrs: { min: '0', max: '32', step: '1', inputmode: 'numeric', 'aria-label': aria },
      }) as HTMLInputElement;
      row.append(info, createEl('div', { class: 'pow-input-wrap' }, input, createEl('span', { class: 'pow-unit', text: 'bits' })));
      return { row, input };
    };
    const outgoing = mkPowRow('pow-bits', 'outgoing', this.settings.pow.publicMine, 'Outgoing proof of work bits');
    const incomingPublic = mkPowRow('pow-public-min', 'incoming messages', this.settings.pow.publicMin, 'Incoming public message minimum proof of work bits');
    const incomingDm = mkPowRow('pow-dm-min', 'incoming DMs', this.settings.pow.dmMin, 'Incoming DM minimum proof of work bits');
    const powMsg = createEl('div', { class: 'form-msg-slot', role: 'status' });
    const powSave = button('save pow', { class: 'btn primary', type: 'submit' });
    powForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const parseBits = (raw: string): number => (/^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN);
      const bits = parseBits(outgoing.input.value);
      const publicMin = parseBits(incomingPublic.input.value);
      const dmMin = parseBits(incomingDm.input.value);
      if (![bits, publicMin, dmMin].every((n) => Number.isInteger(n) && n >= 0 && n <= 32)) {
        this.setMsg(powMsg, 'error', 'Enter whole numbers from 0 to 32.');
        return;
      }
      this.settings.pow = { publicMine: bits, dmMine: bits, publicMin, dmMin };
      this.persistSettings();
      this.setMsg(powMsg, 'success', `Saved. Outgoing ${bits} bits; incoming messages ${publicMin} bits; incoming DMs ${dmMin} bits.`);
    });
    powForm.append(outgoing.row, incomingPublic.row, incomingDm.row, powSave, powMsg);
    powBlock.append(powForm);
    wrap.append(this.settingsFold('pow', 'proof of work', powBlock, `out ${this.settings.pow.publicMine} · in ${this.settings.pow.publicMin}/${this.settings.pow.dmMin}`));
    return wrap;
  }

  private renderAppearanceSettings(): HTMLElement {
    const wrap = createEl('div', { class: 'settings-section appearance-section' });
    wrap.append(createEl('h3', { text: 'Appearance' }));
    wrap.append(createEl('h4', { text: 'Colour scheme' }));
    const group = createEl('div', { class: 'theme-list', role: 'radiogroup', attrs: { 'aria-label': 'Colour scheme' } });
    for (const theme of THEMES) {
      const active = this.settings.theme === theme.id;
      const b = createEl('button', {
        class: `theme-option${active ? ' is-active' : ''}`,
        type: 'button',
        role: 'radio',
        attrs: { 'aria-checked': active ? 'true' : 'false', 'aria-label': `${theme.name} (${theme.note})` },
        dataset: { theme: theme.id },
      });
      b.append(createEl('span', { class: 'theme-mark', text: active ? '(*)' : '( )', attrs: { 'aria-hidden': 'true' } }), createEl('span', { class: 'theme-name', text: theme.name }), createEl('span', { class: 'theme-note', text: theme.note }));
      b.addEventListener('click', () => {
        if (this.settings.theme === theme.id) return;
        this.settings.theme = theme.id;
        this.applyVisual();
        this.persistSettings();
        this.renderOverlay();
      });
      group.append(b);
    }
    wrap.append(group);
    const row = createEl('label', { class: 'check-row setting-toggle', attrs: { for: 'visual-effects' } });
    const cb = createEl('input', { id: 'visual-effects', type: 'checkbox' }) as HTMLInputElement;
    cb.checked = this.settings.crtEffects;
    cb.addEventListener('change', () => {
      this.settings.crtEffects = cb.checked;
      this.applyVisual();
      this.persistSettings();
    });
    const txt = createEl('span', { class: 'check-text' });
    txt.append(createEl('span', { class: 'check-title', text: 'Scanlines and glow' }));
    row.append(cb, txt);
    wrap.append(row);
    return wrap;
  }

  private renderPrivacySettings(): HTMLElement {
    const wrap = createEl('div', { class: 'settings-section privacy-section' });
    wrap.append(createEl('h3', { text: 'Privacy' }));
    const row = createEl('label', { class: 'check-row setting-toggle', attrs: { for: 'hide-timestamps' } });
    const cb = createEl('input', { id: 'hide-timestamps', type: 'checkbox' }) as HTMLInputElement;
    cb.checked = this.settings.hideTimestamps;
    cb.addEventListener('change', () => {
      this.settings.hideTimestamps = cb.checked;
      this.applyVisual();
      this.persistSettings();
    });
    const txt = createEl('span', { class: 'check-text' });
    txt.append(createEl('span', { class: 'check-title', text: 'Hide timestamps' }));
    row.append(cb, txt);

    const filteredRow = createEl('label', { class: 'check-row setting-toggle', attrs: { for: 'hide-filtered' } });
    const filteredCb = createEl('input', { id: 'hide-filtered', type: 'checkbox' }) as HTMLInputElement;
    filteredCb.checked = this.settings.hideFiltered;
    filteredCb.addEventListener('change', () => {
      this.settings.hideFiltered = filteredCb.checked;
      this.persistSettings();
      this.afterFilterStateChanged();
    });
    const filteredTxt = createEl('span', { class: 'check-text' });
    filteredTxt.append(createEl('span', { class: 'check-title', text: 'Hide filtered messages' }));
    filteredRow.append(filteredCb, filteredTxt);
    wrap.append(row, filteredRow);
    return wrap;
  }

  // ───────────────────────────── composer input & modes ─────────────────────────────

  private isViewSwitchControl(node: EventTarget | null): boolean {
    if (!(node instanceof Element)) return false;
    return !!node.closest(
      '.logo-btn, [data-action="open-geohash"], .footer-nav .nav-btn[aria-label="Home"], .footer-nav .nav-btn[aria-label="Join a geohash channel"], .footer-nav .nav-btn[aria-label="Direct messages"], .footer-nav .nav-btn[aria-label="Notes from every geohash"], .top-action[aria-label="Notes for this geohash"]',
    );
  }

  private blurComposerSilently(): void {
    if (this.composerBlurTimer !== null) {
      window.clearTimeout(this.composerBlurTimer);
      this.composerBlurTimer = null;
    }
    const input = this.refs?.composerInput;
    if (input && document.activeElement === input) {
      this.suppressComposerBlur = true;
      input.blur();
      this.suppressComposerBlur = false;
    }
  }

  private focusComposerForMode(): void {
    if (!this.refs || this.mode === 'normal') return;
    this.focusComposerInputOnly();
  }

  private focusComposer(): void {
    if (!this.auth || !this.refs) return;
    if (this.composerBlurTimer !== null) {
      window.clearTimeout(this.composerBlurTimer);
      this.composerBlurTimer = null;
    }
    this.normalPrefix = '';
    this.mode = 'insert';
    this.ac = null;
    this.commandBuffer = '';
    this.persistUiState();
    this.renderComposerState();
    const input = this.refs.composerInput;
    input.focus({ preventScroll: true });
    const len = input.value.length;
    try {
      input.setSelectionRange(len, len);
    } catch {
      // ignore
    }
    this.updateAutocomplete();
  }

  private enterCommand(prefill = ''): void {
    if (!this.auth || !this.refs) return;
    if (this.composerBlurTimer !== null) {
      window.clearTimeout(this.composerBlurTimer);
      this.composerBlurTimer = null;
    }
    this.normalPrefix = '';
    this.mode = 'command';
    this.commandBuffer = prefill;
    this.ac = null;
    this.historyIndex = -1;
    this.historyStash = '';
    this.persistUiState();
    this.renderComposerState();
    const input = this.refs.composerInput;
    input.focus({ preventScroll: true });
    const len = input.value.length;
    try {
      input.setSelectionRange(len, len);
    } catch {
      // ignore
    }
    this.updateAutocomplete();
  }

  private onComposerFocus(): void {
    if (!this.auth || !this.refs) return;
    if (this.composerBlurTimer !== null) {
      window.clearTimeout(this.composerBlurTimer);
      this.composerBlurTimer = null;
    }
    // Focusing/clicking the line never changes mode; only i/a, the mode button, reply or : do.
    if (this.mode === 'normal') {
      this.ac = null;
      this.hideAutocomplete();
      return;
    }
    this.updateAutocomplete();
  }

  private onComposerBlur(): void {
    if (!this.refs || document.activeElement === this.refs.composerInput) return;
    if (this.mode === 'insert') {
      this.exitComposerMode(false);
      return;
    }
    if (this.mode === 'command') {
      // Keep the COMMAND line intact when focus leaves; clicking the input returns to COMMAND, not INSERT.
      this.ac = null;
      this.hideAutocomplete();
    }
  }

  private adjustTokensForEdit(oldVal: string, newVal: string): void {
    if (!this.mentionTokens.length) return;
    let p = 0;
    while (p < oldVal.length && p < newVal.length && oldVal[p] === newVal[p]) p++;
    let s = 0;
    while (s < oldVal.length - p && s < newVal.length - p && oldVal[oldVal.length - 1 - s] === newVal[newVal.length - 1 - s]) s++;
    const oldEnd = oldVal.length - s;
    const delta = newVal.length - oldVal.length;
    const out: MentionToken[] = [];
    for (const t of this.mentionTokens) {
      if (t.end <= p) out.push(t);
      else if (t.start >= oldEnd) out.push({ ...t, start: t.start + delta, end: t.end + delta });
      // else: edit overlapped the token, so it reverts to plain text
    }
    this.mentionTokens = out.filter((t) => t.start >= 0 && t.end <= newVal.length && newVal.slice(t.start, t.end) === t.display);
  }

  private onComposerInput(): void {
    if (!this.auth || !this.refs) return;
    const input = this.refs.composerInput;
    const newVal = input.value;
    if (this.mode === 'command') {
      this.commandBuffer = newVal;
    } else if (this.mode === 'insert') {
      const oldVal = this.composerText;
      this.adjustTokensForEdit(oldVal, newVal);
      this.composerText = newVal;
    }
    input.placeholder = this.composerPlaceholder();
    this.updateAutocomplete();
  }

  private replaceActiveComposerText(start: number, end: number, insert: string, newToken?: { start: number; end: number; pubkey: string; display: string }): void {
    const input = this.refs?.composerInput;
    if (!input) return;
    const isCommand = this.mode === 'command';
    const oldVal = isCommand ? this.commandBuffer : this.composerText;
    const s = clamp(start, 0, oldVal.length);
    const e = clamp(end, s, oldVal.length);
    const newVal = oldVal.slice(0, s) + insert + oldVal.slice(e);
    if (!isCommand) {
      const delta = newVal.length - oldVal.length;
      const adjusted: MentionToken[] = [];
      for (const t of this.mentionTokens) {
        if (t.end <= s) adjusted.push(t);
        else if (t.start >= e) adjusted.push({ ...t, start: t.start + delta, end: t.end + delta });
      }
      if (newToken && newToken.end <= newVal.length) adjusted.push(newToken);
      this.mentionTokens = adjusted.filter((t) => t.start >= 0 && t.end <= newVal.length && newVal.slice(t.start, t.end) === t.display);
      this.composerText = newVal;
    } else {
      this.commandBuffer = newVal;
    }
    input.value = newVal;
    const caret = s + insert.length;
    try {
      input.setSelectionRange(caret, caret);
    } catch {
      // ignore
    }
    this.ac = null;
    this.hideAutocomplete();
    input.focus({ preventScroll: true });
  }

  private insertMentionToken(pubkey: string): void {
    if (!this.refs) return;
    if (this.mode !== 'insert' || document.activeElement !== this.refs.composerInput) {
      this.focusComposer();
      if (this.mode !== 'insert' || this.refs.composerForm.hidden) return;
    }
    const input = this.refs.composerInput;
    const display = this.view === 'channel' && this.channelChat ? `@${this.chatName(pubkey, undefined, false)}` : `@${this.displayName(pubkey, false)}`;
    const value = this.composerText;
    let at = input.selectionStart ?? value.length;
    at = clamp(at, 0, value.length);
    const before = value.slice(0, at);
    const needsLeadingSpace = before.length > 0 && !/\s/.test(before[before.length - 1]!);
    const prefix = needsLeadingSpace ? ' ' : '';
    const insert = `${prefix}${display} `;
    const tokenStart = at + prefix.length;
    const tokenEnd = tokenStart + display.length;
    this.replaceActiveComposerText(at, at, insert, { start: tokenStart, end: tokenEnd, pubkey, display });
    this.ensureProfiles([pubkey]);
    input.focus({ preventScroll: true });
    this.updateAutocomplete();
  }

  private serializeComposerText(rawValue = this.composerText): { content: string; mentionPubkeys: string[] } {
    const val = rawValue;
    const tokens = this.mentionTokens
      .filter((t) => t.start >= 0 && t.end <= val.length && t.end > t.start && val.slice(t.start, t.end) === t.display)
      .sort((a, b) => a.start - b.start);
    let out = '';
    let last = 0;
    const pks: string[] = [];
    for (const t of tokens) {
      if (t.start < last) continue;
      out += val.slice(last, t.start);
      out += `nostr:${nip19.npubEncode(t.pubkey)}`;
      if (!pks.includes(t.pubkey)) pks.push(t.pubkey);
      last = t.end;
    }
    out += val.slice(last);
    return { content: out, mentionPubkeys: pks };
  }

  private pushInputHistory(raw: string): void {
    const text = raw.trim();
    if (!text) return;
    this.inputHistory.push(text);
    if (this.inputHistory.length > DEFAULTS.maxInputHistory) this.inputHistory.shift();
    this.historyIndex = -1;
    this.historyStash = '';
  }

  private pushCommandHistory(raw: string): void {
    const text = raw.trim().replace(/^[/:]/, '').trim();
    if (!text) return;
    this.commandHistory.push(text);
    if (this.commandHistory.length > DEFAULTS.maxCommandHistory) this.commandHistory.shift();
    this.historyIndex = -1;
    this.historyStash = '';
  }

  private navigateHistory(dir: -1 | 1): void {
    if (!this.refs) return;
    const isCommand = this.mode === 'command';
    const hist = isCommand ? this.commandHistory : this.inputHistory;
    if (!hist.length) return;
    const current = isCommand ? this.commandBuffer : this.composerText;
    if (this.historyIndex === -1) this.historyStash = current;
    let next = this.historyIndex === -1 ? (dir === -1 ? 0 : -1) : this.historyIndex + dir;
    if (next < -1) next = -1;
    if (next >= hist.length) next = hist.length - 1;
    if (next === -1) {
      this.historyIndex = -1;
      this.replaceHistoricValue(this.historyStash);
      return;
    }
    this.historyIndex = next;
    const value = hist[hist.length - 1 - next] ?? '';
    this.replaceHistoricValue(value);
  }

  private replaceHistoricValue(value: string): void {
    if (!this.refs) return;
    const input = this.refs.composerInput;
    if (this.mode === 'command') this.commandBuffer = value;
    else {
      this.composerText = value;
      this.mentionTokens = [];
    }
    input.value = value;
    const len = value.length;
    try {
      input.setSelectionRange(len, len);
    } catch {
      // ignore
    }
    this.ac = null;
    this.hideAutocomplete();
    this.saveComposerDraft();
  }

  private onComposerKeyDown(ev: KeyboardEvent): void {
    if (ev.isComposing || ev.keyCode === 229) return;
    const input = this.refs?.composerInput;
    if (!input) return;
    if (ev.key === 'Enter') {
      ev.preventDefault();
      if (this.mode === 'command') void this.submitCommandLine();
      else if (this.mode === 'insert') void this.submitComposer();
      else this.focusComposer();
      return;
    }
    if (ev.key === 'Tab') {
      if (this.ac && this.ac.items.length) {
        ev.preventDefault();
        this.acceptAutocomplete(this.ac.index);
      }
      return;
    }
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      const dir = ev.key === 'ArrowDown' ? 1 : -1;
      if (this.ac && this.ac.items.length) {
        ev.preventDefault();
        this.ac.index = (this.ac.index + dir + this.ac.items.length) % this.ac.items.length;
        this.renderAutocomplete();
      } else {
        ev.preventDefault();
        this.navigateHistory(dir);
      }
      return;
    }
    if (ev.key === 'Backspace' && this.mode === 'command' && this.commandBuffer.length === 0) {
      ev.preventDefault();
      this.exitComposerMode(true);
      return;
    }
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      if (this.ac) {
        this.hideAutocomplete();
        return;
      }
      if (this.mode === 'command') {
        this.exitComposerMode(true);
        return;
      }
      if (this.replyTo) {
        this.replyTo = null;
        this.renderReplyPreview();
        this.focusComposerInputOnly();
        return;
      }
      if (this.mode === 'normal' && this.view === 'channel' && this.channelChat) {
        this.leaveChannel();
        return;
      }
      this.exitComposerMode(true);
    }
  }

  private focusComposerInputOnly(): void {
    const input = this.refs?.composerInput;
    if (!input) return;
    input.focus({ preventScroll: true });
    const len = input.value.length;
    try {
      input.setSelectionRange(len, len);
    } catch {
      // ignore
    }
  }

  private onComposerSendClick(): void {
    if (!this.auth) return;
    if (this.mode === 'command') void this.submitCommandLine();
    else void this.submitComposer();
  }

  private async submitComposer(): Promise<void> {
    if (this.mode === 'command' || !this.refs) return;
    const raw = this.composerText;
    if (!raw.trim()) {
      this.showToast('Nothing to send.', 'info', 1600);
      return;
    }
    const state = this.composerSendState();
    if (!state.ok) {
      this.showToast(state.reason, 'info', 2600);
      return;
    }
    await this.trySendComposerPlain(raw);
  }

  private onAttachClick(): void {
    const state = this.composerSendState();
    if (!state.ok) {
      this.showToast(state.reason, 'info', 2600);
      return;
    }
    if (this.mode === 'command') {
      this.showToast('Press Esc to leave command mode first.', 'info', 2400);
      return;
    }
    if (this.imageUploading) {
      this.showToast('An image upload is already in progress.', 'info', 2400);
      return;
    }
    this.refs?.imageFileInput.click();
  }

  /** Re-encode, upload to Blossom and send a standard public image with NIP-92 imeta metadata. */
  private async sendImageFile(file: File): Promise<void> {
    if (this.imageUploading) return;
    const state = this.composerSendState();
    if (!state.ok) {
      this.showToast(state.reason, 'info', 2600);
      return;
    }
    let target: { kind: 'channel'; geohash: string } | { kind: 'dm'; peer: string };
    if (this.view === 'channel' && this.channelChat) target = { kind: 'channel', geohash: this.channelChat.geohash };
    else if (this.view === 'dms' && this.dm.activePeer) target = { kind: 'dm', peer: this.dm.activePeer };
    else {
      this.showToast('Open a channel or DM to send an image.', 'info', 3000);
      return;
    }
    const session = this.session;
    const auth = this.auth;
    this.imageUploading = true;
    this.renderComposerState();
    this.showToast('Preparing image...', 'info', 60_000);
    try {
      const mod = await import('./nostr/mediaUpload');
      const processed = await mod.processImageFile(file);
      if (session !== this.session || this.auth !== auth) return;
      this.showToast('Uploading image...', 'info', 60_000);
      const uploaded = await mod.uploadPublicImage(processed);
      if (session !== this.session || this.auth !== auth) return;
      const imeta = [
        'imeta',
        `url ${uploaded.url}`,
        `m ${processed.mime}`,
        `alt ${processed.name}`,
        `dim ${processed.width}x${processed.height}`,
        `size ${processed.bytes.length}`,
        `x ${uploaded.sha256}`,
      ];
      let error: string | null;
      if (target.kind === 'channel') error = await this.sendGeohashMessageTo(target.geohash, uploaded.url, { extraTags: [imeta] });
      else error = await this.sendDmContent(target.peer, uploaded.url, undefined, [imeta]);
      if (error) this.showToast(error, 'error', 4600);
      else this.showToast('Image sent.', 'success', 2200);
    } catch (err) {
      if (session === this.session) {
        this.showToast(err instanceof Error && err.message ? err.message : 'Could not upload the image.', 'error', 4600);
      }
    } finally {
      this.imageUploading = false;
      this.renderComposerState();
    }
  }

  private async submitCommandLine(): Promise<void> {
    if (this.mode !== 'command') return;
    const raw = this.commandBuffer;
    if (!raw.trim()) {
      this.exitComposerMode(true);
      return;
    }
    const ok = await this.executeCommandLine(raw, 'command');
    if (!this.refs) return;
    if (ok && this.mode === 'command') {
      this.pushCommandHistory(raw);
      this.commandBuffer = '';
      this.exitComposerMode(true);
      return;
    }
    if (this.mode === 'command') {
      this.refs.composerInput.focus({ preventScroll: true });
      this.updateAutocomplete();
    }
  }

  private async trySendComposerPlain(rawText: string): Promise<boolean> {
    if (!this.refs) return false;
    const state = this.composerSendState();
    if (!state.ok) {
      this.showToast(state.reason, 'info', 2600);
      return false;
    }
    let error: string | null;
    if (this.view === 'channel' && this.channelChat) {
      // Geohash chat sends plain text with plain @name#suffix mentions (no NIP-27 URIs).
      const content = rawText.trim();
      if (!content) {
        this.showToast('Nothing to send.', 'info', 1800);
        return false;
      }
      error = await this.sendChatPayload(content, { replyTo: this.replyTo ?? undefined });
    } else {
      const serialized = this.serializeComposerText(rawText);
      let content = serialized.content.trim();
      if (!content) {
        this.showToast('Nothing to send.', 'info', 1800);
        return false;
      }
      if (this.view === 'dms' && this.dm.activePeer) {
        if (this.replyTo) {
          // Quoted reply header plus the NIP-17 e reply tag.
          const sender = this.replyTo.author ? cleanReplySender(this.displayName(this.replyTo.author)) : '';
          const snippet = firstLine(this.replyTo.excerpt ?? '', 80);
          if (sender && snippet) content = `> @${sender}: ${snippet}\n${content}`;
        }
        error = await this.sendDmContent(this.dm.activePeer, content, this.replyTo?.id);
      } else {
        error = 'No conversation is open.';
      }
    }
    if (error) {
      this.showToast(error, 'error', 4400);
      return false;
    }
    this.pushInputHistory(rawText);
    this.composerText = '';
    this.mentionTokens = [];
    this.replyTo = null;
    this.refs.composerInput.value = '';
    this.hideAutocomplete();
    this.renderReplyPreview();
    this.saveComposerDraft();
    if (this.mode === 'insert') this.focusComposerInputOnly();
    else this.renderComposerState();
    this.updateAutocomplete();
    return true;
  }

  // ───────────────────────────── autocomplete ─────────────────────────────

  private hideAutocomplete(): void {
    this.ac = null;
    const r = this.refs;
    if (!r) return;
    r.acPopup.hidden = true;
    clearEl(r.acPopup);
    r.composerInput.setAttribute('aria-expanded', 'false');
    r.composerInput.removeAttribute('aria-activedescendant');
    r.composerInput.removeAttribute('aria-controls');
  }

  private commandCandidates(query: string): AutocompleteItem[] {
    const q = query.toLowerCase().replace(/^:+/, '');
    const rows = allCommandNames()
      .filter((c) => c.name.startsWith(q))
      .sort((a, b) => Number(a.alias) - Number(b.alias) || a.name.localeCompare(b.name))
      .slice(0, 8);
    return rows.map((c) => ({
      kind: 'command' as const,
      label: c.name,
      insert: c.name,
      command: c.canonical,
      description: c.def.description,
      sublabel: `${c.def.args ? `${c.def.args} · ` : ''}${c.def.description}${c.alias ? ` · alias of :${c.canonical}` : ''}`,
    }));
  }

  private identityCandidates(query: string, mode: 'all' | 'blocked' | 'dmPeer'): AutocompleteItem[] {
    let pks: string[];
    if (mode === 'blocked') pks = [...this.blocked];
    else if (mode === 'dmPeer') pks = this.dm.activePeer ? [this.dm.activePeer] : [];
    else pks = [...this.profiles.keys()].filter((pk) => pk !== this.auth?.pubkey && !this.blocked.has(pk));
    const q = query.trim().replace(/^@+/, '').toLowerCase();
    const rows = pks
      .filter((pk) => isValidPubkeyHex(pk))
      .map((pk) => {
        const nice = this.displayName(pk, false);
        const base = this.rawDisplayName(pk);
        const npub = this.npubFor(pk);
        const hay = `${nice} ${base} ${npub}`.toLowerCase();
        const starts = q === '' || nice.toLowerCase().startsWith(q) || base.toLowerCase().startsWith(q) || npub.toLowerCase().startsWith(q);
        return { pk, nice, npub, starts, matches: q === '' || hay.includes(q) };
      })
      .filter((r) => r.matches)
      .sort((a, b) => Number(b.starts) - Number(a.starts) || a.nice.localeCompare(b.nice))
      .slice(0, 8);
    return rows.map((r) => ({
      kind: 'identity' as const,
      label: r.nice,
      sublabel: shortNpub(r.npub),
      insert: r.npub,
      pubkey: r.pk,
    }));
  }

  private mentionCandidates(query: string): AutocompleteItem[] {
    const q = query.toLowerCase().replace(/^@+/, '');
    const chat = this.view === 'channel' ? this.channelChat : null;
    if (chat) {
      const rows = [...chat.participants.values()]
        .filter((p) => !this.blocked.has(p.pubkey) && p.pubkey !== chat.ownPubkey && !!p.nickname)
        .map((p) => {
          const display = this.chatName(p.pubkey, p.nickname, false);
          const hay = `${display} ${p.nickname ?? ''}`.toLowerCase();
          return { pk: p.pubkey, display, starts: q === '' || hay.startsWith(q), matches: q === '' || hay.includes(q) };
        })
        .filter((r) => r.matches)
        .sort((a, b) => Number(b.starts) - Number(a.starts) || a.display.localeCompare(b.display))
        .slice(0, 8);
      return rows.map((r) => ({
        kind: 'mention' as const,
        label: `@${r.display}`,
        sublabel: 'geohash chat',
        insert: `@${r.display}`,
        display: `@${r.display}`,
        pubkey: r.pk,
        plainMention: true,
      }));
    }
    const rows = [...this.profiles.keys()]
      .filter((pk) => pk !== this.auth?.pubkey && !this.blocked.has(pk))
      .map((pk) => {
        const base = this.rawDisplayName(pk);
        const display = this.displayName(pk, false);
        const nip = (this.profiles.get(pk)?.nip05 ?? '').toLowerCase();
        const hay = `${display} ${base} ${nip}`.toLowerCase();
        const starts = q === '' || display.toLowerCase().startsWith(q) || base.toLowerCase().startsWith(q);
        return { pk, base, display, starts, matches: q === '' || hay.includes(q) };
      })
      .filter((r) => r.matches)
      .sort((a, b) => Number(b.starts) - Number(a.starts) || a.display.localeCompare(b.display))
      .slice(0, 8);
    return rows.map((r) => ({
      kind: 'mention' as const,
      label: `@${r.display}`,
      sublabel: shortNpub(this.npubFor(r.pk)),
      insert: `@${r.display}`,
      display: `@${r.display}`,
      pubkey: r.pk,
    }));
  }

  private computeCommandCompletion(text: string, caret: number): AutocompleteState | null {
    if (!text.trim()) return null; // empty ':' line keeps ArrowUp/PgUp free for command history
    let pos = 0;
    while (pos < text.length && /\s/.test(text[pos]!)) pos++;
    let tokEnd = pos;
    while (tokEnd < text.length && !/\s/.test(text[tokEnd]!)) tokEnd++;
    if (caret <= tokEnd) {
      if (caret < pos && text.trim() !== '') return null;
      const query = text.slice(pos, Math.min(Math.max(caret, pos), tokEnd));
      const items = this.commandCandidates(query);
      if (!items.length) return null;
      return { items, index: 0, replaceStart: pos, replaceEnd: tokEnd, mode: 'command' };
    }
    const cmdName = text.slice(pos, tokEnd);
    const lookup = lookupCommand(cmdName);
    if (!lookup || !lookup.def.takesUser) return null;
    let argStart = tokEnd;
    while (argStart < text.length && /\s/.test(text[argStart]!)) argStart++;
    if (caret < argStart) return null;
    const restBeforeCaret = text.slice(argStart, caret);
    if (/\s/.test(restBeforeCaret)) return null;
    let argEnd = argStart;
    while (argEnd < text.length && !/\s/.test(text[argEnd]!)) argEnd++;
    if (caret > argEnd) return null;
    let mode: 'all' | 'blocked' | 'dmPeer' = 'all';
    if (lookup.def.name === 'unblock') mode = 'blocked';
    else if ((lookup.def.name === 'hug' || lookup.def.name === 'slap') && this.view === 'dms' && this.dm.activePeer) mode = 'dmPeer';
    const items = this.identityCandidates(restBeforeCaret, mode);
    if (!items.length) return null;
    return { items, index: 0, replaceStart: argStart, replaceEnd: argEnd, mode: 'arg' };
  }

  private computeMentionCompletion(text: string, caret: number): AutocompleteState | null {
    const before = text.slice(0, caret);
    const at = before.lastIndexOf('@');
    if (at < 0) return null;
    if (at > 0 && !/\s/.test(before[at - 1]!)) return null;
    const query = before.slice(at + 1);
    if (query.length > 64 || /[\r\n@]/.test(query)) return null;
    const items = this.mentionCandidates(query);
    if (!items.length) return null;
    return { items, index: 0, replaceStart: at, replaceEnd: caret, mode: 'mention' };
  }

  private updateAutocomplete(): void {
    if (!this.refs || !this.auth) {
      this.hideAutocomplete();
      return;
    }
    const input = this.refs.composerInput;
    if (document.activeElement !== input || this.overlay || this.popup) {
      this.hideAutocomplete();
      return;
    }
    const text = this.mode === 'command' ? this.commandBuffer : this.mode === 'insert' ? this.composerText : '';
    const caret = input.selectionStart ?? text.length;
    let next: AutocompleteState | null = null;
    if (this.mode === 'command') next = this.computeCommandCompletion(text, caret);
    else if (this.mode === 'insert') next = this.computeMentionCompletion(text, caret);
    this.ac = next;
    if (next) this.renderAutocomplete();
    else this.hideAutocomplete();
  }

  private renderAutocomplete(): void {
    const r = this.refs;
    if (!r) return;
    const ac = this.ac;
    clearEl(r.acPopup);
    if (!ac || !ac.items.length) {
      r.acPopup.hidden = true;
      r.composerInput.setAttribute('aria-expanded', 'false');
      r.composerInput.removeAttribute('aria-activedescendant');
      return;
    }
    r.acPopup.hidden = false;
    r.composerInput.setAttribute('aria-expanded', 'true');
    r.composerInput.setAttribute('aria-controls', 'ac-popup');
    ac.items.forEach((item, i) => {
      const selected = i === ac.index;
      const b = createEl('button', {
        class: `ac-item${selected ? ' is-selected' : ''}`,
        type: 'button',
        role: 'option',
        id: `ac-opt-${i}`,
        tabIndex: -1,
        attrs: { 'aria-selected': selected ? 'true' : 'false' },
        dataset: { acIndex: String(i) },
      });
      const ic = createEl('span', { class: 'ac-icon', attrs: { 'aria-hidden': 'true' } });
      ic.append(icon(item.kind === 'command' ? 'terminal' : item.kind === 'mention' ? 'at' : 'user', 14));
      const main = createEl('span', { class: 'ac-main' });
      const title = item.kind === 'command' ? `:${item.label}` : item.label;
      main.append(createEl('span', { class: 'ac-label', text: title }));
      if (item.sublabel) main.append(createEl('span', { class: 'ac-sub', text: item.sublabel }));
      b.append(ic, main);
      b.addEventListener('click', () => this.acceptAutocomplete(i));
      r.acPopup.append(b);
    });
    r.composerInput.setAttribute('aria-activedescendant', `ac-opt-${ac.index}`);
    const sel = r.acPopup.querySelector<HTMLElement>('.ac-item.is-selected');
    sel?.scrollIntoView({ block: 'nearest' });
  }

  private acceptAutocomplete(index: number): void {
    const ac = this.ac;
    const item = ac?.items[index];
    if (!ac || !item) return;
    if (ac.mode === 'command') {
      this.replaceActiveComposerText(ac.replaceStart, ac.replaceEnd, `${item.insert} `);
      this.ac = null;
      this.updateAutocomplete();
      return;
    }
    if (ac.mode === 'arg') {
      this.replaceActiveComposerText(ac.replaceStart, ac.replaceEnd, `${item.insert} `);
      this.ac = null;
      this.hideAutocomplete();
      return;
    }
    const display = item.display ?? item.insert;
    const insert = `${display} `;
    this.replaceActiveComposerText(ac.replaceStart, ac.replaceEnd, insert, {
      start: ac.replaceStart,
      end: ac.replaceStart + display.length,
      pubkey: item.pubkey ?? '',
      display,
    });
    this.ac = null;
    this.hideAutocomplete();
  }

  // ───────────────────────────── command execution ─────────────────────────────

  private async executeCommandLine(input: string, _source: 'insert' | 'command'): Promise<boolean> {
    if (!this.auth) return false;
    const parsed = parseCommandLine(input);
    if (!parsed) {
      this.showToast('Enter a command. Try :help.', 'info', 2400);
      return false;
    }
    const lookup = lookupCommand(parsed.rawName);
    if (!lookup) {
      this.showToast(`Unknown command: ${parsed.rawName}. Try :help.`, 'error', 3400);
      return false;
    }
    const def = lookup.def;
    const args = parsed.args;
    const argsText = parsed.argsText;
    const fail = (msg: string): false => {
      this.showToast(msg, 'error', 4200);
      return false;
    };
    const me = this.auth.pubkey;
    switch (def.name) {
      case 'q':
        if (args.length) return fail('Usage: :q');
        if (this.view === 'channel') {
          this.leaveChannel();
          return true;
        }
        if (this.view === 'notes') {
          this.goHome();
          return true;
        }
        if (this.view === 'dms') {
          if (this.dm.activePeer) this.openDms();
          else this.goHome();
          return true;
        }
        this.showToast('Already at home.', 'info', 1800);
        return true;
      case 'home':
        if (args.length) return fail('Usage: :home');
        this.goHome();
        return true;
      case 'notes': {
        if (args.length > 1) return fail('Usage: :notes [geohash]');
        if (!args.length) {
          this.openNotes('all');
          return true;
        }
        const g = normalizeGeohash(args[0]!);
        if (!g) return fail('Invalid geohash. Use 1-12 characters: 0123456789bcdefghjkmnpqrstuvwxyz.');
        this.openNotes(g);
        return true;
      }
      case 'join': {
        if (args.length !== 1) return fail('Usage: :join <geohash>');
        const g = normalizeGeohash(args[0]!);
        if (!g) return fail('Invalid geohash. Use 1-12 characters: 0123456789bcdefghjkmnpqrstuvwxyz.');
        this.openChannel(g);
        return true;
      }
      case 'leave':
        if (args.length) return fail('Usage: :leave');
        if (this.view !== 'channel') return fail('Not in a channel. Use :join <geohash>.');
        this.leaveChannel();
        return true;
      case 'dms':
        this.openDms();
        return true;
      case 'msg': {
        const first = splitFirstToken(argsText);
        if (!first.first) return fail('Usage: :msg <npub|nprofile|hex> [text]');
        const peer = parsePubkeyInput(first.first);
        if (!peer) return fail('Invalid recipient. Use an npub, nprofile or 64-character hex key.');
        if (peer === me) return fail('You cannot message yourself.');
        if (this.isBlocked(peer)) return fail(`You blocked @${this.displayName(peer, false)}. Unblock before sending.`);
        this.openDmConversation(peer);
        const text = first.hasSpace ? first.rest.trim() : '';
        if (!text) return true;
        const err = await this.sendDmContent(peer, text);
        if (err) return fail(err);
        return true;
      }
      case 'profile': {
        if (args.length > 1) return fail('Usage: :profile [npub|nprofile|hex]');
        const pk = args.length ? parsePubkeyInput(args[0]!) : me;
        if (!pk) return fail('Invalid public key. Use an npub, nprofile or 64-character hex key.');
        this.openProfile(pk);
        return true;
      }
      case 'hug':
      case 'slap': {
        if (args.length > 1) return fail(`Usage: :${def.name} [npub|nprofile|hex]`);
        let target: string | undefined;
        if (args.length === 1) {
          const pk = parsePubkeyInput(args[0]!);
          if (!pk) return fail('Invalid target. Use an npub, nprofile or 64-character hex key.');
          target = pk;
        }
        const err = await this.sendActionEmote(def.name, target);
        if (err) return fail(err);
        return true;
      }
      case 'send': {
        const split = splitFirstToken(argsText);
        if (!split.first || !split.hasSpace || !split.rest.trim()) return fail('Usage: :send <geohash> <message>');
        const geohash = normalizeGeohash(split.first);
        if (!geohash) return fail('Invalid geohash. Use 1-12 characters: 0123456789bcdefghjkmnpqrstuvwxyz.');
        const err = await this.sendGeohashMessageTo(geohash, split.rest.trim());
        if (err) return fail(err);
        this.showToast(`Sent to #${geohash}.`, 'success', 2200);
        return true;
      }
      case 'me': {
        const action = argsText.trim();
        if (!action) return fail('Usage: :me <action>');
        const err = await this.sendActionEmote('me', undefined, action);
        if (err) return fail(err);
        return true;
      }
      case 'nick': {
        const username = argsText.trim();
        if (!username) return fail('Usage: :nick <username>');
        const err = await this.changeOwnUsername(username);
        if (err) return fail(err);
        return true;
      }
      case 'block':
      case 'unblock': {
        if (args.length !== 1) return fail(`Usage: :${def.name} <npub|nprofile|hex>`);
        const pk = parsePubkeyInput(args[0]!);
        if (!pk) return fail('Invalid public key. Use an npub, nprofile or 64-character hex key.');
        if (pk === me) return fail('You cannot block yourself.');
        const isB = this.blocked.has(pk);
        if (def.name === 'block') {
          if (isB) {
            this.showToast(`@${this.displayName(pk, false)} is already blocked.`, 'info', 2400);
            return true;
          }
          if (this.blocked.size >= DEFAULTS.maxBlocked) return fail(`Block list is full (${DEFAULTS.maxBlocked}).`);
          this.toggleBlock(pk);
          return true;
        }
        if (!isB) {
          this.showToast(`@${this.displayName(pk, false)} is not blocked.`, 'info', 2400);
          return true;
        }
        this.toggleBlock(pk);
        return true;
      }
      case 'blocked':
        this.openSettings('filters');
        return true;
      case 'settings':
        this.openSettings('account');
        return true;
      case 'refresh':
        if (this.view === 'home') {
          void this.startGeoGlobalCollector(this.session);
          this.renderCurrentView();
          this.showToast('Refreshing geohash feed.', 'info', 1800);
        } else if (this.view === 'channel' && this.channelChat) {
          this.restartChannelChat(this.channelChat, false);
          this.showToast('Refreshing channel.', 'info', 1800);
        } else if (this.view === 'notes') {
          if (!this.notesFeed.loaded) void this.loadNotes(this.session);
          else void this.refreshNotes(true);
        } else if (this.view === 'dms') {
          void this.backfillDms();
          this.showToast('Checking relays.', 'info', 1800);
        } else {
          this.showToast('Nothing to refresh.', 'info', 1600);
        }
        return true;
      case 'clear':
        if (this.view === 'notes') {
          this.clearActiveFeed();
          return true;
        }
        if (this.view === 'channel' && this.channelChat) {
          this.restartChannelChat(this.channelChat, true);
          return true;
        }
        this.showToast('Clear works in Notes and channels.', 'info', 2400);
        return false;
      case 'help':
        void this.openHelp();
        return true;
      case 'panic':
        void this.panicWipe();
        return true;
      default:
        return fail('Command unavailable.');
    }
  }

  // ───────────────────────────── content delegation & normal-mode keys ─────────────────────────────

  private onContentClick(ev: MouseEvent): void {
    const target = ev.target as HTMLElement | null;
    if (!target) return;
    const actionEl = target.closest<HTMLElement>('[data-action]');
    if (actionEl) {
      const action = actionEl.dataset.action;
      if (action === 'menu') {
        const row = actionEl.closest<HTMLElement>('.msg');
        if (row) {
          const rect = actionEl.getBoundingClientRect();
          this.openMenuForRow(row, rect.right, rect.bottom - 4, true, actionEl);
        }
        ev.preventDefault();
        return;
      }
      if (action === 'profile') {
        const pk = actionEl.dataset.pubkey ?? '';
        ev.preventDefault();
        this.openProfile(pk);
        return;
      }
      if (action === 'open-geohash') {
        const g = actionEl.dataset.geohash ?? '';
        ev.preventDefault();
        this.openChannel(g);
        return;
      }
      if (action === 'reaction') {
        ev.preventDefault();
        ev.stopPropagation();
        const row = actionEl.closest<HTMLElement>('.msg');
        const reaction = actionEl.dataset.reaction ?? '';
        if (!row || !reaction) return;
        this.handleChipReaction(row, reaction);
        return;
      }
      if (action === 'reveal') {
        ev.preventDefault();
        const row = actionEl.closest<HTMLElement>('.msg');
        const id = actionEl.dataset.messageId ?? row?.dataset.messageId;
        if (!id) return;
        this.revealedIds.add(id);
        this.rerenderAfterReveal(id);
        return;
      }
      if (action === 'toggle-expand') {
        ev.preventDefault();
        const id = actionEl.dataset.messageId;
        if (!id) return;
        if (this.expandedMessageIds.has(id)) this.expandedMessageIds.delete(id);
        else this.expandedMessageIds.add(id);
        this.rerenderAfterReveal(id);
        return;
      }
      if (action === 'reply-jump') {
        ev.preventDefault();
        const targetId = actionEl.dataset.target;
        if (targetId) this.scrollToMessage(targetId);
        return;
      }
      return;
    }
    if (target.closest('button, a, input, textarea, select, video, audio, img, .media-card, .reaction-chip, .mention, .origin-badge')) return;
    const row = target.closest<HTMLElement>('.msg');
    if (!row || row.dataset.scope === 'home') return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim()) return;
    this.openMenuForRow(row, ev.clientX, ev.clientY, false, row);
  }

  private onContentContextMenu(ev: MouseEvent): void {
    const target = ev.target as HTMLElement | null;
    if (!target) return;
    const row = target.closest<HTMLElement>('.msg');
    if (!row || row.dataset.scope === 'home') return;
    if (target.closest('a, input, textarea, select, video, audio')) return;
    ev.preventDefault();
    this.closePopup(false);
    this.openMenuForRow(row, ev.clientX, ev.clientY, false, row);
  }

  private onContentKeyDown(ev: KeyboardEvent): void {
    const target = ev.target as HTMLElement | null;
    if (!target || !target.classList.contains('msg')) return;
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      const rect = target.getBoundingClientRect();
      this.openMenuForRow(target, rect.right - 8, rect.bottom - 8, true, target);
    }
  }

  private openMenuForRow(row: HTMLElement, x: number, y: number, fromButton: boolean, trigger: HTMLElement): void {
    const id = row.dataset.messageId;
    const scope = row.dataset.scope;
    if (!id || !scope) return;
    if (scope === 'dm') {
      const peer = row.dataset.peer ?? '';
      const msg = this.dm.convs.get(peer)?.messages.get(id);
      if (!msg) {
        this.showToast('That message is no longer loaded.', 'error');
        return;
      }
      this.openMessageMenu('dm', msg, x, y, trigger);
      this.popup!.fromButton = fromButton;
      if (!fromButton) this.renderPopup();
      return;
    }
    if (scope === 'chat') {
      const chat = this.channelChat;
      const msg = chat?.messages.get(id);
      if (!chat || !msg) {
        this.showToast('That message is no longer loaded.', 'error');
        return;
      }
      this.openMessageMenu('chat', msg, x, y, trigger);
      this.popup!.fromButton = fromButton;
      if (!fromButton) this.renderPopup();
      return;
    }
    const feed = this.activeFeed();
    const msg = feed?.items.get(id);
    if (!feed || !msg) {
      this.showToast('That message is no longer loaded.', 'error');
      return;
    }
    this.openMessageMenu('notes', msg, x, y, trigger);
    this.popup!.fromButton = fromButton;
    if (!fromButton) this.renderPopup();
  }

  private handleChipReaction(row: HTMLElement, content: string): void {
    const id = row.dataset.messageId ?? '';
    if (row.dataset.scope === 'dm') {
      const peer = row.dataset.peer ?? '';
      const msg = this.dm.convs.get(peer)?.messages.get(id);
      if (msg) void this.toggleDmReaction(msg, content);
      return;
    }
    if (row.dataset.scope === 'home') {
      const geohash = row.dataset.geohash ?? '';
      const author = row.dataset.author ?? '';
      if (geohash && author) void this.toggleGeoReaction({ id, pubkey: author, geohash }, content, 'home');
      return;
    }
    if (row.dataset.scope === 'chat') {
      const msg = this.channelChat?.messages.get(id);
      if (msg) void this.toggleChatReaction(msg, content);
      return;
    }
    const msg = this.activeFeed()?.items.get(id);
    if (msg) void this.togglePublicReaction(msg, content);
  }

  private rerenderAfterReveal(messageId: string): void {
    if (!this.refs) return;
    if (this.view === 'home') {
      this.renderHomeFeed();
      this.updateChromeTitleOnly();
      return;
    }
    if (this.view === 'dms') {
      this.saveDmViewPos();
      this.renderDmsView();
      this.updateChromeTitleOnly();
      return;
    }
    if (this.view === 'channel' && this.channelChat) {
      const row = this.refs.content.querySelector<HTMLElement>(`.msg[data-message-id="${CSS.escape(messageId)}"]`);
      if (row) this.rerenderChatPreserving(this.channelChat);
      return;
    }
    const feed = this.activeFeed();
    if (!feed) return;
    const row = this.refs.content.querySelector<HTMLElement>(`.msg[data-message-id="${CSS.escape(messageId)}"]`);
    if (row) {
      // Preserve scroll precisely while swapping the row.
      const el = this.refs.content.querySelector<HTMLElement>('.feed-scroll');
      if (el) this.captureFeedScroll(feed, el);
      this.renderFeedView(feed, { restore: true });
      this.updateChromeTitleOnly();
    }
  }

  private scrollEl(): HTMLElement | null {
    return this.refs?.content.querySelector<HTMLElement>('.feed-scroll, .dm-thread-scroll') ?? null;
  }

  private scrollActiveBy(delta: number, horizontal = false): void {
    const el = this.scrollEl();
    if (!el) return;
    if (horizontal) {
      el.scrollLeft = clamp(el.scrollLeft + delta, 0, Math.max(0, el.scrollWidth - el.clientWidth));
      return;
    }
    el.scrollTop = clamp(el.scrollTop + delta, 0, Math.max(0, el.scrollHeight - el.clientHeight));
  }

  private scrollActiveTo(where: 'top' | 'bottom'): void {
    const el = this.scrollEl();
    if (!el) return;
    el.scrollTop = where === 'top' ? 0 : el.scrollHeight;
  }

  private handleNormalKey(ev: KeyboardEvent): void {
    const key = ev.key;
    if (this.normalPrefix === 'g') {
      this.normalPrefix = '';
      this.updateModeChip();
      ev.preventDefault();
      if (key === 'g') this.scrollActiveTo('top');
      return;
    }
    if (this.normalPrefix === 'Z') {
      this.normalPrefix = '';
      this.updateModeChip();
      ev.preventDefault();
      if (key === 'Q') void this.panicWipe();
      return;
    }
    if (key === 'g') {
      ev.preventDefault();
      this.normalPrefix = 'g';
      this.updateModeChip();
      return;
    }
    if (key === 'Z') {
      ev.preventDefault();
      this.normalPrefix = 'Z';
      this.updateModeChip();
      return;
    }
    switch (key) {
      case 'i':
      case 'a':
      case 'I':
      case 'A':
        ev.preventDefault();
        this.focusComposer();
        break;
      case ':':
        ev.preventDefault();
        this.enterCommand('');
        break;
      case 'h':
        ev.preventDefault();
        this.scrollActiveBy(-54, true);
        break;
      case 'j':
        ev.preventDefault();
        this.scrollActiveBy(54);
        break;
      case 'k':
        ev.preventDefault();
        this.scrollActiveBy(-54);
        break;
      case 'l':
        ev.preventDefault();
        this.scrollActiveBy(54, true);
        break;
      case 'G':
        ev.preventDefault();
        this.scrollActiveTo('bottom');
        break;
      default:
        break;
    }
  }

  private onGlobalKeyDown(ev: KeyboardEvent): void {
    if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === 'x') {
      ev.preventDefault();
      ev.stopPropagation();
      void this.panicWipe();
      return;
    }
    if (!this.auth) return;
    if (ev.key === 'Shift' || ev.key === 'Control' || ev.key === 'Alt' || ev.key === 'Meta' || ev.key === 'CapsLock') return;
    const target = ev.target as HTMLElement | null;
    const isTyping = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
    if (ev.key === 'Escape') {
      if (ev.isComposing) return;
      if (this.overlay) {
        ev.preventDefault();
        this.closeOverlay();
        return;
      }
      if (this.popup) {
        ev.preventDefault();
        this.closePopup(true);
        return;
      }
      if (isTyping) return;
      if (this.mode === 'command') {
        ev.preventDefault();
        this.exitComposerMode(true);
        return;
      }
      if (this.mode === 'insert') {
        ev.preventDefault();
        this.exitComposerMode(true);
        return;
      }
      if (this.view === 'channel' && this.channelChat) {
        ev.preventDefault();
        this.leaveChannel();
        return;
      }
      if (this.normalPrefix) {
        ev.preventDefault();
        this.normalPrefix = '';
        this.updateModeChip();
      }
      return;
    }
    if (this.overlay || this.popup) return;
    if (isTyping) return;
    if (ev.ctrlKey || ev.altKey || ev.metaKey) {
      if (this.mode === 'normal' && ev.ctrlKey && !ev.altKey && !ev.metaKey && (ev.key === 'd' || ev.key === 'u' || ev.key === 'f' || ev.key === 'b')) {
        ev.preventDefault();
        const el = this.scrollEl();
        if (el) {
          const dir = ev.key === 'd' || ev.key === 'f' ? 1 : -1;
          const fraction = ev.key === 'd' || ev.key === 'u' ? 0.5 : 0.9;
          this.scrollActiveBy(dir * Math.max(160, Math.round(el.clientHeight * fraction)));
        }
      }
      return;
    }
    if (this.mode !== 'normal' || ev.isComposing) return;
    this.handleNormalKey(ev);
  }

  // ───────────────────────────── lifecycle: panic wipe ─────────────────────────────

  private async panicWipe(): Promise<void> {
    if ((this as unknown as { wiping?: boolean }).wiping) return;
    (this as unknown as { wiping?: boolean }).wiping = true;
    const signer = this.auth?.signer ?? null;
    this.session++;
    this.identityAttempt++;
    try {
      this.stopNotesTimer();
      if (this.profileFlushTimer !== null) clearTimeout(this.profileFlushTimer);
      if (this.dmQueueTimer !== null) clearTimeout(this.dmQueueTimer);
      if (this.toastTimer !== null) clearTimeout(this.toastTimer);
      this.profileFlushTimer = null;
      this.dmQueueTimer = null;
      this.toastTimer = null;
      this.toastPeer = null;
      for (const t of [...this.trackers]) t.cancel();
      this.trackers.clear();
      for (const c of [...this.miningCancels]) c();
      this.miningCancels.clear();
      // Synchronously neutralize all in-memory secrets and references.
      this.cancelRemoteWait(false);
      this.wipeIdentityInputs();
      if (signer) void signer.close().catch(() => undefined);
      this.pool?.destroy();
      this.pool = null;
      this.auth = null;
      this.refs = null;
      this.overlay = null;
      this.overlayTrigger = null;
      this.popup = null;
      this.popupTrigger = null;
      this.runViewCleanups();
      this.runMediaCleanup();
      clearEl(this.overlayRoot);
      clearEl(this.popupRoot);
      clearEl(this.toastRoot);
      clearEl(this.root);
      const wiped = createEl('div', { class: 'gate-screen', attrs: { role: 'status', 'aria-live': 'assertive' } });
      wiped.append(
        createEl('pre', { class: 'boot-logo', text: BOOT_LOGO, attrs: { 'aria-hidden': 'true' } }),
        createEl('p', { class: 'gate-line', text: '! session wiped' }),
        createEl('p', { class: 'gate-error', text: 'keys, messages and local data cleared. Restarting with a new random identity.' }),
      );
      this.root.append(wiped);
      try {
        this.storage?.clear();
      } catch {
        // ignore
      }
      try {
        localStorage.clear();
      } catch {
        // ignore
      }
      try {
        sessionStorage.clear();
      } catch {
        // ignore
      }
      try {
        for (const c of document.cookie.split('; ')) {
          const name = c.split('=')[0];
          if (name) document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
        }
      } catch {
        // ignore
      }
      const idb = (indexedDB as unknown as { databases?: () => Promise<{ name?: string }[]> }).databases;
      if (typeof idb === 'function') {
        void indexedDB.databases().then((dbs) => {
          for (const db of dbs) if (db.name) indexedDB.deleteDatabase(db.name);
        }).catch(() => undefined);
      }
      try {
        if ('caches' in window) {
          void caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k)))).catch(() => undefined);
        }
      } catch {
        // ignore
      }
      this.notesFeeds.clear();
      this.notesScope = 'all';
      this.notesFeeds.set('all', this.newFeed('notes'));
      this.closeHomeReactionSubs();
      this.geoReactions.clear();
      this.compactReactions.clear();
      this.seenGeoControlIds.clear();
      this.pendingGeoControls = [];
      this.expandedMessageIds.clear();
      this.channelChat = null;
      this.geoHistory.clear();
      if (this.geoHistoryTimer !== null) { clearTimeout(this.geoHistoryTimer); this.geoHistoryTimer = null; }
      if (this.homeRefreshTimer !== null) { clearTimeout(this.homeRefreshTimer); this.homeRefreshTimer = null; }
      if (this.geoGlobalTimer !== null) { clearInterval(this.geoGlobalTimer); this.geoGlobalTimer = null; }
      if (this.geoIngestTimer !== null) { clearTimeout(this.geoIngestTimer); this.geoIngestTimer = null; }
      this.geoGlobalSeen.clear();
      this.geoIngestQueue = [];
      this.geoIngestBacklog.clear();
      this.geoIngestPending.clear();
      this.geoScanInFlight = false;
      this.homeRefreshDirty = false;
      this.geoGlobalSub?.close();
      this.geoGlobalSub = null;
      this.profiles.clear();
      this.dm.convs.clear();
      this.dm.queue = [];
      this.drafts.clear();
      this.mentionTokens = [];
      this.composerText = '';
      this.commandBuffer = '';
      this.mode = 'normal';
      this.savedMode = 'normal';
      this.pendingRestoreGeohash = null;
      this.replyTo = null;
      this.identityPersistVersion++;
      this.identityStoredSecure = false;
      this.resetIdentityUi(false);
      document.title = 'heaven';
      try {
        const secure = await import('./secureStore');
        await secure.clearVault();
      } catch {
        // ignore
      }
    } finally {
      // Replace the history entry with a clean document; boot generates a fresh random identity.
      window.location.replace(window.location.pathname);
    }
  }

  private attachGlobalListeners(): void {
    this.globalKeyHandler = (ev: KeyboardEvent) => this.onGlobalKeyDown(ev);
    window.addEventListener('keydown', this.globalKeyHandler, true);
    this.viewSwitchPointerHandler = (ev: PointerEvent) => {
      this.pointerViewSwitchAt = this.isViewSwitchControl(ev.target) ? performance.now() : 0;
    };
    document.addEventListener('pointerdown', this.viewSwitchPointerHandler, true);
    this.resizeHandler = () => {
      if (this.popup) this.closePopup(false);
      this.updateViewportVar();
    };
    window.addEventListener('resize', this.resizeHandler);
    this.visualViewportHandler = () => this.updateViewportVar();
    window.visualViewport?.addEventListener('resize', this.visualViewportHandler);
    window.visualViewport?.addEventListener('scroll', this.visualViewportHandler);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || !this.auth) return;
      void this.scanRecentGeohashMessages(this.session);
      if (this.view === 'notes' && this.notesFeed.loaded) void this.refreshNotes(false);
    });
    window.addEventListener('focus', () => {
      if (this.auth) void this.scanRecentGeohashMessages(this.session);
    });
    window.addEventListener('online', () => {
      if (this.auth) void this.scanRecentGeohashMessages(this.session);
    });
    window.addEventListener('pagehide', () => {
      if (this.geoHistory.size > 0) this.flushGeoHistory();
    });
    this.updateViewportVar();
  }

  private updateViewportVar(): void {
    const h = Math.round(window.visualViewport?.height ?? window.innerHeight);
    const changed = h !== this.appHeight;
    // Keep bottom-pinned message views following the footer when the mobile keyboard opens/closes.
    const scroller = changed ? this.scrollEl() : null;
    const wasAtBottom = scroller ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 60 : false;
    this.appHeight = h;
    document.documentElement.style.setProperty('--app-height', `${h}px`);
    if (scroller && wasAtBottom && scroller.isConnected) {
      requestAnimationFrame(() => {
        if (scroller.isConnected && this.appHeight === h) scroller.scrollTop = scroller.scrollHeight;
      });
    }
  }
}

function comparePublicMsg(a: PublicMessage, b: PublicMessage): number {
  const ta = displayTime(a.created_at);
  const tb = displayTime(b.created_at);
  return ta - tb || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function lastETag(tags: string[][]): string | null {
  for (let i = tags.length - 1; i >= 0; i--) {
    const t = tags[i]!;
    if (t[0] === 'e' && typeof t[1] === 'string' && /^[0-9a-f]{64}$/.test(t[1])) return t[1];
  }
  return null;
}

function renderRefreshError(content: ParentNode | null, message: string | undefined): void {
  if (!content) return;
  const scroll = content.querySelector<HTMLElement>('.feed-scroll');
  if (!scroll) return;
  let banner = scroll.querySelector<HTMLElement>('.refresh-banner');
  if (!message) {
    banner?.remove();
    return;
  }
  if (!banner) {
    banner = createEl('div', { class: 'feed-banner refresh-banner', role: 'status' });
    scroll.prepend(banner);
  }
  clearEl(banner);
  banner.append(icon('info', 14), createEl('span', { text: message }));
}

let fatalBoundaryShown = false;

/** Last-resort terminal error boundary: no secrets, payloads or stack traces are shown. */
function showFatalBoundary(): void {
  if (fatalBoundaryShown) return;
  fatalBoundaryShown = true;
  try {
    const app = document.getElementById('app');
    if (!app) return;
    app.replaceChildren();
    document.getElementById('overlay-root')?.replaceChildren();
    document.getElementById('popup-root')?.replaceChildren();
    document.getElementById('toast-root')?.replaceChildren();
    const wrap = createEl('div', { class: 'gate-screen', attrs: { role: 'alertdialog', 'aria-label': 'Something went wrong in heaven' } });
    wrap.append(
      createEl('span', { class: 'gate-glyph', text: '!', attrs: { 'aria-hidden': 'true' } }),
      createEl('h1', { class: 'gate-title', text: 'Something went wrong in heaven' }),
      createEl('p', { class: 'gate-error', text: 'An unexpected error interrupted the terminal. No sensitive details are shown here. Reload for a fresh session or wipe all local data.' }),
    );
    const actions = createEl('div', { class: 'gate-actions' });
    const reload = createEl('button', { class: 'btn primary', type: 'button', text: 'reload' });
    reload.addEventListener('click', () => window.location.reload());
    const wipe = createEl('button', { class: 'btn danger-text', type: 'button', text: 'PANIC wipe' });
    wipe.addEventListener('click', () => {
      try {
        localStorage.clear();
        sessionStorage.clear();
      } catch {
        // ignore
      }
      window.location.replace(window.location.pathname);
    });
    actions.append(reload, wipe);
    wrap.append(actions);
    app.append(wrap);
    reload.focus({ preventScroll: true });
  } catch {
    // ignore boundary rendering failures
  }
}

export function bootstrap(): void {
  window.addEventListener('error', () => showFatalBoundary());
  window.addEventListener('unhandledrejection', () => showFatalBoundary());
  try {
    new App();
  } catch {
    showFatalBoundary();
  }
}
