/**
 * Logo generator: builds every MailManager logo file from the drawings below. Not part of the service or the build.
 *
 *   npm run logo        (= tsx scripts/build-logo.ts)
 *
 * Writes into docs/logo/ (all committed):
 *   mailmanager-mark.svg / -mark-dark.svg         full mark "One door" (three strands into one arrow), >= 48 px
 *   mailmanager-mark-small.svg / -small-dark.svg  small-size mark for 16-32 px: two thicker strands, pixel-snapped
 *   mailmanager-logo-{light,dark}.svg             horizontal lockup, 96 high
 *   mailmanager-logo-stacked-{light,dark}.svg     mark above the wordmark
 *   mailmanager-social-preview.svg                1280x640 (GitHub: Settings > Social preview)
 *   mailmanager-favicon.svg, -favicon-32.png, -apple-touch-icon.png, -favicon.ico   copies of the UI icons
 *   PNGs: mark-{64,128,256,512}, logo-{light,dark} (96 high) + @2x, social-preview
 * and the web UI's icons into src/ui/public/: favicon.svg, favicon-32.png, apple-touch-icon.png, mark-small.svg,
 * mark-small-dark.svg (served from /ui/assets/, see UI_ASSETS in src/ui/routes.ts).
 *
 * The wordmark is Montserrat Bold + Medium (SIL OFL, vendored in docs/logo/fonts with OFL.txt), converted to
 * outlines here so the SVGs need no font: the TrueType glyf outlines are read straight from the .ttf (cmap
 * format 4, hmtx, loca, glyf incl. composites) and kerned with the font's GPOS pair adjustments. PNGs are rendered with rsvg-convert (librsvg), which must be on the
 * PATH; the script stops with a clear message without it. Every PNG's size is read back and checked. The .ico
 * holds the 16 and 32 px PNGs as PNG entries, written by hand (no image library, no new dependency).
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const OUT = path.join(ROOT, 'docs/logo');
const UI = path.join(ROOT, 'src/ui/public');
const FONTS = path.join(OUT, 'fonts');

const NAME = 'MailManager';
const TAGLINE = 'REST API, CLI and MCP over shared IMAP mailboxes';

/** Palette: the accent for the mark only; the wordmark uses the family's shared neutral greys. */
const C = {
  tile: '#4b3fc4', tint: '#bdb7f7',          // light backgrounds (white on tile 7.5:1, tile on white 7.5:1)
  tileDark: '#6f66e6', tintDark: '#dcd9fc',  // dark backgrounds (tile on #0d1117 4.3:1, white on tile 4.5:1)
  text: '#3a3f44', quiet: '#6b7178', textDark: '#f2f4f7', quietDark: '#9aa3ad',
};

// ---------------------------------------------------------------- minimal TrueType reader

interface Font {
  unitsPerEm: number;
  ascender: number;
  glyphId(ch: string): number;
  advance(gid: number): number;
  kern(left: number, right: number): number;
  /** SVG path data of a glyph, font units, y up (flipped by the caller). */
  outline(gid: number): Array<Array<{ x: number; y: number; on: boolean }>>;
}

