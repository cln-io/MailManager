/**
 * Reply helpers every tool uses:
 *   bytesOf      the JSON size of a reply (what the byte budget counts)
 *   clipUtf8     cut a string to at most N UTF-8 bytes on a character boundary
 *   compact      a bounded copy of an unknown value
 *   fitBudget    shrinks a reply to the byte budget and says how to get the rest (`budget.how_to_get_more`);
 *                tools that know their sections trim themselves first; the registry calls it as a last resort
 *   addresses    Address[] → plain "Name <addr>" strings (mail text: goes under `untrusted`)
 */
import type { Address } from '../types.js';

export const bytesOf = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), 'utf8');

/** At most `maxBytes` UTF-8 bytes of `s`, never splitting a character. */
export function clipUtf8(s: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= maxBytes) return s;
  let end = maxBytes;
  // Step back over continuation bytes (10xxxxxx) so the cut lands on a character start
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

/** JSON-escaped size of a string inside a reply (quotes excluded). */
export const jsonBytes = (s: string): number => Buffer.byteLength(JSON.stringify(s), 'utf8') - 2;

/**
 * A bounded copy: strings cut at `maxString`, arrays at `maxItems` (with a marker), nesting below `depth` replaced
 * by a short note.
 */
export function compact(value: unknown, depth = 4, maxItems = 20, maxString = 300): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return value.length > maxString ? `${value.slice(0, maxString - 1)}…` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    if (depth <= 0) return `[${value.length} item(s)]`;
    const items = value.slice(0, maxItems).map(v => compact(v, depth - 1, maxItems, maxString));
    if (value.length > maxItems) items.push(`… ${value.length - maxItems} more`);
    return items;
  }
  if (typeof value === 'object') {
    if (depth <= 0) return '{…}';
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = compact(v, depth - 1, maxItems, maxString);
    return out;
  }
  return undefined;
}

export interface BudgetBlock {
  limit_bytes: number;
  reduced: true;
  cut_sections: string[];
  how_to_get_more: string[];
}

/**
 * Keeps `out` under `budget` bytes: halves the largest top-level arrays (each keeps at least one item), then
 * shortens strings everywhere, then empties the arrays. `more(key)` names the follow-up call for a cut section.
 */
export function fitBudget(out: Record<string, unknown>, budget: number, more: (key: string) => string): Record<string, unknown> {
  if (bytesOf(out) <= budget) return out;
  const target = Math.max(256, budget - 512);
  const cut: string[] = [];
  const arrays = (): string[] => Object.keys(out).filter(k => Array.isArray(out[k]));
  let size = bytesOf(out);
  while (size > target) {
    const candidates = arrays().filter(k => (out[k] as unknown[]).length > 1).sort((a, b) => bytesOf(out[b]) - bytesOf(out[a]));
    if (!candidates.length) break;
    const k = candidates[0];
    const arr = out[k] as unknown[];
    out[k] = arr.slice(0, Math.max(1, Math.floor(arr.length / 2)));
    if (!cut.includes(k)) cut.push(k);
    size = bytesOf(out);
  }
  for (const maxString of [2000, 300, 100]) {
    if (size <= target) break;
    for (const k of Object.keys(out)) out[k] = compact(out[k], 6, 50, maxString);
    size = bytesOf(out);
  }
  if (size > target) {
    for (const k of arrays()) {
      out[k] = [];
      if (!cut.includes(k)) cut.push(k);
    }
  }
  const block: BudgetBlock = {
    limit_bytes: budget,
    reduced: true,
    cut_sections: cut,
    how_to_get_more: cut.length ? cut.map(more) : ['ask for less: a narrower filter, a smaller limit, or one part at a time'],
  };
  out.budget = block;
  return out;
}

/** One address as text ("Name <addr>" or "addr"). Mail text: callers put it under `untrusted`. */
export function addressText(a: Address): string {
  return a.name ? `${a.name} <${a.address}>` : a.address;
}

export function addresses(list: readonly Address[] | undefined, max = 50): string[] {
  const all = (list ?? []).map(addressText);
  return all.length > max ? [...all.slice(0, max), `… ${all.length - max} more`] : all;
}

/** The literal follow-up call, e.g. `search_messages {"account":"soc","before_uid":41}`. */
export function nextCall(tool: string, args: Record<string, unknown>): string {
  const clean = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
  return `${tool} ${JSON.stringify(clean)}`;
}
