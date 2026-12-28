export const HELP_LOGO = [
  '██╗  ██╗███████╗ █████╗ ██╗   ██╗███████╗███╗   ██╗',
  '██║  ██║██╔════╝██╔══██╗██║   ██║██╔════╝████╗  ██║',
  '███████║█████╗  ███████║██║   ██║█████╗  ██╔██╗ ██║',
  '██╔══██║██╔══╝  ██╔══██║╚██╗ ██╔╝██╔══╝  ██║╚██╗██║',
  '██║  ██║███████╗██║  ██║ ╚████╔╝ ███████╗██║ ╚████║',
  '╚═╝  ╚═╝╚══════╝╚═╝  ╚═╝  ╚═══╝  ╚══════╝╚═╝  ╚═══╝',
].join('\n');

export const HELP_TAGLINE = 'The future is distributed. You are the network.';
export const HELP_LINK_TEXT = 'github.com/angeltrue/heavenchat';
export const HELP_LINK_URL = 'https://github.com/angeltrue/heavenchat';

export interface HelpKey {
  keys: string;
  action: string;
}

export const NORMAL_KEYS: HelpKey[] = [
  { keys: 'i / a', action: 'Enter INSERT mode and focus the input line' },
  { keys: ':', action: 'Open the command line (or tap [ : ] on touch screens)' },
  { keys: 'j / k', action: 'Scroll one line down / up' },
  { keys: 'gg / G', action: 'Jump to the top / bottom' },
  { keys: 'Ctrl+d / Ctrl+u', action: 'Scroll half a page down / up' },
  { keys: 'Ctrl+f / Ctrl+b', action: 'Scroll one full page down / up' },
  { keys: 'ZQ', action: 'Panic wipe immediately' },
  { keys: 'Esc', action: 'Leave a geohash channel; close overlay/menu; cancel pending key' },
];

export const INSERT_KEYS: HelpKey[] = [
  { keys: 'Enter', action: 'Send the message (read-only views refuse to send)' },
  { keys: 'Tab', action: 'Accept the highlighted completion' },
  { keys: 'Up / Down', action: 'Select a completion, or browse input history' },
  { keys: 'Esc', action: 'Close completion, cancel reply, return to NORMAL' },
];

export const GLOBAL_KEYS: HelpKey[] = [
  { keys: 'Ctrl+Shift+X', action: 'Panic wipe from anywhere' },
  { keys: 'Single-click logo', action: 'Go Home' },
  { keys: 'Click / tap a message', action: 'Open the message menu' },
  { keys: 'Right-click a message', action: 'Open the message menu' },
  { keys: 'Triple-click the logo', action: 'Panic wipe (asks for confirmation)' },
];

export const MENU_DESCRIPTIONS: HelpKey[] = [
  { keys: 'Quick / custom reactions', action: 'Toggle a NIP-25 reaction (notes, chat and DMs)' },
  { keys: 'Mention', action: 'Insert a mention (channel and DM)' },
  { keys: 'Reply', action: 'Reply with a quoted snippet (channel and DM)' },
  { keys: 'Profile', action: 'Open the author profile' },
  { keys: 'Hug / Slap', action: 'Send a neural-net sync or neural-spike action' },
  { keys: 'Block / Unblock', action: 'Toggle local blocking for the author' },
  { keys: 'JSON', action: 'View the message event JSON' },
  { keys: 'Copy', action: 'Copy the raw message text' },
  { keys: 'Delete', action: 'Delete your own note (NIP-09, best effort)' },
];
