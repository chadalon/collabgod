// SPDX-License-Identifier: GPL-3.0-or-later
//
// The only way a command reaches the engine. Every edit rebuilds Tracktion's whole
// playback graph on the message thread, where the bridge also runs (engine-projection
// finding 6), so commands go at most once per display frame, all in one batch.
//
// Commands queued during a frame go together on the next animation frame. If the page
// draws no frames (a hidden or minimised window can stop requestAnimationFrame), they
// go after `fallbackMs` instead, so an edit never waits for the window to come back.

import type { ArgsOf, Command, CommandName } from './contract';
import { commands as definitions } from './contract';
import { decode } from './schema';

export interface FrameScheduler {
  requestFrame(fn: () => void): unknown;
  cancelFrame(handle: unknown): void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** The browser's own: requestAnimationFrame and timers. */
export const browserScheduler: FrameScheduler = {
  requestFrame: (fn) => requestAnimationFrame(fn),
  cancelFrame: (handle) => cancelAnimationFrame(handle as number),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface CommandQueueOptions {
  scheduler?: FrameScheduler;
  /** When no animation frame comes, send anyway after this long. */
  fallbackMs?: number;
  /** Told about a batch the app refused or did not answer. */
  onError?: (error: unknown, batch: readonly Command[]) => void;
}

export class CommandQueue {
  private queued: Command[] = [];
  private readonly producers: (() => void)[] = [];
  private frameHandle: unknown = undefined;
  private timerHandle: unknown = undefined;
  private readonly scheduler: FrameScheduler;
  private readonly fallbackMs: number;
  private readonly onError: (error: unknown, batch: readonly Command[]) => void;

  /** Batches sent, and the commands in them. */
  batches = 0;
  sent = 0;

  constructor(
    private readonly send: (batch: readonly Command[]) => Promise<void>,
    options: CommandQueueOptions = {},
  ) {
    this.scheduler = options.scheduler ?? browserScheduler;
    this.fallbackMs = options.fallbackMs ?? 100;
    this.onError = options.onError ?? (() => undefined);
  }

  /** Queues a command for the next batch. Its arguments are checked against the contract now. */
  push<C extends CommandName>(type: C, args: ArgsOf<C>): void {
    const checked = decode(definitions[type].args, args, `${type}.args`);
    // One object of the union for this C; TypeScript cannot see that through the generic.
    this.queued.push({ type, args: checked } as Command);
    this.request();
  }

  /** Queues a command already in its batch form, `{ type, args }`. Checked like `push`. */
  pushCommand(command: Command): void {
    const checked = decode(definitions[command.type].args, command.args, `${command.type}.args`);
    this.queued.push({ type: command.type, args: checked } as Command);
    this.request();
  }

  /**
   * Adds a producer: called at the start of every flush, before the batch is taken, to
   * queue commands it held back until then. The engine projection is one: many model
   * changes in a frame become one diff, worked out as the frame's batch goes.
   */
  addProducer(produce: () => void): void {
    this.producers.push(produce);
  }

  /** Asks for a flush on the next animation frame, or after the fallback, as `push` does. */
  request(): void {
    if (this.frameHandle === undefined) {
      this.frameHandle = this.scheduler.requestFrame(() => this.flush());
      this.timerHandle = this.scheduler.setTimeout(() => this.flush(), this.fallbackMs);
    }
  }

  /** Commands waiting for the next batch. */
  get length(): number {
    return this.queued.length;
  }

  /**
   * Sends what is queued now, as this display frame's batch, instead of waiting for the
   * queue's own animation frame callback. A page that pulls engine frames calls it as
   * it starts drawing, before the pull, so the frame it pulls already includes them.
   */
  flush(): void {
    if (this.frameHandle !== undefined) this.scheduler.cancelFrame(this.frameHandle);
    if (this.timerHandle !== undefined) this.scheduler.clearTimeout(this.timerHandle);
    this.frameHandle = undefined;
    this.timerHandle = undefined;
    for (const produce of this.producers) produce();
    // A producer pushing requests another frame; this flush takes what it pushed.
    if (this.frameHandle !== undefined) this.scheduler.cancelFrame(this.frameHandle);
    if (this.timerHandle !== undefined) this.scheduler.clearTimeout(this.timerHandle);
    this.frameHandle = undefined;
    this.timerHandle = undefined;
    if (this.queued.length === 0) return;

    const batch = this.queued;
    this.queued = [];
    this.batches += 1;
    this.sent += batch.length;
    this.send(batch).catch((error: unknown) => this.onError(error, batch));
  }
}
