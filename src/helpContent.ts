import { createEl } from './ui/dom';

export interface HelpCommandRow {
  name: string;
  args?: string;
  description: string;
  aliases?: string[];
}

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
  { keys: 'i / a', action: 'Insert' },
  { keys: ':', action: 'Command line (touch: [ : ])' },
  { keys: 'h / j / k / l', action: 'Left / down / up / right' },
  { keys: 'gg / G', action: 'Top / bottom' },
  { keys: 'Ctrl+d / Ctrl+u', action: 'Half page' },
  { keys: 'Ctrl+f / Ctrl+b', action: 'Full page' },
  { keys: 'ZQ', action: 'Panic wipe' },
  { keys: 'Esc', action: 'Leave / close / cancel' },
];

export const INSERT_KEYS: HelpKey[] = [
  { keys: 'Enter', action: 'Send' },
  { keys: 'Tab', action: 'Complete' },
  { keys: 'Up / Down', action: 'Complete / history' },
  { keys: 'Esc', action: 'Close / back to NORMAL' },
];

export const GLOBAL_KEYS: HelpKey[] = [
  { keys: 'Ctrl+Shift+X', action: 'Panic wipe' },
  { keys: 'Single-click logo', action: 'Home' },
  { keys: 'Click / tap a message', action: 'Menu' },
  { keys: 'Right-click a message', action: 'Menu' },
  { keys: 'Triple-click the logo', action: 'Panic wipe (confirm)' },
];

export const MENU_DESCRIPTIONS: HelpKey[] = [
  { keys: 'Quick / custom reactions', action: 'React' },
  { keys: 'Mention', action: 'Mention' },
  { keys: 'Reply', action: 'Reply' },
  { keys: 'Profile', action: 'Profile' },
  { keys: 'Hug / Slap', action: 'Action emote' },
  { keys: 'Block / Unblock', action: 'Toggle block' },
  { keys: 'JSON', action: 'Event JSON' },
  { keys: 'Copy', action: 'Copy text' },
  { keys: 'Delete', action: 'Delete note' },
];

/** Build the lazy Help overlay body; the shell/header are supplied by the app. */
export function buildHelpBody(body: HTMLElement, header: HTMLElement, commands: readonly HelpCommandRow[]): void {
  const hero = createEl('section', { class: 'help-hero' });
  hero.append(
    buildHelpLogoSvg(),
    createEl('p', { class: 'help-tagline', text: HELP_TAGLINE }),
  );
  const links = createEl('p', { class: 'help-links' });
  links.append(
    createEl('a', {
      class: 'help-link',
      text: HELP_LINK_TEXT,
      title: 'GitHub repository',
      attrs: { href: HELP_LINK_URL, target: '_blank', rel: 'noopener noreferrer' },
    }),
  );
  hero.append(links);
  body.append(hero);

  const grid = createEl('div', { class: 'help-grid' });
  const keySection = (title: string, items: HelpKey[]): HTMLElement => {
    const sec = createEl('section', { class: 'help-section' });
    sec.append(createEl('h3', { text: title }));
    const dl = createEl('dl', { class: 'key-list' });
    for (const k of items) dl.append(createEl('dt', {}, createEl('kbd', { text: k.keys })), createEl('dd', { text: k.action }));
    sec.append(dl);
    return sec;
  };
  grid.append(keySection('NORMAL', NORMAL_KEYS), keySection('INSERT', INSERT_KEYS), keySection('GLOBAL', GLOBAL_KEYS));

  const menuSec = createEl('section', { class: 'help-section' });
  menuSec.append(createEl('h3', { text: 'Message menu' }));
  const mdl = createEl('dl', { class: 'key-list' });
  for (const m of MENU_DESCRIPTIONS) mdl.append(createEl('dt', {}, createEl('kbd', { text: m.keys })), createEl('dd', { text: m.action }));
  menuSec.append(mdl);
  grid.append(menuSec);

  const cmdSec = createEl('section', { class: 'help-section help-wide' });
  const cmdFold = createEl('details', { class: 'help-fold' }) as HTMLDetailsElement;
  cmdFold.append(createEl('summary', { class: 'help-fold-summary', text: `commands (${commands.length})` }));
  cmdFold.append(createEl('p', { class: 'help-lead', text: 'Press : or tap [ : ] · / is literal' }));
  const cmdList = createEl('div', { class: 'cmd-list' });
  for (const c of commands) {
    const row = createEl('div', { class: 'cmd-row' });
    const name = createEl('code', { class: 'cmd-name', text: `:${c.name}${c.args ? ` ${c.args}` : ''}` });
    const desc = createEl('span', { class: 'cmd-desc', text: c.description + (c.aliases?.length ? ` (${c.aliases.map((a) => `:${a}`).join(', ')})` : '') });
    row.append(name, desc);
    cmdList.append(row);
  }
  cmdFold.append(cmdList);
  cmdSec.append(cmdFold);
  grid.append(cmdSec);

  body.append(grid);
  header.querySelector<HTMLElement>('.overlay-close')?.focus({ preventScroll: true });
}
