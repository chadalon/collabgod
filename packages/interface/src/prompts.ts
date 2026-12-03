// SPDX-License-Identifier: GPL-3.0-or-later
//
// The questions the open project asks the person (#161): unsaved changes, a file that
// would not open, a save that failed. Plain HTML in a <dialog> until the design system
// (#33) restyles it. One question at a time; a second waits for the first.

import type { ProjectPrompts, UnsavedAnswer } from './project';

interface Choice<T> {
  readonly label: string;
  readonly value: T;
  /** The button Enter presses. */
  readonly primary?: boolean;
}

export class PagePrompts implements ProjectPrompts {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly root: HTMLDialogElement) {}

  unsavedChanges(projectName: string, doing: 'new' | 'open' | 'close'): Promise<UnsavedAnswer> {
    const before = { new: 'starting a new project', open: 'opening another project', close: 'closing' }[doing];
    return this.ask<UnsavedAnswer>(
      `Save the changes to "${projectName}" before ${before}?`,
      'If you do not save, your changes since the last save are lost.',
      [
        { label: 'Cancel', value: 'cancel' },
        { label: 'Do not save', value: 'discard' },
        { label: 'Save', value: 'save', primary: true },
      ],
      'cancel',
    );
  }

  cannotOpen(message: string, offerBackup: boolean): Promise<boolean> {
    if (!offerBackup)
      return this.ask('The project could not be opened', message, [{ label: 'OK', value: false }], false);
    return this.ask(
      'The project could not be opened',
      `${message} Open the backup instead? The damaged file stays as it is until you save.`,
      [
        { label: 'Cancel', value: false },
        { label: 'Open the backup', value: true, primary: true },
      ],
      false,
    );
  }

  tell(message: string): Promise<void> {
    return this.ask('Something went wrong', message, [{ label: 'OK', value: undefined, primary: true }], undefined);
  }

  /** Whether a question is on screen now. */
  get open(): boolean {
    return this.root.open;
  }

  private ask<T>(title: string, text: string, choices: readonly Choice<T>[], onEscape: T): Promise<T> {
    const next = this.queue.then(() => this.show(title, text, choices, onEscape));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private show<T>(title: string, text: string, choices: readonly Choice<T>[], onEscape: T): Promise<T> {
    const doc = this.root.ownerDocument;
    const heading = doc.createElement('h2');
    heading.textContent = title;
    const body = doc.createElement('p');
    body.textContent = text;
    const buttons = doc.createElement('div');
    buttons.className = 'buttons';
    this.root.replaceChildren(heading, body, buttons);

    return new Promise<T>((resolve) => {
      const done = (value: T): void => {
        this.root.removeEventListener('cancel', cancel);
        if (this.root.open) this.root.close();
        resolve(value);
      };
      const cancel = (e: Event): void => {
        e.preventDefault();
        done(onEscape);
      };
      this.root.addEventListener('cancel', cancel);
      let primary: HTMLButtonElement | undefined;
      for (const choice of choices) {
        const button = doc.createElement('button');
        button.type = 'button';
        button.textContent = choice.label;
        button.addEventListener('click', () => done(choice.value));
        if (choice.primary === true) {
          button.className = 'primary';
          primary = button;
        }
        buttons.append(button);
      }
      if (typeof this.root.showModal === 'function') this.root.showModal();
      else this.root.setAttribute('open', '');
      primary?.focus();
    });
  }
}
