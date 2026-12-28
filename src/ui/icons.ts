const SVG_NS = 'http://www.w3.org/2000/svg';

type IconDef = { paths: string[]; circles?: [number, number, number][]; fill?: boolean };

const ICONS: Record<string, IconDef> = {
  home: { paths: ['M3 10.5 12 3l9 7.5', 'M5.5 9.5V21h13V9.5', 'M9.5 21v-6h5v6'] },
  mail: { paths: ['M3 5.5h18v13H3z', 'm3 7 9 6 9-6'] },
  hash: { paths: ['M9 3 7.5 21', 'M16.5 3 15 21', 'M4 8.5h17', 'M3 15.5h17'] },
  settings: { paths: ['M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z', 'M12 2.5v2.2', 'M12 19.3v2.2', 'M4.2 5.2l1.6 1.6', 'M18.2 17.2l1.6 1.6', 'M2.5 12h2.2', 'M19.3 12h2.2', 'M4.2 18.8l1.6-1.6', 'M18.2 6.8l1.6-1.6'] },
  help: { paths: ['M9.2 9a2.9 2.9 0 1 1 4.6 2.3c-1 .7-1.8 1.3-1.8 2.7', 'M12 17.5v.1'], circles: [[12, 12, 9.5]] },
  lock: { paths: ['M6 11h12v9H6z', 'M8.5 11V8a3.5 3.5 0 0 1 7 0v3', 'M12 14.5v2.5'] },
  panic: { paths: ['M12 3 2.8 19.5h18.4L12 3Z', 'M12 9.5v4.5', 'M12 16.8v.2'] },
  send: { paths: ['M3.5 11.5 21 3l-7 18-3-7.5-7.5-2Z', 'M11 13.5 21 3'] },
  back: { paths: ['M15 5 8 12l7 7'] },
  close: { paths: ['M6 6l12 12', 'M18 6 6 18'] },
  more: { paths: [], circles: [[5, 12, 1.3], [12, 12, 1.3], [19, 12, 1.3]] },
  at: { paths: ['M16 12a4 4 0 1 1-4-4', 'M16 8v5a2 2 0 0 0 4 0v-1a8 8 0 1 0-3.2 6.4'] },
  reply: { paths: ['M9 8 4 13l5 5', 'M4 13h9a7 7 0 0 1 7 7v1'] },
  user: { paths: ['M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z', 'M4 21c.8-4 3.8-6 8-6s7.2 2 8 6'] },
  hug: { paths: ['M12 20.5S3.5 15.5 3.5 9.3A4.8 4.8 0 0 1 12 6.4a4.8 4.8 0 0 1 8.5 2.9c0 6.2-8.5 11.2-8.5 11.2Z'] },
  slap: { paths: ['M4.5 13c2.5-4 9-6 13-3.5 2 1.2 2.4 4.5-1 5.3-3.4.8-8-.2-10.5 1.7', 'M17 5.5 19.5 3', 'M19 10h2.5', 'M6.5 7.5 5 5.5'] },
  block: { paths: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z', 'm5.6 5.6 12.8 12.8'] },
  copy: { paths: ['M9 9h11v11H9z', 'M5 15H4V4h11v1'] },
  trash: { paths: ['M4 7h16', 'M9 7V4.5h6V7', 'M6.5 7l1 13h9l1-13', 'M10 11v5', 'M14 11v5'] },
  smile: { paths: ['M8.5 14.5c1 1.3 2.2 2 3.5 2s2.5-.7 3.5-2'], circles: [[12, 12, 9.5], [9, 10, 0.9], [15, 10, 0.9]] },
  check: { paths: ['m4.5 12.5 5 5 10-11'] },
  retry: { paths: ['M20 11a8 8 0 1 0-2.5 6.8', 'M20 4.5V11h-6.5'] },
  play: { paths: ['M8 5.5v13l10-6.5-10-6.5Z'], fill: true },
  external: { paths: ['M13 5h6v6', 'M19 5l-8.5 8.5', 'M10.5 6.5H5v12.5h12.5V14'] },
  plus: { paths: ['M12 5v14', 'M5 12h14'] },
  chevron: { paths: ['m8 10 4 4 4-4'] },
  terminal: { paths: ['m5 7 5 5-5 5', 'M12 17h7'] },
  key: { paths: ['M14.5 9.5a4 4 0 1 0-3.7 4l1.7 1.7 2-2 2 2 2-2-3.7-3.7', 'M14.5 9.5 20 4', 'M17.5 3.5 20.5 6.5'] },
  shield: { paths: ['M12 3 4.5 6v5.5c0 4.5 3.2 7.8 7.5 9.5 4.3-1.7 7.5-5 7.5-9.5V6L12 3Z', 'm8.8 12 2.2 2.2 4.2-4.5'] },
  image: { paths: ['M4 5h16v14H4z', 'm4 16 4.5-4.5 3.5 3.5 2.8-2.8L20 17'], circles: [[8.5, 9, 1.3]] },
  volume: { paths: ['M4 9.5h3.5L12 6v12l-4.5-3.5H4z', 'M15.5 9a4.2 4.2 0 0 1 0 6', 'M18 6.5a7.8 7.8 0 0 1 0 11'] },
  file: { paths: ['M6 3h8l4 4v14H6z', 'M14 3v4h4'] },
  bolt: { paths: ['M13 2.5 5 13.5h6l-1 8 8-11h-6l1-8Z'] },
  users: { paths: ['M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z', 'M2.5 20c.7-3.6 3.2-5.5 6.5-5.5s5.8 1.9 6.5 5.5', 'M16 4.5a3.2 3.2 0 0 1 0 6.2', 'M17.5 14.8c2.2.5 3.7 2.2 4 5.2'] },
  eye: { paths: ['M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z'], circles: [[12, 12, 3]] },
  info: { paths: ['M12 11v6', 'M12 7.5v.2'], circles: [[12, 12, 9.5]] },
};

export function icon(name: keyof typeof ICONS | string, size = 18): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('icon');
  const def = ICONS[name] ?? ICONS.info!;
  if (def.circles) {
    for (const [cx, cy, r] of def.circles) {
      const c = document.createElementNS(SVG_NS, 'circle');
      c.setAttribute('cx', String(cx));
      c.setAttribute('cy', String(cy));
      c.setAttribute('r', String(r));
      if (def.fill) {
        c.setAttribute('fill', 'currentColor');
        c.setAttribute('stroke', 'none');
      }
      svg.append(c);
    }
  }
  for (const d of def.paths) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    if (def.fill) {
      p.setAttribute('fill', 'currentColor');
      p.setAttribute('stroke', 'none');
    }
    svg.append(p);
  }
  return svg;
}

export type IconName = keyof typeof ICONS;
