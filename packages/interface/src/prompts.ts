// SPDX-License-Identifier: GPL-3.0-or-later
//
// The questions the open project asks the person (#161): unsaved changes, a file that
// would not open, a save that failed. Signal's confirm dialog (#33) in a <dialog>: a scrim,
// then a box with the title, the text and the answers, the one Enter presses last and
// focused, and the one that loses work on its own at the left. app.css styles it without
// the web view's own dialog styles, which WebKit before Safari 15.4 does not have. One
// question at a time; a second waits for the first.

import type { ProjectPrompts, UnsavedAnswer } from './project';

interface Choice<T> {
  readonly label: string;
  readonly value: T;
  /**
   * How the button looks: `primary` is the one Enter presses, which has the focus; `danger`
   * loses work and stands apart at the left; `ghost` backs out. A plain button otherwise.
   */
  readonly kind?: 'primary' | 'danger' | 'ghost';
}

const buttonClass = { primary: 'btn btn--primary', danger: 'btn btn--danger', ghost: 'btn btn--ghost' } as const;

export class PagePrompts implements ProjectPrompts {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly root: HTMLDialogElement) {}

  unsavedChanges(projectName: string, doing: 'new' | 'open' | 'close'): Promise<UnsavedAnswer> {
    const before = { new: 'starting a new project', open: 'opening another project', close: 'closing' }[doing];
    return this.ask<UnsavedAnswer>(
      `Save the changes to "${projectName}" before ${before}?`,
      'If you do not save, your changes since the last save are lost.',
      [
        { label: 'Do not save', value: 'discard', kind: 'danger' },
        { label: 'Cancel', value: 'cancel', kind: 'ghost' },
        { label: 'Save', value: 'save', kind: 'primary' },
      ],
      'cancel',
    );
  }

  cannotOpen(message: string, offerBackup: boolean): Promise<boolean> {
    if (!offerBackup)
      return this.ask(
        'The project could not be opened',
        message,
        [{ label: 'OK', value: false, kind: 'primary' }],
        false,
      );
    return this.ask(
      'The project could not be opened',
      `${message} Open the backup instead? The damaged file stays as it is until you save.`,
      [
        { label: 'Cancel', value: false, kind: 'ghost' },
        { label: 'Open the backup', value: true, kind: 'primary' },
      ],
      false,
    );
  }

  tell(message: string): Promise<void> {
    return this.ask('Something went wrong', message, [{ label: 'OK', value: undefined, kind: 'primary' }], undefined);
  }

  /**
   * Whether a question is on screen now. By the attribute: a web view without <dialog> has
   * no `open` property, only the attribute this sets.
   */
  get open(): boolean {
    return this.root.hasAttribute('open');
  }

  private ask<T>(title: string, text: string, choices: readonly Choice<T>[], onEscape: T): Promise<T> {
    const next = this.queue.then(() => this.show(title, text, choices, onEscape));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private show<T>(title: string, text: string, choices: readonly Choice<T>[], onEscape: T): Promise<T> {
    const doc = this.root.ownerDocument;
    // The dialog's aria-labelledby and aria-describedby name these.
    const heading = doc.createElement('h2');
    heading.id = 'prompt-title';
    heading.textContent = title;
    const body = doc.createElement('p');
    body.id = 'prompt-text';
    body.textContent = text;
    const buttons = doc.createElement('div');
    buttons.className = 'buttons';
    const box = doc.createElement('div');
    box.className = 'box';
    box.append(heading, body, buttons);
    this.root.replaceChildren(box);

    return new Promise<T>((resolve) => {
      const done = (value: T): void => {
        this.root.removeEventListener('cancel', cancel);
        this.root.removeEventListener('keydown', escape);
        if (typeof this.root.close === 'function') {
          if (this.root.open) this.root.close();
        } else this.root.removeAttribute('open');
        resolve(value);
      };
      const cancel = (e: Event): void => {
        e.preventDefault();
        done(onEscape);
      };
      // A web view without <dialog> sends no cancel on Escape.
      const escape = (e: KeyboardEvent): void => {
        if (e.key !== 'Escape' || typeof this.root.showModal === 'function') return;
        e.preventDefault();
        done(onEscape);
      };
      this.root.addEventListener('cancel', cancel);
      this.root.addEventListener('keydown', escape);
      let primary: HTMLButtonElement | undefined;
      for (const choice of choices) {
        const button = doc.createElement('button');
        button.type = 'button';
        button.className = choice.kind === undefined ? 'btn' : buttonClass[choice.kind];
        button.textContent = choice.label;
        button.addEventListener('click', () => done(choice.value));
        if (choice.kind === 'primary') primary = button;
        buttons.append(button);
        // What loses work stands apart from the rest.
        if (choice.kind === 'danger') {
          const grow = doc.createElement('span');
          grow.className = 'grow';
          buttons.append(grow);
        }
      }
      if (typeof this.root.showModal === 'function') this.root.showModal();
      else this.root.setAttribute('open', '');
      primary?.focus();
    });
  }
}
