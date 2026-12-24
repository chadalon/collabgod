// SPDX-License-Identifier: GPL-3.0-or-later
//
// The gallery's small DOM helpers. Not product code: the gallery shows the product's
// components and timeline, built from their own code and CSS (see main.ts).

type Child = Node | string | number | null | undefined | false;

/** An element with attributes and children: `h('td', { class: 'num' }, '4.5')`. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attributes: Readonly<Record<string, string | number | boolean | undefined>> = {},
  ...children: readonly Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === undefined || value === false) continue;
    element.setAttribute(name, value === true ? '' : String(value));
  }
  append(element, children);
  return element;
}

/** Appends children, skipping the empty ones. */
export function append(parent: Node, children: readonly Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    parent.appendChild(typeof child === 'object' ? child : document.createTextNode(String(child)));
  }
}

/** A number as the tables show it: `digits` decimals, without trailing zeros. */
export function num(value: number, digits = 2): string {
  return String(Number(value.toFixed(digits)));
}

/**
 * A section of the gallery, with an anchor the navigation links to. The id must not be one
 * of index.html's (`notice`, `audio`, `prompt`, …): app.css styles those by id.
 */
export function section(id: string, title: string, intro: string, ...children: readonly Child[]): HTMLElement {
  return h('section', { id, class: 'g-section' }, h('h2', {}, title), prose('p', intro, 'g-intro'), ...children);
}

/**
 * Prose with each custom property name in it (`--color-bg`) set as code, in mono: in the UI
 * font the two hyphens join into one dash.
 */
export function prose<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text: string,
  className = '',
): HTMLElementTagNameMap[K] {
  const parts = text.split(/(--[a-z0-9]+(?:-[a-z0-9]+)*)/);
  return h(tag, { class: className || undefined }, ...parts.map((p, i) => (i % 2 === 1 ? h('code', {}, p) : p)));
}

/** A table from a header row and rows of cells. */
export function table(head: readonly string[], rows: readonly (readonly Child[])[], className = ''): HTMLTableElement {
  return h(
    'table',
    { class: `g-table ${className}`.trim() },
    h('thead', {}, h('tr', {}, ...head.map((t) => h('th', {}, t)))),
    h('tbody', {}, ...rows.map((cells) => h('tr', {}, ...cells.map((c) => (isCell(c) ? c : h('td', {}, c)))))),
  );
}

function isCell(c: Child): c is HTMLTableCellElement {
  return c instanceof HTMLTableCellElement;
}

/** A cell with a class, for `table`. */
export function td(className: string, ...children: readonly Child[]): HTMLTableCellElement {
  return h('td', { class: className }, ...children);
}

/** Rows split into `n` tables side by side, filled down each in turn, for long lists. */
export function columns(
  head: readonly string[],
  rows: readonly (readonly Child[])[],
  n: number,
  className = '',
): HTMLElement {
  const per = Math.ceil(rows.length / n);
  const tables = Array.from({ length: n }, (_, i) => rows.slice(i * per, (i + 1) * per))
    .filter((part) => part.length > 0)
    .map((part) => table(head, part, className));
  return h('div', { class: 'g-columns' }, ...tables);
}
