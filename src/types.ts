import type { Event, UnsignedEvent } from 'nostr-tools/pure';

export type SignerKind = 'local' | 'generated' | 'nip07' | 'nip46';

export interface LegacyDecryptCapable {
  /** Read-only legacy v2 envelope decryption. Only LocalSigner implements this. */
  decryptLegacyV2(peerXOnlyPubkey: string, legacyCiphertext: string): Promise<string>;
}

export interface LegacyEncryptCapable {
  /** Legacy v2 envelope encryption for Bitchat/glub compatibility wraps. Only LocalSigner implements this. */
  encryptLegacyV2(peerXOnlyPubkey: string, plaintext: string): Promise<string>;
}

export interface Signer {
  readonly kind: SignerKind;
  getPublicKey(): Promise<string>;
  signEvent(template: { kind: number; created_at: number; tags: string[][]; content: string }): Promise<Event>;
  nip44Encrypt(peerPubkey: string, plaintext: string): Promise<string>;
  nip44Decrypt(peerPubkey: string, ciphertext: string): Promise<string>;
  close(): Promise<void>;
}

export type ThemeId = 'neuromancer' | 'coldwave' | 'blade-runner' | 'matrix' | 'burning-chrome' | 'hardwired' | 'cyberpunk';

export interface Settings {
  /** Always the built-in relay set; relays are not user-editable. */
  relays: string[];
  /** Outgoing bits apply to notes and DM wraps; incoming minimums filter public events and DM wraps (0 = off). */
  pow: {
    publicMine: number;
    dmMine: number;
    publicMin: number;
    dmMin: number;
  };
  crtEffects: boolean;
  theme: ThemeId;
  /** Privacy: hide message timestamps and day separators across all views. */
  hideTimestamps: boolean;
  /** Privacy: omit word-filtered messages entirely instead of showing a hidden placeholder. */
  hideFiltered: boolean;
}

export interface Profile {
  pubkey: string;
  eventId: string;
  created_at: number;
  name?: string;
  display_name?: string;
  about?: string;
  picture?: string;
  banner?: string;
  nip05?: string;
  website?: string;
  lud16?: string;
  lud06?: string;
  raw: Record<string, unknown>;
  tags?: string[][];
  fetchedAt: number;
}

export interface ReactionInfo {
  /** emoji/content -> pubkey -> reaction event id/rumor id */
  byContent: Map<string, Map<string, string>>;
  /** all reaction event ids/rumor ids seen for dedupe */
  eventIds: Set<string>;
}

export interface ReplyRef {
  id: string;
  author?: string;
  excerpt?: string;
}

export interface PublicMessage {
  id: string;
  pubkey: string;
  created_at: number;
  content: string;
  tags: string[][];
  geohashes: string[];
  /** `n` tag nickname for geohash notes (untrusted display text). */
  nickname?: string;
  replyTo?: ReplyRef;
  reactions: ReactionInfo;
  deleted?: boolean;
  url: string;
  /** Original signed event for the JSON viewer when available. */
  rawEvent?: Event;
}

/** A geohash-channel chat message (kind 20000 ephemeral). */
export interface ChatMessage {
  id: string;
  pubkey: string;
  created_at: number;
  content: string;
  nickname?: string;
  teleported?: boolean;
  fromMe: boolean;
  delivery?: 'sending' | 'sent' | 'failed';
  /** Original signed kind-20000 event (for the JSON viewer). */
  rawEvent?: Event;
  /** Persisted media metadata (imeta tags) for restored rows. */
  tags?: string[][];
}

export interface GeoParticipant {
  pubkey: string;
  nickname?: string;
  lastSeen: number;
}

export interface ChannelChat {
  geohash: string;
  messages: Map<string, ChatMessage>;
  order: string[];
  loading: boolean;
  loaded: boolean;
  error?: string;
  relays: string[];
  subscription?: { close(): void };
  reactionSub?: { close(): void };
  reactionTargetSubs?: { close(): void }[];
  reactionTargetSubscribed?: Set<string>;
  reactionTargetTimer?: number;
  reactions: Map<string, ReactionInfo>;
  pendingReactions?: { target: string; emoji: string; pubkey: string; eventId: string }[];
  participants: Map<string, GeoParticipant>;
  ownPubkey?: string;
  seenRaw: Set<string>;
  atBottom: boolean;
  newCount: number;
  anchorId?: string;
  anchorOffset?: number;
  anchorTime?: number;
  scrollRatio?: number;
  scrollTop?: number;
}

