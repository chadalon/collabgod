// SPDX-License-Identifier: GPL-3.0-or-later
//
// The transport bar's fitting and its project menu (src/toolbar.ts), against fake elements:
// the tests run in Node, with no DOM.

import { describe, expect, it, vi } from 'vitest';
import {
  DisclosureMenu,
  type FitTarget,
  fitToolbar,
  type MenuDocument,
  type MenuPanel,
  shortcutText,
} from '../src/toolbar';

/** A bar whose contents are as wide as `widths` says for each fit. */
function bar(width: number, widths: Record<string, number>) {
  const attributes = new Map<string, string>();
  const seen: string[] = [];
  const size = { width };
  const target: FitTarget = {
    get clientWidth() {
      return size.width;
    },
    get scrollWidth() {
      // Measured with the project's name kept, never shrunk to nothing.
      expect(attributes.has('data-measuring')).toBe(true);
      return widths[attributes.get('data-fit') ?? ''] ?? 0;
    },
    setAttribute: (name, value) => {
      attributes.set(name, value);
      if (name === 'data-fit') seen.push(value);
    },
    removeAttribute: (name) => attributes.delete(name),
  };
  return { target, attributes, seen, size };
}

describe('fitToolbar', () => {
  it('shows everything when it fits', () => {
    const { target, attributes } = bar(1400, { full: 1200, compact: 900 });
    expect(fitToolbar(target)).toBe('full');
    expect(attributes.get('data-fit')).toBe('full');
    expect(attributes.has('data-measuring')).toBe(false);
  });

  it('gives labels up for icons first, then wraps the bar rather than cover the ruler', () => {
    const narrow = bar(1000, { full: 1200, compact: 900 });
    expect(fitToolbar(narrow.target)).toBe('compact');
    expect(narrow.seen).toEqual(['full', 'compact']);

    const narrower = bar(600, { full: 1200, compact: 900 });
    expect(fitToolbar(narrower.target)).toBe('wrap');
    expect(narrower.attributes.get('data-fit')).toBe('wrap');
    expect(narrower.attributes.has('data-measuring')).toBe(false);
  });

  it('tries the full bar again when the window grows', () => {
    const { target, size } = bar(1000, { full: 1200, compact: 900 });
    expect(fitToolbar(target)).toBe('compact');
    size.width = 1300;
    expect(fitToolbar(target)).toBe('full');
  });
});

type Listener = (e: unknown) => void;