function loadFont(file: string): Font {
  const b = fs.readFileSync(file);
  const tables = new Map<string, number>();
  const n = b.readUInt16BE(4);
  for (let i = 0; i < n; i++) tables.set(b.toString('ascii', 12 + 16 * i, 16 + 16 * i), b.readUInt32BE(12 + 16 * i + 8));
  const t = (tag: string): number => {
    const o = tables.get(tag);
    if (o === undefined) throw new Error(`${file}: no ${tag} table`);
    return o;
  };
  const head = t('head');
  const unitsPerEm = b.readUInt16BE(head + 18);
  const longLoca = b.readInt16BE(head + 50) === 1;
  const hhea = t('hhea');
  const ascender = b.readInt16BE(hhea + 4);
  const numHMetrics = b.readUInt16BE(hhea + 34);
  const hmtx = t('hmtx');
  const loca = t('loca');
  const glyf = t('glyf');

  // cmap: format 4 subtable of the Unicode BMP encoding
  const cmap = t('cmap');
  let fmt4 = -1;
  for (let i = 0; i < b.readUInt16BE(cmap + 2); i++) {
    const rec = cmap + 4 + 8 * i;
    const off = cmap + b.readUInt32BE(rec + 4);
    if (b.readUInt16BE(off) === 4 && (b.readUInt16BE(rec) === 3 || b.readUInt16BE(rec) === 0)) { fmt4 = off; break; }
  }
  if (fmt4 < 0) throw new Error(`${file}: no cmap format 4`);
  const segX2 = b.readUInt16BE(fmt4 + 6);
  const ends = fmt4 + 14, starts = ends + segX2 + 2, deltas = starts + segX2, ranges = deltas + segX2;
  const glyphId = (ch: string): number => {
    const c = ch.codePointAt(0)!;
    for (let s = 0; s < segX2; s += 2) {
      if (b.readUInt16BE(ends + s) < c) continue;
      const start = b.readUInt16BE(starts + s);
      if (start > c) return 0;
      const delta = b.readUInt16BE(deltas + s), ro = b.readUInt16BE(ranges + s);
      if (!ro) return (c + delta) & 0xffff;
      const g = b.readUInt16BE(ranges + s + ro + 2 * (c - start));
      return g ? (g + delta) & 0xffff : 0;
    }
    return 0;
  };
  const advance = (gid: number): number => b.readUInt16BE(hmtx + 4 * Math.min(gid, numHMetrics - 1));
  const glyphOffset = (gid: number): [number, number] => longLoca
    ? [b.readUInt32BE(loca + 4 * gid), b.readUInt32BE(loca + 4 * gid + 4)]
    : [b.readUInt16BE(loca + 2 * gid) * 2, b.readUInt16BE(loca + 2 * gid + 2) * 2];

  const outline = (gid: number): Array<Array<{ x: number; y: number; on: boolean }>> => {
    const [from, to] = glyphOffset(gid);
    if (to <= from) return [];
    const g = glyf + from;
    const nContours = b.readInt16BE(g);
    if (nContours < 0) {
      // Composite: components with x/y offsets (args as words or bytes; scales are not used by these glyphs)
      const out: Array<Array<{ x: number; y: number; on: boolean }>> = [];
      let p = g + 10;
      for (;;) {
        const flags = b.readUInt16BE(p), comp = b.readUInt16BE(p + 2);
        p += 4;
        let dx: number, dy: number;
        if (flags & 1) { dx = b.readInt16BE(p); dy = b.readInt16BE(p + 2); p += 4; } else { dx = b.readInt8(p); dy = b.readInt8(p + 1); p += 2; }
        if (!(flags & 2)) throw new Error(`glyph ${gid}: point-matched component`);
        let a = 1, d = 1;
        if (flags & 8) { a = d = b.readInt16BE(p) / 16384; p += 2; }
        else if (flags & 0x40) { a = b.readInt16BE(p) / 16384; d = b.readInt16BE(p + 2) / 16384; p += 4; }
        else if (flags & 0x80) { a = b.readInt16BE(p) / 16384; d = b.readInt16BE(p + 6) / 16384; p += 8; }
        for (const c of outline(comp)) out.push(c.map(pt => ({ x: pt.x * a + dx, y: pt.y * d + dy, on: pt.on })));
        if (!(flags & 0x20)) break;
      }
      return out;
    }
    const endPts: number[] = [];
    for (let i = 0; i < nContours; i++) endPts.push(b.readUInt16BE(g + 10 + 2 * i));
    const nPts = endPts.length ? endPts[endPts.length - 1] + 1 : 0;
    let p = g + 10 + 2 * nContours;
    p += 2 + b.readUInt16BE(p); // instructions
    const flags: number[] = [];
    while (flags.length < nPts) {
      const f = b[p++];
      flags.push(f);
      if (f & 8) { let r = b[p++]; while (r--) flags.push(f); }
    }
    const xs: number[] = [], ys: number[] = [];
    let v = 0;
    for (const f of flags) {
      if (f & 2) { const d = b[p++]; v += f & 16 ? d : -d; } else if (!(f & 16)) { v += b.readInt16BE(p); p += 2; }
      xs.push(v);
    }
    v = 0;
    for (const f of flags) {
      if (f & 4) { const d = b[p++]; v += f & 32 ? d : -d; } else if (!(f & 32)) { v += b.readInt16BE(p); p += 2; }
      ys.push(v);
    }
    const contours: Array<Array<{ x: number; y: number; on: boolean }>> = [];
    let s = 0;
    for (const e of endPts) {
      const c = [];
      for (let i = s; i <= e; i++) c.push({ x: xs[i], y: ys[i], on: (flags[i] & 1) === 1 });
      contours.push(c);
      s = e + 1;
    }
    return contours;
  };

  // GPOS pair adjustment (lookup type 2, also wrapped in type 9 extensions), x advance of the first glyph only
  const kernCache = new Map<string, number>();
  const pairSubtables: number[] = [];
  if (tables.has('GPOS')) {
    const gpos = t('GPOS');
    const lookupList = gpos + b.readUInt16BE(gpos + 8);
    for (let i = 0; i < b.readUInt16BE(lookupList); i++) {
      const lk = lookupList + b.readUInt16BE(lookupList + 2 + 2 * i);
      const type = b.readUInt16BE(lk);
      for (let j = 0; j < b.readUInt16BE(lk + 4); j++) {
        let st = lk + b.readUInt16BE(lk + 6 + 2 * j);
        let stType = type;
        if (type === 9) { stType = b.readUInt16BE(st + 2); st += b.readUInt32BE(st + 4); }
        if (stType === 2) pairSubtables.push(st);
      }
    }
  }
  const coverageIndex = (cov: number, gid: number): number => {
    const f = b.readUInt16BE(cov), cnt = b.readUInt16BE(cov + 2);
    if (f === 1) { for (let i = 0; i < cnt; i++) if (b.readUInt16BE(cov + 4 + 2 * i) === gid) return i; return -1; }
    for (let i = 0; i < cnt; i++) {
      const r = cov + 4 + 6 * i, s = b.readUInt16BE(r), e = b.readUInt16BE(r + 2);
      if (gid >= s && gid <= e) return b.readUInt16BE(r + 4) + gid - s;
    }
    return -1;
  };
  const classOf = (cd: number, gid: number): number => {
    const f = b.readUInt16BE(cd);
    if (f === 1) { const s = b.readUInt16BE(cd + 2), cnt = b.readUInt16BE(cd + 4); return gid >= s && gid < s + cnt ? b.readUInt16BE(cd + 6 + 2 * (gid - s)) : 0; }
    for (let i = 0; i < b.readUInt16BE(cd + 2); i++) {
      const r = cd + 4 + 6 * i;
      if (gid >= b.readUInt16BE(r) && gid <= b.readUInt16BE(r + 2)) return b.readUInt16BE(r + 4);
    }
    return 0;
  };
  const valueSize = (vf: number): number => { let n = 0; for (let k = 0; k < 8; k++) if (vf & (1 << k)) n++; return 2 * n; };
  /** XAdvance from a value record (format bit 0x4), skipping placement fields before it. */
  const xAdvance = (p: number, vf: number): number => {
    if (!(vf & 4)) return 0;
    return b.readInt16BE(p + 2 * ((vf & 1) + ((vf >> 1) & 1)));
  };
  const kern = (l: number, r: number): number => {
    const key = `${l},${r}`;
    if (kernCache.has(key)) return kernCache.get(key)!;
    let k = 0;
    for (const st of pairSubtables) {
      const fmt = b.readUInt16BE(st), ci = coverageIndex(st + b.readUInt16BE(st + 2), l);
      if (ci < 0) continue;
      const vf1 = b.readUInt16BE(st + 4), vf2 = b.readUInt16BE(st + 6);
      const recSize = valueSize(vf1) + valueSize(vf2);
      if (fmt === 1) {
        const set = st + b.readUInt16BE(st + 10 + 2 * ci);
        let found = false;
        for (let i = 0; i < b.readUInt16BE(set); i++) {
          const rec = set + 2 + i * (2 + recSize);
          if (b.readUInt16BE(rec) === r) { k = xAdvance(rec + 2, vf1); found = true; break; }
        }
        if (found) break;
      } else if (fmt === 2) {
        const c1 = classOf(st + b.readUInt16BE(st + 8), l), c2 = classOf(st + b.readUInt16BE(st + 10), r);
        const n2 = b.readUInt16BE(st + 14);
        k = xAdvance(st + 16 + (c1 * n2 + c2) * recSize, vf1);
        break;
      }
    }
    kernCache.set(key, k);
    return k;
  };

  return { unitsPerEm, ascender, glyphId, advance, kern, outline };
}