export interface DmMessage {
  id: string;
  peer: string;
  sender: string;
  fromMe: boolean;
  created_at: number;
  content: string;
  kind: 14;
  replyTo?: ReplyRef;
  reactions: ReactionInfo;
  status: 'pending' | 'sent' | 'failed';
  statusDetail?: string;
  retryAction?: () => void;
  localOnly?: boolean;
  deleted?: boolean;
  nonce?: string;
  /** NYM shared DM message id (`x` tag) used by NYM as its reaction target. */
  nymMessageId?: string;
  /** Bitchat/glub embedded TLV message id (glub uses this as its message id). */
  bitchatMessageId?: string;
  /** Additional client ids (wrap ids, embedded/rumor ids) that may name this message in reactions. */
  aliases?: string[];
  url: string;
  rawEvent?: Record<string, unknown>;
}

export interface DmConversation {
  peer: string;
  messages: Map<string, DmMessage>;
  order: string[];
  unread: number;
  loaded: boolean;
}

export interface BitchatMediaDescriptor {
  v: number;
  u: string;
  k: string;
  h: string;
  p: string;
  m: string;
  n: string;
  s: number;
}

export type FeedKind = 'notes';

export interface PublicFeed {
  kind: FeedKind;
  geohash?: string;
  items: Map<string, PublicMessage>;
  order: string[];
  loaded: boolean;
  loading: boolean;
  error?: string;
  loadingOlder?: boolean;
  olderError?: string;
  olderExhausted?: boolean;
  atBottom: boolean;
  anchorId?: string;
  anchorOffset?: number;
  anchorTime?: number;
  scrollRatio?: number;
  newCount: number;
  scrollTop?: number;
  subscription?: { close(): void };
  seenRaw: Set<string>;
  reactionSubs: { close(): void }[];
  subscribedReactionTargets: Set<string>;
  refreshTimer?: number;
  lastRefreshAt?: number;
  refreshError?: string;
}

export interface OverlayState {
  type: 'profile' | 'settings' | 'help' | 'confirm' | 'json' | 'users';
  pubkey?: string;
  jsonTitle?: string;
  jsonBody?: string;
  usersGeohash?: string;
  profileLoading?: boolean;
  profileRefreshing?: boolean;
  profileError?: string;
  profileNotFound?: boolean;
  avatarLoaded?: boolean;
  bannerLoaded?: boolean;
  avatarError?: boolean;
  bannerError?: boolean;
  settingsTab?: SettingsTab;
}

export type SettingsTab = 'account' | 'filters' | 'appearance' | 'privacy';

export interface MentionToken {
  start: number;
  end: number;
  pubkey: string;
  display: string;
}

export interface ComposerDraft {
  text: string;
  tokens: MentionToken[];
  replyTo?: ReplyRef;
}

export interface MessageMenuState {
  messageId: string;
  scope: 'notes' | 'chat' | 'dm';
  feed?: PublicFeed;
  dmPeer?: string;
  message: PublicMessage | DmMessage | ChatMessage;
  x: number;
  y: number;
  fromButton?: boolean;
  customReactionOpen?: boolean;
  customInput?: string;
  customError?: string;
}

export interface AuthState {
  signer: Signer;
  pubkey: string;
  npub: string;
  kind: SignerKind;
  localKey: boolean;
  /** Session-only fallback handle ("angelNNNN") until a real kind-0 profile exists. */
  defaultName?: string;
}

export interface AutocompleteItem {
  kind: 'command' | 'identity' | 'mention';
  label: string;
  sublabel?: string;
  insert: string;
  pubkey?: string;
  display?: string;
  /** Plain @name#suffix mention for geohash chat (no nostr: URI conversion). */
  plainMention?: boolean;
  description?: string;
  command?: string;
}

export interface AutocompleteState {
  items: AutocompleteItem[];
  index: number;
  replaceStart: number;
  replaceEnd: number;
  mode: 'command' | 'arg' | 'mention';
}

export const isHex64 = (s: string): boolean => /^[0-9a-f]{64}$/.test(s);

export type SafeEvent = Event;
export type SafeUnsigned = UnsignedEvent;
