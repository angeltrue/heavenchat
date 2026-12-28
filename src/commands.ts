export interface CommandDef {
  name: string;
  aliases?: string[];
  args?: string;
  description: string;
  category: 'navigation' | 'chat' | 'social' | 'moderation' | 'system' | 'settings';
  takesUser?: boolean;
  optionalUser?: boolean;
}

/** Single source of truth for command-line commands, completion and Help. Commands use ':' like Vim. */
export const COMMANDS: CommandDef[] = [
  { name: 'q', aliases: ['q!', 'quit'], description: 'Close the channel, notes or DM thread', category: 'navigation' },
  { name: 'home', description: 'Open Home (all logged geohash messages)', category: 'navigation' },
  { name: 'notes', args: '[geohash]', description: 'Open the note browser for all geohashes or one channel', category: 'navigation' },
  { name: 'join', args: '<geohash>', description: 'Join a geohash chat channel', category: 'navigation' },
  { name: 'leave', description: 'Leave the geohash channel and return Home', category: 'navigation' },
  { name: 'dms', description: 'Open direct messages', category: 'navigation' },
  { name: 'send', args: '<geohash> <message>', description: 'Send a chat message to a geohash without joining', category: 'chat' },
  { name: 'msg', aliases: ['dm'], args: '<npub|nprofile|hex> [text]', description: 'Open a DM and optionally send encrypted text', category: 'chat', takesUser: true },
  { name: 'profile', aliases: ['whois'], args: '[npub|nprofile|hex]', description: 'Open a profile (no argument opens your own)', category: 'social', takesUser: true, optionalUser: true },
  { name: 'hug', args: '[npub|nprofile|hex]', description: 'Send a neural-net sync action emote', category: 'social', takesUser: true, optionalUser: true },
  { name: 'slap', args: '[npub|nprofile|hex]', description: 'Send a neural-spike action emote', category: 'social', takesUser: true, optionalUser: true },
  { name: 'me', args: '<action>', description: 'Send a custom action line: * you <action> *', category: 'chat' },
  { name: 'nick', args: '<username>', description: 'Change your username (publishes kind 0)', category: 'settings' },
  { name: 'block', args: '<npub|nprofile|hex>', description: 'Block a user locally', category: 'moderation', takesUser: true },
  { name: 'unblock', args: '<npub|nprofile|hex>', description: 'Unblock a user', category: 'moderation', takesUser: true },
  { name: 'blocked', description: 'Open the blocked list in Settings', category: 'moderation' },
  { name: 'settings', description: 'Open Settings', category: 'settings' },
  { name: 'refresh', description: 'Fetch fresh data for the current view', category: 'system' },
  { name: 'clear', description: 'Clear saved history for the current channel or reload Notes', category: 'system' },
  { name: 'help', aliases: ['h'], description: 'Open the help screen', category: 'system' },
  { name: 'panic', aliases: ['wipe'], description: 'Wipe all memory and local data immediately', category: 'system' },
];

export interface CommandLookup {
  def: CommandDef;
  usedName: string;
}

export function allCommandNames(): { name: string; canonical: string; def: CommandDef; alias: boolean }[] {
  const out: { name: string; canonical: string; def: CommandDef; alias: boolean }[] = [];
  for (const def of COMMANDS) {
    out.push({ name: def.name, canonical: def.name, def, alias: false });
    for (const a of def.aliases ?? []) out.push({ name: a, canonical: def.name, def, alias: true });
  }
  return out;
}

export function lookupCommand(name: string): CommandLookup | null {
  const n = name.toLowerCase();
  for (const def of COMMANDS) {
    if (def.name === n) return { def, usedName: n };
    if (def.aliases?.includes(n)) return { def, usedName: n };
  }
  return null;
}

export interface ParsedCommand {
  rawName: string;
  argsText: string;
  args: string[];
}

/** Parses a Vim-style command line. Only a leading ':' is accepted as a prefix; '/' is plain text. */
export function parseCommandLine(input: string): ParsedCommand | null {
  let s = input.trim();
  if (!s) return null;
  if (s.startsWith(':')) s = s.slice(1).trimStart();
  if (!s) return null;
  const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(s);
  if (!m) return null;
  const rawName = m[1]!;
  const argsText = (m[2] ?? '').trim();
  const args = argsText ? argsText.split(/\s+/) : [];
  return { rawName, argsText, args };
}

/** First token of a command's arguments, for commands that take one identity. */
export function firstToken(input: string): string {
  return input.trim().split(/\s+/)[0] ?? '';
}

/** Split a command line into first token and the remainder; helps argument completion. */
export function splitFirstToken(input: string): { first: string; rest: string; hasSpace: boolean; restStart: number } {
  const leading = input.length - input.trimStart().length;
  const trimmed = input.slice(leading);
  const m = /^(\S+)(\s*)([\s\S]*)$/.exec(trimmed);
  if (!m) return { first: '', rest: '', hasSpace: false, restStart: leading };
  const first = m[1]!;
  const space = m[2] ?? '';
  const rest = m[3] ?? '';
  return { first, rest, hasSpace: space.length > 0, restStart: leading + first.length + space.length };
}