/** Quadratic TrueType contours to SVG path data, scaled and flipped (y down), placed at (ox, oy baseline). */
function contoursToPath(contours: ReturnType<Font['outline']>, scale: number, ox: number, oy: number): string {
  const f = (v: number): string => (Math.round(v * 100) / 100).toString();
  const X = (x: number): string => f(ox + x * scale), Y = (y: number): string => f(oy - y * scale);
  let d = '';
  for (const c of contours) {
    if (!c.length) continue;
    // Start on an on-curve point (or the midpoint of two off-curve points)
    let startIdx = c.findIndex(p => p.on);
    let start: { x: number; y: number };
    if (startIdx < 0) { start = { x: (c[0].x + c[1].x) / 2, y: (c[0].y + c[1].y) / 2 }; startIdx = 0; } else start = c[startIdx];
    d += `M${X(start.x)} ${Y(start.y)}`;
    let ctrl: { x: number; y: number } | null = null;
    for (let k = 1; k <= c.length; k++) {
      const p = c[(startIdx + k) % c.length];
      const isStart = k === c.length;
      if (p.on) {
        d += ctrl ? `Q${X(ctrl.x)} ${Y(ctrl.y)} ${X(p.x)} ${Y(p.y)}` : `L${X(p.x)} ${Y(p.y)}`;
        ctrl = null;
      } else if (ctrl) {
        const mid = { x: (ctrl.x + p.x) / 2, y: (ctrl.y + p.y) / 2 };
        d += `Q${X(ctrl.x)} ${Y(ctrl.y)} ${X(mid.x)} ${Y(mid.y)}`;
        ctrl = p;
      } else ctrl = p;
      if (isStart && !p.on && ctrl) d += `Q${X(ctrl.x)} ${Y(ctrl.y)} ${X(start.x)} ${Y(start.y)}`;
    }
    d += 'Z';
  }
  return d;
}

