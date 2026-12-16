// DOM helpers. Every string becomes a text node (textContent): mail content is attacker-controlled and is never
// parsed as HTML. There is no way in this file to set markup; tests/ui/static.test.ts scans for the HTML sinks.

/**
 * h('button', { class: 'x', type: 'button', onclick: fn }, 'Label', child) → element.
 * Attributes: `class`, `text`, `on<event>` (a function), boolean properties (disabled, checked, hidden, selected,
 * readOnly), `value`, everything else via setAttribute (only ever our own constant values or hash / API paths).
 */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = String(v);
    else if (k === 'text') el.textContent = String(v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = String(v);
    else if (['disabled', 'checked', 'hidden', 'selected', 'readOnly', 'multiple'].includes(k)) el[k] = !!v;
    else el.setAttribute(k, String(v));
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === undefined || c === null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

/** Replaces an element's children (text or nodes). */
export function set(el, ...children) {
  el.replaceChildren();
  append(el, children);
  return el;
}

export function button(label, onclick, attrs = {}) {
  return h('button', { type: 'button', ...attrs, onclick }, label);
}

/** A table: columns [{ label, cell: row => node | string }]; `empty` = text when there are no rows. */
export function table(columns, rows, empty = 'Nothing to show.') {
  if (!rows.length) return h('p', { class: 'muted' }, empty);
  return h('table', { class: 'grid' },
    h('thead', {}, h('tr', {}, columns.map(c => h('th', {}, c.label)))),
    h('tbody', {}, rows.map(r => h('tr', {}, columns.map(c => h('td', {}, c.cell(r)))))));
}

export function badge(text, kind = '') {
  return h('span', { class: `badge ${kind}`.trim() }, text);
}

export function yesNo(v) {
  return badge(v ? 'yes' : 'no', v ? 'on' : 'off');
}

/** A labelled form control (no <form>: the CSP forbids form submission and nothing here submits one). */
export function field(label, control, hint) {
  return h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), control, hint ? h('span', { class: 'muted small' }, hint) : null);
}

export function loading() {
  return h('p', { class: 'muted' }, 'Loading…');
}
