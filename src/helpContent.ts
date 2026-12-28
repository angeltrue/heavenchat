export const HELP_LOGO = [
  '██╗  ██╗███████╗ █████╗ ██╗   ██╗███████╗███╗   ██╗',
  '██║  ██║██╔════╝██╔══██╗██║   ██║██╔════╝████╗  ██║',
  '███████║█████╗  ███████║██║   ██║█████╗  ██╔██╗ ██║',
  '██╔══██║██╔══╝  ██╔══██║╚██╗ ██╔╝██╔══╝  ██║╚██╗██║',
  '██║  ██║███████╗██║  ██║ ╚████╔╝ ███████╗██║ ╚████║',
  '╚═╝  ╚═╝╚══════╝╚═╝  ╚═╝  ╚═══╝  ╚══════╝╚═╝  ╚═══╝',
].join('\n');

/** Vector outlines for the ASCII-art logo glyphs (cell width 1229, baseline 1705, row height 2320). */
export const HELP_LOGO_GLYPHS: Record<string, string> = {
  '█': 'M1229 -615H0V1705H1229Z',
  '╗': 'M867 880V-615H722V735H-10V880ZM507 -615H362V375H-10V520H507Z',
  '║': 'M362 1705H507V-615H362ZM722 1705H867V-615H722Z',
  '╔': 'M362 880H1239V735H507V-615H362ZM722 520H1239V375H867V-615H722Z',
  '═': 'M-10 735V880H1239V735ZM-10 375V520H1239V375Z',
  '╝': 'M867 375H-10V520H722V1705H867ZM362 1705H507V735H-10V880H362Z',
  '╚': 'M362 1705H507V520H1239V375H362ZM722 1705H867V880H1239V735H722Z',
};
export const HELP_LOGO_CELL_W = 1229;
export const HELP_LOGO_CELL_H = 2320;
export const HELP_LOGO_BASELINE = 1705;

/** Build the Help wordmark as DPR-independent vector outlines (no font metrics, no overflow). */
export function buildHelpLogoSvg(): SVGSVGElement {
  const NS = 'http://www.w3.org/2000/svg';
  const lines = HELP_LOGO.split('\n');
  const cols = Math.max(...lines.map((l) => l.length));
  const cw = HELP_LOGO_CELL_W;
  const lh = HELP_LOGO_CELL_H;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'help-logo');
  svg.setAttribute('viewBox', `0 0 ${cols * cw} ${lines.length * lh}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'heaven');
  svg.setAttribute('preserveAspectRatio', 'xMinYMin meet');
  const defs = document.createElementNS(NS, 'defs');
  const glyphs = new Set(lines.join('').split('').filter((ch) => ch !== ' '));
  for (const ch of glyphs) {
    const d = HELP_LOGO_GLYPHS[ch];
    if (!d) continue;
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('id', `help-logo-glyph-${ch.codePointAt(0)!.toString(16)}`);
    p.setAttribute('d', d);
    defs.append(p);
  }
  svg.append(defs);
  const group = document.createElementNS(NS, 'g');
  group.setAttribute('fill', 'currentColor');
  lines.forEach((line, row) => {
    for (let col = 0; col < line.length; col++) {
      const ch = line[col]!;
      if (ch === ' ' || !HELP_LOGO_GLYPHS[ch]) continue;
      const use = document.createElementNS(NS, 'use');
      use.setAttribute('href', `#help-logo-glyph-${ch.codePointAt(0)!.toString(16)}`);
      use.setAttribute('transform', `translate(${col * cw} ${row * lh + HELP_LOGO_BASELINE}) scale(1 -1)`);
      group.append(use);
    }
  });
  svg.append(group);
  return svg;
}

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