/** Lays out one run of text: path data and its advance width in px. */
function textPath(font: Font, text: string, sizePx: number, x: number, baseline: number): { d: string; width: number } {
  const scale = sizePx / font.unitsPerEm;
  let pen = 0, d = '', prev = -1;
  for (const ch of text) {
    const gid = font.glyphId(ch);
    if (prev >= 0) pen += font.kern(prev, gid);
    d += contoursToPath(font.outline(gid), scale, x + pen * scale, baseline);
    pen += font.advance(gid);
    prev = gid;
  }
  return { d, width: pen * scale };
}

// ---------------------------------------------------------------- the mark (32-unit grid, tile x=2 y=2 28x28 rx=5)

type Theme = 'light' | 'dark';
const ROUND = 'fill="none" stroke-linecap="round" stroke-linejoin="round"';

/**
 * Full mark (>= 48 px): two tinted strands curve into the white middle strand, which leaves as an arrow: several
 * shared mailboxes behind one door. Strokes 3.4.
 */
function fullGlyph(theme: Theme): string {
  const tint = theme === 'light' ? C.tint : C.tintDark;
  return `<path d="M7.5 9.5C12 9.5 11.5 16 16 16M7.5 22.5C12 22.5 11.5 16 16 16" stroke="${tint}" stroke-width="3.4" ${ROUND}/>
  <path d="M7.5 16H24M20.5 12.5 24 16l-3.5 3.5" stroke="#ffffff" stroke-width="3.4" ${ROUND}/>`;
}

