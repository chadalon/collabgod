// SPDX-License-Identifier: GPL-3.0-or-later
//
// The transport bar's behaviour that is not the transport's (#33): fitting the bar to the
// window, and the project menu. The bar is one row of Signal's controls; a narrow window
// first hides the labels beside icons, then wraps the bar onto more lines, so it never
// covers the timeline's ruler (#187). The project menu is a disclosure: a button with
// aria-expanded and the commands below it, which Escape and a click elsewhere close.

/** How the bar fits: everything, icons for labelled buttons, or wrapped onto more lines. */
export type ToolbarFit = 'full' | 'compact' | 'wrap';

/** What fitting needs from the bar: its attributes and whether its contents overflow it. */
export interface FitTarget {
  readonly scrollWidth: number;
  readonly clientWidth: number;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

/**
 * Fits the bar to its width, trying each fit in turn until nothing overflows. While it
 * measures, `data-measuring` keeps the project's name from shrinking to nothing, which
 * would hide the overflow. Synchronous: call it on a resize and when the name changes.
 */
export function fitToolbar(bar: FitTarget): ToolbarFit {
  const fits: readonly ToolbarFit[] = ['full', 'compact', 'wrap'];
  bar.setAttribute('data-measuring', '');
  let chosen: ToolbarFit = 'wrap';
  for (const fit of fits) {
    bar.setAttribute('data-fit', fit);
    if (fit === 'wrap' || bar.scrollWidth <= bar.clientWidth) {
      chosen = fit;
      break;
    }
  }
  bar.removeAttribute('data-measuring');
  return chosen;
}

/** The elements a disclosure menu uses, as the page has them. */
export type MenuButton = Pick<HTMLElement, 'setAttribute' | 'addEventListener' | 'contains' | 'focus'>;
export type MenuPanel = Pick<HTMLElement, 'hidden' | 'addEventListener' | 'contains' | 'querySelectorAll'>;
/** Where keys and a press elsewhere are heard while the menu is open: the document. */
export type MenuDocument = Pick<Document, 'activeElement' | 'addEventListener' | 'body' | 'querySelector'>;

/**
 * The project menu: the button shows and hides it and says which with aria-expanded.
 * Escape closes it and gives the focus back to the button, without reaching the page's
 * own Escape (which drops the selection); a press anywhere outside it closes it; choosing
 * an item closes it, and the item's own click runs the command. The arrow keys, Home and
 * End move between the items, and reach nothing else. Space is left alone: it plays and
 * stops wherever the focus is. A shortcut such as Ctrl+N closes it and goes on to the page,
 * and while a question is open (a `dialog[open]`, modal or not) every key is the question's:
 * the menu closes without taking the key or the focus, so the first Escape cancels the
 * question.
 *
 * While it is open its keys are heard on the document, before anything else: in WKWebView
 * a click on a button does not focus it, so after the project name is clicked the focus
 * is still on the page, not on the button or in the menu.
 */
export class DisclosureMenu {
  constructor(
    private readonly button: MenuButton,
    private readonly menu: MenuPanel,
    private readonly doc: MenuDocument,
  ) {
    button.addEventListener('click', () => this.setOpen(!this.open));
    // An item chosen closes the menu once its own click has run. The focus goes back to the
    // button only if it is still in the menu: the command may have opened a question and
    // focused it, and with no modal dialog (Safari before 15.4) nothing would stop the focus
    // going behind it.
    menu.addEventListener('click', (e) => {
      if (e.target !== e.currentTarget) this.close(this.menu.contains(this.doc.activeElement));
    });
    // Closed, the down arrow on the button opens it.
    button.addEventListener('keydown', (e) => {
      if (!this.open && e.key === 'ArrowDown') {
        e.preventDefault();
        this.setOpen(true);
        this.items()[0]?.focus();
      }
    });
    doc.addEventListener('keydown', (e) => this.key(e), true);
    doc.addEventListener(
      'pointerdown',
      (e) => {
        const target = e.target as Node | null;
        if (this.open && !button.contains(target) && !menu.contains(target)) this.close(false);
      },
      true,
    );
  }

  get open(): boolean {
    return !this.menu.hidden;
  }

  setOpen(open: boolean): void {
    this.menu.hidden = !open;
    this.button.setAttribute('aria-expanded', String(open));
  }

  /** Closes the menu; with `refocus`, the focus goes back to its button. */
  close(refocus: boolean): void {
    if (!this.open) return;
    this.setOpen(false);
    if (refocus) this.button.focus();
  }

  /** A key while the menu is open, heard on the document before anything else hears it. */
  private key(e: KeyboardEvent): void {
    if (!this.open) return;
    // A question in front of the menu, or a shortcut that may open one: the key is not the
    // menu's, and the focus stays where it is. Before Safari 15.4 a question is not modal,
    // so giving the focus to the button would put it behind the question.
    if (e.ctrlKey || e.metaKey || this.doc.querySelector('dialog[open]') !== null) {
      this.close(false);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      this.close(true);
      return;
    }
    // The arrow keys are the menu's only where the focus is its own, or nowhere: not in a
    // field the person tabbed to with the menu still open.
    const focus = this.doc.activeElement;
    const ours = focus === null || focus === this.doc.body || this.button.contains(focus) || this.menu.contains(focus);
    if (!ours) return;
    const items = this.items();
    if (items.length === 0) return;
    const at = items.findIndex((item) => item === focus);
    const next = {
      ArrowDown: at < 0 ? 0 : (at + 1) % items.length,
      ArrowUp: at < 0 ? items.length - 1 : (at - 1 + items.length) % items.length,
      Home: 0,
      End: items.length - 1,
    }[e.key];
    if (next === undefined) return;
    // Not on to the page: Home there would move the playhead to the start.
    e.preventDefault();
    e.stopPropagation();
    items[next]?.focus();
  }

  private items(): HTMLButtonElement[] {
    return Array.from(this.menu.querySelectorAll<HTMLButtonElement>('button:not([disabled])'));
  }
}

/** The shortcut hint for a key on this platform: `Ctrl+Shift+S`, or `⇧⌘S` on a Mac. */
export function shortcutText(keys: string, mac: boolean): string {
  if (!mac) return `Ctrl+${keys}`;
  return keys.replace('Shift+', '⇧').replace(/^(⇧?)/, '$1⌘');
}