class Target {
  readonly listeners = new Map<string, Listener[]>();
  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  fire(type: string, event: object): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function key(name: string, modifiers: { ctrlKey?: boolean; metaKey?: boolean } = {}) {
  return { key: name, ctrlKey: false, metaKey: false, ...modifiers, preventDefault: vi.fn(), stopPropagation: vi.fn() };
}

function menuSetup() {
  const body = { body: true };
  const doc = new (class extends Target {
    activeElement: unknown = body;
    readonly body = body;
    /** The page's question, when one is open: what `dialog[open]` finds. */
    question: unknown = null;
    querySelector(selector: string): unknown {
      expect(selector).toBe('dialog[open]');
      return this.question;
    }
  })();
  const items = [0, 1, 2].map((i) => ({
    i,
    focus: () => {
      doc.activeElement = items[i];
    },
  }));
  const attributes = new Map<string, string>([['aria-expanded', 'false']]);
  const button = Object.assign(new Target(), {
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    contains: (other: unknown) => other === button,
    focus: () => {
      doc.activeElement = button;
    },
  });
  const panel = Object.assign(new Target(), {
    hidden: true,
    contains: (other: unknown) => other === panel || items.some((item) => item === other),
    querySelectorAll: () => items,
  });
  const menu = new DisclosureMenu(button, panel as unknown as MenuPanel, doc as unknown as MenuDocument);
  return { menu, button, panel, items, doc, attributes, body };
}

describe('the project menu', () => {
  it('opens and closes on its button, and says which with aria-expanded', () => {
    const { button, panel, attributes } = menuSetup();
    button.fire('click', {});
    expect(panel.hidden).toBe(false);
    expect(attributes.get('aria-expanded')).toBe('true');
    button.fire('click', {});
    expect(panel.hidden).toBe(true);
    expect(attributes.get('aria-expanded')).toBe('false');
  });

  it("closes on Escape, gives the focus back to its button, and keeps Escape from the page's own keys", () => {
    const { button, panel, items, doc } = menuSetup();
    button.fire('click', {});
    items[1]?.focus();
    const escape = key('Escape');
    doc.fire('keydown', escape);
    expect(panel.hidden).toBe(true);
    expect(doc.activeElement).toBe(button);
    expect(escape.stopPropagation).toHaveBeenCalled();

    // Closed, Escape is the page's: the selection is dropped as before.
    const later = key('Escape');
    doc.fire('keydown', later);
    button.fire('keydown', later);
    expect(later.stopPropagation).not.toHaveBeenCalled();
    expect(later.preventDefault).not.toHaveBeenCalled();
  });

  it('hears its keys with the focus still on the page, as after a click in WKWebView', () => {
    const { button, panel, items, doc, body } = menuSetup();
    // A click that does not focus the button.
    button.fire('click', {});
    expect(doc.activeElement).toBe(body);
    const down = key('ArrowDown');
    doc.fire('keydown', down);
    expect(doc.activeElement).toBe(items[0]);
    expect(down.stopPropagation).toHaveBeenCalled();
    doc.activeElement = body;
    const escape = key('Escape');
    doc.fire('keydown', escape);
    expect(panel.hidden).toBe(true);
    expect(escape.stopPropagation).toHaveBeenCalled();
    expect(doc.activeElement).toBe(button);
  });

  it('leaves the arrow keys alone in a field the focus moved to with the menu open', () => {
    const { button, panel, doc } = menuSetup();
    button.fire('click', {});
    const field = {};
    doc.activeElement = field;
    const up = key('ArrowUp');
    doc.fire('keydown', up);
    expect(up.preventDefault).not.toHaveBeenCalled();
    expect(doc.activeElement).toBe(field);
    expect(panel.hidden).toBe(false);
  });

  it('lets the first Escape cancel a question opened in front of it', () => {
    const { button, panel, doc } = menuSetup();
    button.fire('click', {});
    // Ctrl+N with unsaved changes: the shortcut closes the menu and goes on to the page,
    // which asks the question.
    const shortcut = key('n', { ctrlKey: true });
    doc.fire('keydown', shortcut);
    expect(panel.hidden).toBe(true);
    expect(shortcut.stopPropagation).not.toHaveBeenCalled();
    expect(shortcut.preventDefault).not.toHaveBeenCalled();
    expect(doc.activeElement).not.toBe(button);

    // With the menu open again behind a question (one the window's close asked), Escape is
    // the question's: the menu closes without taking it or the focus.
    button.fire('click', {});
    const save = {};
    doc.question = {};
    doc.activeElement = save;
    const escape = key('Escape');
    doc.fire('keydown', escape);
    expect(panel.hidden).toBe(true);
    expect(escape.stopPropagation).not.toHaveBeenCalled();
    expect(escape.preventDefault).not.toHaveBeenCalled();
    expect(doc.activeElement).toBe(save);
  });

  it('leaves the arrow keys to a question in front of it', () => {
    const { button, panel, doc } = menuSetup();
    button.fire('click', {});
    doc.question = {};
    const down = key('ArrowDown');
    doc.fire('keydown', down);
    expect(down.stopPropagation).not.toHaveBeenCalled();
    expect(down.preventDefault).not.toHaveBeenCalled();
    expect(panel.hidden).toBe(true);
  });

  it('closes on a Cmd shortcut too, as on a Mac', () => {
    const { button, panel, doc } = menuSetup();
    button.fire('click', {});
    const shortcut = key('s', { metaKey: true });
    doc.fire('keydown', shortcut);
    expect(panel.hidden).toBe(true);
    expect(shortcut.stopPropagation).not.toHaveBeenCalled();
  });

  it('closes on a press outside it, and not on one inside', () => {
    const { button, panel, items, doc, body } = menuSetup();
    button.fire('click', {});
    doc.fire('pointerdown', { target: items[0] });
    expect(panel.hidden).toBe(false);
    doc.fire('pointerdown', { target: button });
    expect(panel.hidden).toBe(false);
    doc.fire('pointerdown', { target: {} });
    expect(panel.hidden).toBe(true);
    // Not by a press elsewhere: the focus stays where the person pressed.
    expect(doc.activeElement).toBe(body);
  });

  it('closes once an item is chosen, and gives the focus back to its button', () => {
    const { button, panel, items, doc } = menuSetup();
    button.fire('click', {});
    items[2]?.focus();
    panel.fire('click', { target: items[2], currentTarget: panel });
    expect(panel.hidden).toBe(true);
    expect(doc.activeElement).toBe(button);
  });

  it('leaves the focus where the chosen command put it, such as on a question it asked', () => {
    const { button, panel, items, doc } = menuSetup();
    button.fire('click', {});
    items[0]?.focus();
    // New with unsaved changes: the question opens and focuses its Save button before the
    // menu's own click listener runs.
    const save = {};
    doc.activeElement = save;
    panel.fire('click', { target: items[0], currentTarget: panel });
    expect(panel.hidden).toBe(true);
    expect(doc.activeElement).toBe(save);
  });

  it('moves between items with the arrow keys, Home and End, and opens on the down arrow', () => {
    const { button, panel, items, doc } = menuSetup();
    const down = key('ArrowDown');
    button.fire('keydown', down);
    expect(panel.hidden).toBe(false);
    expect(doc.activeElement).toBe(items[0]);
    expect(down.preventDefault).toHaveBeenCalled();
    doc.fire('keydown', key('ArrowDown'));
    expect(doc.activeElement).toBe(items[1]);
    doc.fire('keydown', key('ArrowUp'));
    doc.fire('keydown', key('ArrowUp'));
    expect(doc.activeElement).toBe(items[2]);
    // Home moves to the first item and goes no further: on the page it moves the playhead.
    const home = key('Home');
    doc.fire('keydown', home);
    expect(doc.activeElement).toBe(items[0]);
    expect(home.stopPropagation).toHaveBeenCalled();
    doc.fire('keydown', key('End'));
    expect(doc.activeElement).toBe(items[2]);
    // Space is left to play and stop.
    const space = key(' ');
    doc.fire('keydown', space);
    expect(space.stopPropagation).not.toHaveBeenCalled();
    expect(space.preventDefault).not.toHaveBeenCalled();
  });
});

describe('shortcutText', () => {
  it('writes a shortcut as each platform does', () => {
    expect(shortcutText('N', false)).toBe('Ctrl+N');
    expect(shortcutText('Shift+S', false)).toBe('Ctrl+Shift+S');
    expect(shortcutText('N', true)).toBe('⌘N');
    expect(shortcutText('Shift+S', true)).toBe('⇧⌘S');
  });
});