/**
 * Small mark (16-32 px). At 16 px the full mark's three strands and the tint fuse into one blob, so: two strands
 * instead of three, all white (the tint vanishes at that size), stroke 4 instead of 3.4, the strands meet at
 * x=14 so a plain shaft shows before the head, a larger head (4 units), and every horizontal run on even units
 * (y = 10, 16, 22; 2 px wide at 16 px), so the strand ends and the shaft land on whole pixels.
 */
function smallGlyph(): string {
  return `<path d="M8 10C11.5 10 10.5 16 14 16M8 22C11.5 22 10.5 16 14 16H24M20 12 24 16 20 20" stroke="#ffffff" stroke-width="4" ${ROUND}/>`;
}

function tile(theme: Theme): string {
  return `<rect x="2" y="2" width="28" height="28" rx="5" fill="${theme === 'light' ? C.tile : C.tileDark}"/>`;
}

function markSvg(kind: 'full' | 'small', theme: Theme, title: string, size = 512): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="${size}" height="${size}" role="img" aria-label="${title}">
  <title>${title}</title>
  ${tile(theme)}
  ${kind === 'full' ? fullGlyph(theme) : smallGlyph()}
</svg>
`;
}

/** The full mark placed at (x, y), `size` px square, for lockups and the social preview. */
function markAt(x: number, y: number, size: number, theme: Theme): string {
  return `<g transform="translate(${r2(x)} ${r2(y)}) scale(${r2(size / 32)})">
    ${tile(theme)}
    ${fullGlyph(theme)}
  </g>`;
}

function r2(v: number): number {
  return Math.round(v * 100) / 100;
}

// ---------------------------------------------------------------- wordmark and lockups

const bold = loadFont(path.join(FONTS, 'Montserrat-Bold.ttf'));
const medium = loadFont(path.join(FONTS, 'Montserrat-Medium.ttf'));

/** "Mail" Bold in the main tone, "Manager" Medium in the quieter one, one word. Drawn from x = 0, baseline 0. */
function wordmark(size: number): { mail: string; manager: string; width: number } {
  const mail = textPath(bold, 'Mail', size, 0, 0);
  const manager = textPath(medium, 'Manager', size, mail.width, 0);
  return { mail: mail.d, manager: manager.d, width: mail.width + manager.width };
}

function placed(d: string, fill: string, dx: number, dy: number): string {
  return `<path fill="${fill}" transform="translate(${r2(dx)} ${r2(dy)})" d="${d}"/>`;
}

function tones(theme: Theme): [string, string] {
  return theme === 'light' ? [C.text, C.quiet] : [C.textDark, C.quietDark];
}

/** Horizontal lockup, 96 high: mark 64 at 16 padding, 18 gap, 36 px text, caps centred. */
function lockup(theme: Theme): string {
  const H = 96, markSize = 64, pad = 16, gap = 18, size = 36;
  const baseline = H / 2 + (0.7 * size) / 2; // Montserrat cap height 0.7 em
  const wm = wordmark(size);
  const x = pad + markSize + gap;
  const W = Math.ceil(x + wm.width + pad);
  const [a, b] = tones(theme);
  const title = theme === 'light' ? NAME : `${NAME} (for dark backgrounds)`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${NAME}">
  <title>${title}</title>
  ${markAt(pad, (H - markSize) / 2, markSize, theme)}
  ${placed(wm.mail, a, x, baseline)}
  ${placed(wm.manager, b, x, baseline)}
</svg>
`;
}

