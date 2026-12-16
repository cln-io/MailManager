/**
 * Plain-text output for the CLI: aligned tables (no dependency), key/value facts, terminal-safe text.
 *
 * Mail subjects, folder names and server messages are untrusted text: every cell goes through clean(), which turns
 * control characters (ESC, CR, BEL, the C1 range) into `?` so content cannot move the cursor, retitle the window or
 * fake a line. Colour is added only AFTER cleaning, only on a terminal, and never with NO_COLOR.
 */

// eslint-disable-next-line no-control-regex -- neutralising control characters is the point
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/g;

/** One printable line: control characters (newlines included) become `?`; null / undefined print as `-`. */
export function clean(v: unknown): string {
  if (v === null || v === undefined || v === '') return '-';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return s.replace(/\t/g, ' ').replace(CONTROL, '?');
}

/** Multi-line text (a message body): keeps newlines and tabs, neutralises every other control character. */
export function cleanBlock(v: unknown): string {
  // eslint-disable-next-line no-control-regex -- see above
  return String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '?');
}

/** Cut to `max` characters, `…` marking the cut. */
export function cut(s: string, max: number): string {
  if (max <= 0) return '';
  return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s;
}

const SGR = { red: 31, yellow: 33, blue: 34, gray: 90, bold: 1, green: 32 } as const;
export type Paint = keyof typeof SGR;

export function paint(color: boolean, c: Paint, s: string): string {
  return color ? `\u001b[${SGR[c]}m${s}\u001b[0m` : s;
}

export interface TableOpts {
  /** Total line width; the `flex` column is cut to fit. */
  width: number;
  /** Index of the column that absorbs the cut (default: the last). */
  flex?: number;
  /** Bold header (terminal only). */
  color?: boolean;
  /** Columns never cut (ids the reader copies). */
  keep?: number[];
}

/** An aligned table: two spaces between columns; other columns capped at 48 characters. */
export function table(header: string[], rows: unknown[][], opts: TableOpts): string[] {
  const cells = rows.map(r => header.map((_, i) => clean(r[i])));
  const flex = opts.flex ?? header.length - 1;
  const keep = new Set(opts.keep ?? []);
  const widths = header.map((h, i) => Math.min(i === flex || keep.has(i) ? 10_000 : 48, Math.max(h.length, ...cells.map(r => r[i].length))));
  const fixed = widths.reduce((a, w, i) => (i === flex ? a : a + w), 0) + 2 * (header.length - 1);
  widths[flex] = Math.max(Math.min(widths[flex], opts.width - fixed), Math.min(header[flex].length, 8));
  const fmt = (r: string[]): string => r.map((c, i) => {
    const v = cut(c, widths[i]);
    return i === r.length - 1 ? v : v.padEnd(widths[i]);
  }).join('  ').trimEnd();
  const out = [opts.color ? paint(true, 'bold', fmt(header)) : fmt(header), ...cells.map(fmt)];
  if (!rows.length) out.push('(none)');
  return out;
}

/** `label   value` lines with the labels padded to one column. */
export function facts(pairs: Array<[string, unknown]>, width: number): string[] {
  const w = Math.min(28, Math.max(0, ...pairs.map(([k]) => k.length)));
  return pairs.map(([k, v]) => cut(`${k.padEnd(w)}  ${clean(v)}`, width));
}

const isScalar = (v: unknown): boolean => v === null || ['string', 'number', 'boolean'].includes(typeof v);

/**
 * Any JSON value as text (for replies whose shape the CLI does not special-case): scalars as facts, arrays of
 * objects as tables of their scalar fields, nested objects as an indented section.
 */
export function generic(v: unknown, width: number, indent = ''): string[] {
  if (isScalar(v)) return [`${indent}${clean(v)}`];
  if (Array.isArray(v)) {
    if (!v.length) return [`${indent}(none)`];
    if (v.every(isScalar)) return [`${indent}${cut(v.map(clean).join(', '), width - indent.length)}`];
    const objs = v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x));
    const keys = [...new Set(objs.flatMap(o => Object.keys(o).filter(k => isScalar(o[k]))))].slice(0, 8);
    return table(keys, objs.map(o => keys.map(k => o[k])), { width: width - indent.length }).map(l => `${indent}${l}`);
  }
  const obj = v as Record<string, unknown>;
  const out: string[] = [];
  const scalars = Object.entries(obj).filter(([, x]) => isScalar(x) || (Array.isArray(x) && x.every(isScalar)));
  out.push(...facts(scalars.map(([k, x]) => [k, Array.isArray(x) ? (x.length ? x.map(clean).join(', ') : '-') : x]), width - indent.length).map(l => `${indent}${l}`));
  for (const [k, x] of Object.entries(obj)) {
    if (isScalar(x) || (Array.isArray(x) && x.every(isScalar))) continue;
    out.push(`${indent}${clean(k)}:`);
    out.push(...generic(x, width, `${indent}  `));
  }
  return out;
}