/** Stacked lockup: mark 128 centred above the wordmark at 48 px. */
function stacked(theme: Theme): string {
  const pad = 32, markSize = 128, gap = 28, size = 48;
  const wm = wordmark(size);
  const W = Math.ceil(Math.max(markSize, wm.width) + 2 * pad);
  const baseline = pad + markSize + gap + 0.7 * size;
  const H = Math.ceil(baseline + pad);
  const [a, b] = tones(theme);
  const tx = (W - wm.width) / 2;
  const title = theme === 'light' ? NAME : `${NAME} (for dark backgrounds)`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${NAME}">
  <title>${title}</title>
  ${markAt((W - markSize) / 2, pad, markSize, theme)}
  ${placed(wm.mail, a, tx, baseline)}
  ${placed(wm.manager, b, tx, baseline)}
</svg>
`;
}

function socialPreview(): string {
  const W = 1280, H = 640, markSize = 176, size = 80, tagSize = 32;
  const wm = wordmark(size);
  const tag = textPath(medium, TAGLINE, tagSize, 0, 0);
  const markY = 128;
  const nameBase = markY + markSize + 64 + 0.7 * size;
  const tagBase = nameBase + 72;
  const cx = (w: number): number => (W - w) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${NAME}: ${TAGLINE}">
  <title>${NAME}: ${TAGLINE}</title>
  <rect width="${W}" height="${H}" fill="#1f2328"/>
  <rect y="${H - 8}" width="${W}" height="8" fill="${C.tileDark}"/>
  ${markAt((W - markSize) / 2, markY, markSize, 'dark')}
  ${placed(wm.mail, C.textDark, cx(wm.width), nameBase)}
  ${placed(wm.manager, C.quietDark, cx(wm.width), nameBase)}
  ${placed(tag.d, '#c9d1d9', cx(tag.width), tagBase)}
</svg>
`;
}

// ---------------------------------------------------------------- output

function writeTo(dir: string, name: string, data: string | Buffer): void {
  fs.writeFileSync(path.join(dir, name), data);
  console.log(`wrote ${path.relative(ROOT, path.join(dir, name))} (${Buffer.byteLength(data)} bytes)`);
}

try {
  execFileSync('rsvg-convert', ['--version'], { stdio: 'ignore' });
} catch {
  console.error('build-logo: rsvg-convert (librsvg) is not on the PATH. Install it (macOS: brew install librsvg; Debian/Ubuntu: apt install librsvg2-bin) and run again. Nothing was written.');
  process.exit(1);
}

const P = 'mailmanager-';
const svgs: Record<string, string> = {
  [`${P}mark.svg`]: markSvg('full', 'light', `${NAME} mark`),
  [`${P}mark-dark.svg`]: markSvg('full', 'dark', `${NAME} mark (for dark backgrounds)`),
  [`${P}mark-small.svg`]: markSvg('small', 'light', `${NAME} mark, small sizes`, 32),
  [`${P}mark-small-dark.svg`]: markSvg('small', 'dark', `${NAME} mark, small sizes (for dark backgrounds)`, 32),
  [`${P}logo-light.svg`]: lockup('light'),
  [`${P}logo-dark.svg`]: lockup('dark'),
  [`${P}logo-stacked-light.svg`]: stacked('light'),
  [`${P}logo-stacked-dark.svg`]: stacked('dark'),
  [`${P}social-preview.svg`]: socialPreview(),
  [`${P}favicon.svg`]: markSvg('small', 'light', NAME, 32),
};
fs.mkdirSync(OUT, { recursive: true });
for (const [name, data] of Object.entries(svgs)) writeTo(OUT, name, data);

/** Renders an SVG of docs/logo to a PNG and checks the size of what was written. */
function png(svg: string, dir: string, name: string, w: number, h: number, extra: string[] = []): Buffer {
  const out = path.join(dir, name);
  execFileSync('rsvg-convert', ['-w', String(w), '-h', String(h), ...extra, '-o', out, path.join(OUT, svg)]);
  const b = fs.readFileSync(out);
  const [gw, gh] = [b.readUInt32BE(16), b.readUInt32BE(20)];
  if (b.toString('ascii', 1, 4) !== 'PNG' || gw !== w || gh !== h) throw new Error(`${name}: expected ${w}x${h}, got ${gw}x${gh}`);
  console.log(`wrote ${path.relative(ROOT, out)} (${w}x${h})`);
  return b;
}
const heightOf = (svg: string): [number, number] => {
  const m = /viewBox="0 0 (\d+) (\d+)"/.exec(svgs[svg]);
  if (!m) throw new Error(`${svg}: no viewBox`);
  return [Number(m[1]), Number(m[2])];
};

for (const s of [64, 128, 256, 512]) png(`${P}mark.svg`, OUT, `${P}mark-${s}.png`, s, s);
for (const v of ['light', 'dark']) {
  const [w, h] = heightOf(`${P}logo-${v}.svg`);
  png(`${P}logo-${v}.svg`, OUT, `${P}logo-${v}.png`, w, h);
  png(`${P}logo-${v}.svg`, OUT, `${P}logo-${v}@2x.png`, 2 * w, 2 * h);
}
png(`${P}social-preview.svg`, OUT, `${P}social-preview.png`, 1280, 640);

// Icons. iOS shows transparency as black and rounds the corners itself: the touch icon is the FULL mark (180 px),
// opaque white behind it. The 16 / 32 px icons are the small mark.
const fav16 = png(`${P}favicon.svg`, OUT, `${P}favicon-16.tmp.png`, 16, 16);
const fav32 = png(`${P}favicon.svg`, OUT, `${P}favicon-32.png`, 32, 32);
fs.rmSync(path.join(OUT, `${P}favicon-16.tmp.png`));
const touch = png(`${P}mark.svg`, OUT, `${P}apple-touch-icon.png`, 180, 180, ['-b', '#ffffff']);

/** .ico with PNG entries (Windows Vista and later, every browser). */
function ico(images: Array<{ size: number; data: Buffer }>): Buffer {
  const dir = Buffer.alloc(6 + 16 * images.length);
  dir.writeUInt16LE(1, 2); dir.writeUInt16LE(images.length, 4);
  let offset = dir.length;
  images.forEach(({ size, data }, i) => {
    const e = 6 + 16 * i;
    dir[e] = size; dir[e + 1] = size;
    dir.writeUInt16LE(1, e + 4); dir.writeUInt16LE(32, e + 6);
    dir.writeUInt32LE(data.length, e + 8); dir.writeUInt32LE(offset, e + 12);
    offset += data.length;
  });
  return Buffer.concat([dir, ...images.map(i => i.data)]);
}
writeTo(OUT, `${P}favicon.ico`, ico([{ size: 16, data: fav16 }, { size: 32, data: fav32 }]));

// The web UI's copies (served from /ui/assets/)
writeTo(UI, 'favicon.svg', svgs[`${P}favicon.svg`]);
writeTo(UI, 'mark-small.svg', svgs[`${P}mark-small.svg`]);
writeTo(UI, 'mark-small-dark.svg', svgs[`${P}mark-small-dark.svg`]);
writeTo(UI, 'favicon-32.png', fav32);
writeTo(UI, 'apple-touch-icon.png', touch);
