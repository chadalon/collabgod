// SPDX-License-Identifier: GPL-3.0-or-later
//
// This person's transport (#30): play, stop, the playhead, the loop range and the
// metronome. All of it is personal (ADR-0005, ADR-0013): none of it is an operation, none
// of it enters the session, and nothing here changes the session.
//
// - `Transport` keeps what the person asked for, in ticks, and sends it to the engine as
//   commands in the frame's batch, so a play or a seek is carried out within a display
//   frame (ADR-0002, #8). The engine works in seconds; when the tempo changes the loop and
//   the playhead keep their place in the music, and their new places in seconds go in the
//   same batch as the projector's moves of every clip.
// - `PlayheadClock` says where the playhead is for a drawn frame. It moves on from the
//   latest engine frame's position and timestamp by the clock, never by counting frames,
//   since the engine's frames and the drawn frames are not in step (webview-ui finding 6).
//
// Pure apart from the link it is given: no browser or bridge calls of its own.

import type { Command, Infer, TransportState as TransportStateSchema } from '@collabgod/bridge';
import {
  DEFAULT_TEMPO,
  DEFAULT_TIME_SIGNATURE,
  secondsToTicks,
  TICKS_PER_QUARTER,
  type TimelineValues,
  ticksToSeconds,
} from '@collabgod/session';
import { barTicks } from './timeline/grid';

/** The transport as the engine reports it in each frame. */
export type TransportState = Infer<typeof TransportStateSchema>;

/** What a frame says before the engine has said anything: stopped at the start. */
export const idleTransport: TransportState = Object.freeze({
  playing: false,
  waiting: false,
  position: 0,
  looping: false,
  loopStart: 0,
  loopEnd: 8,
  metronome: false,
  resumes: 0,
});

/** A range on the timeline, in ticks. */
export interface TickRange {
  readonly start: number;
  readonly end: number;
}

/** What the transport needs from the page: the command queue. */
export interface TransportLink {
  /** Queues a command for this frame's batch. */
  push(command: Command): void;
  /** Asks for a batch to go on the next frame; `produce` is called as it goes. */
  request(): void;
  /**
   * A new probe id, for a probe command: the first frame made after the app carried it out
   * says so in its `lastProbe`. Without it, a tempo change is taken as heard at once.
   */
  probe?(): number;
}

/** How many bars a loop turned on with no range of its own covers, from the bar the playhead is in. */
export const DEFAULT_LOOP_BARS = 4;

export class Transport {
  private wantPlaying = false;
  private looping = false;
  private loop: TickRange | undefined;
  private metronomeOn = false;
  /** The tempo and time signature positions are sent at, and the one the session has now. */
  private sentTempo = DEFAULT_TEMPO;
  private timeline: TimelineValues = { tempo: DEFAULT_TEMPO, timeSignature: DEFAULT_TIME_SIGNATURE };
  /** Where the playhead is, in ticks, as far as the page knows: set by a seek, read from frames. */
  private playheadTick = 0;
  /**
   * The tempo frames' positions are in. A tempo change reaches the engine with the next
   * batch, so the frames before it are still at the old tempo: read at the new one, the
   * playhead would jump and come back (#187). The batch ends with a probe, and the first
   * frame that carries it is at the new tempo.
   */
  private frameTempo = DEFAULT_TEMPO;
  /**
   * Tempo changes sent and not yet seen in a frame, oldest first: a second change can go
   * before a frame carries the first, and frames in between are at the first one's tempo.
   * `probe` is undefined until the batch that carries it is made.
   */
  private pendingTempos: { readonly tempo: number; probe: number | undefined }[] = [];
  /**
   * A seek not yet seen in a frame: until a frame made after it comes, frames still have
   * the old place, which would put the playhead back there for a frame or two (#187).
   */
  private pendingSeek: { readonly tick: number; probe: number | undefined } | undefined;

  constructor(private readonly link: TransportLink) {}

  get playing(): boolean {
    return this.wantPlaying;
  }

  get isLooping(): boolean {
    return this.looping;
  }

  get loopRange(): TickRange | undefined {
    return this.loop;
  }

  get metronome(): boolean {
    return this.metronomeOn;
  }

  /** Seconds at the session's tempo. */
  seconds(ticks: number): number {
    return ticksToSeconds(ticks, this.timeline.tempo);
  }

  ticks(seconds: number): number {
    return secondsToTicks(seconds, this.timeline.tempo);
  }

  play(): void {
    this.wantPlaying = true;
    this.send({ type: 'transportPlay', args: {} });
  }

  /**
   * Stops where the page last showed the playhead. The engine would stop where the audio is
   * when the command reaches it, a frame or two later, and the playhead would jump back to
   * there from where the page had moved it on to meanwhile (#187).
   */
  stop(): void {
    const wasPlaying = this.wantPlaying;
    this.wantPlaying = false;
    this.send({ type: 'transportStop', args: {} });
    if (wasPlaying) this.sendSeek(this.playheadTick);
  }

  toggle(): void {
    if (this.wantPlaying) this.stop();
    else this.play();
  }

  /** Moves the playhead, playing or not. */
  seek(tick: number): void {
    this.playheadTick = Math.max(0, tick);
    this.sendSeek(this.playheadTick);
  }

  /** Sets the loop range, and turns the loop on. A range with no length is ignored. */
  setLoop(range: TickRange): void {
    const start = Math.max(0, Math.min(range.start, range.end));
    const end = Math.max(range.start, range.end);
    if (end <= start) return;
    this.loop = { start, end };
    this.looping = true;
    this.sendLoop();
  }

  /** Turns the loop on or off. On with no range yet, it loops four bars from the bar the playhead is in. */
  setLooping(on: boolean): void {
    if (on && this.loop === undefined) {
      const bar = barTicks(this.timeline.timeSignature);
      const start = Math.floor(this.playheadTick / bar) * bar;
      this.loop = { start, end: start + DEFAULT_LOOP_BARS * bar };
    }
    this.looping = on;
    this.sendLoop();
  }

  toggleLoop(): void {
    this.setLooping(!this.looping);
  }

  setMetronome(on: boolean): void {
    this.metronomeOn = on;
    this.send({ type: 'metronome', args: { on } });
  }

  toggleMetronome(): void {
    this.setMetronome(!this.metronomeOn);
  }

  /**
   * The session's tempo and time signature, whenever the session changes. A new tempo is
   * sent with the next batch: the projector moves every clip in it, and this keeps the
   * playhead and the loop where they are in the music.
   */
  setTimeline(timeline: TimelineValues): void {
    this.timeline = timeline;
    if (timeline.tempo !== this.sentTempo) this.link.request();
  }

  /**
   * Another project was opened, or a new one made, or the page started: stopped at the
   * start with no loop. The metronome stays as the person left it: it is about them, not the
   * project. It is sent too, since the engine may still hold what an earlier page asked for.
   */
  reset(timeline: TimelineValues): void {
    this.timeline = timeline;
    this.sentTempo = timeline.tempo;
    this.frameTempo = timeline.tempo;
    this.pendingTempos = [];
    this.wantPlaying = false;
    this.looping = false;
    this.loop = undefined;
    this.playheadTick = 0;
    this.send({ type: 'transportStop', args: {} });
    this.sendSeek(0);
    this.sendLoop();
    this.send({ type: 'metronome', args: { on: this.metronomeOn } });
  }

  /**
   * The playhead for a drawn frame, in ticks: where the latest frame shows it
   * (`positionSeconds`, from the playhead clock), unless a seek is waiting for a frame made
   * after it, when it is where the seek put it. The page's own idea of the playhead, which a
   * tempo change and a stop work from, follows the same.
   */
  shownPlayhead(positionSeconds: number, lastProbe: number): number {
    const seek = this.pendingSeek;
    if (seek !== undefined && (seek.probe === undefined || lastProbe < seek.probe)) return seek.tick;
    this.pendingSeek = undefined;
    this.playheadTick = this.frameTicks(positionSeconds);
    return this.playheadTick;
  }

  /**
   * A frame is being drawn whose `lastProbe` is this. If it is the first made at a new
   * tempo, returns how much its seconds are to the last frame's for the same place in the
   * music (the old tempo over the new), for the playhead clock; otherwise undefined.
   */
  frameSeen(lastProbe: number): number | undefined {
    let reached: number | undefined;
    while (this.pendingTempos.length > 0) {
      const next = this.pendingTempos[0];
      if (next === undefined || next.probe === undefined || lastProbe < next.probe) break;
      reached = next.tempo;
      this.pendingTempos.shift();
    }
    if (reached === undefined) return undefined;
    const ratio = this.frameTempo / reached;
    this.frameTempo = reached;
    return ratio;
  }

  /**
   * The app refused a batch, at command `failedAt` if it says: it carried out the commands
   * before that and none after (#187). What this transport sent after it goes again with the
   * next batch: the playhead, the loop, play or stop and the metronome as the person now
   * wants them, and a probe for a tempo change or a seek still waiting for its first frame.
   * The refused command itself is not sent again. If the app does not say where it stopped,
   * nothing is sent again, and a tempo change is taken as heard.
   */
  batchRefused(batch: readonly Command[], failedAt: number | undefined): void {
    if (failedAt === undefined) {
      const last = this.pendingTempos[this.pendingTempos.length - 1];
      if (last !== undefined) this.frameTempo = last.tempo;
      this.pendingTempos = [];
      this.pendingSeek = undefined;
      return;
    }
    const lost = batch.slice(failedAt + 1);
    const lostProbes = new Set(lost.flatMap((c) => (c.type === 'probe' ? [c.args.id] : [])));
    for (const pending of this.pendingTempos) {
      if (pending.probe !== undefined && lostProbes.has(pending.probe)) pending.probe = undefined;
    }
    if (this.pendingSeek?.probe !== undefined && lostProbes.has(this.pendingSeek.probe))
      this.pendingSeek.probe = undefined;
    const lostType = (type: Command['type']): boolean => lost.some((c) => c.type === type);
    if (lostType('transportPlay') || lostType('transportStop'))
      this.send(this.wantPlaying ? { type: 'transportPlay', args: {} } : { type: 'transportStop', args: {} });
    if (lostType('transportSeek')) this.sendSeek(this.pendingSeek?.tick ?? this.playheadTick);
    if (lostType('transportLoop')) this.sendLoop();
    if (lostType('metronome')) this.send({ type: 'metronome', args: { on: this.metronomeOn } });
    if (lostProbes.size > 0) this.link.request();
  }

  /** A frame's position, in seconds at the tempo it was made at, in ticks. */
  frameTicks(seconds: number): number {
    return secondsToTicks(seconds, this.frameTempo);
  }

  /** Ticks as seconds at the tempo frames are read at now. */
  frameSeconds(ticks: number): number {
    return ticksToSeconds(ticks, this.frameTempo);
  }

  /** The tempo frames are read at now. */
  get framesTempo(): number {
    return this.frameTempo;
  }

  /** Where the playhead is, in ticks, as far as the page knows. */
  get playhead(): number {
    return this.playheadTick;
  }

  /**
   * The command queue's producer, before the projector's: after a tempo change, the
   * playhead and the loop at their new places in seconds, in the same batch as the clips.
   * Before them, so that a clip the engine refuses, which ends the batch, cannot leave
   * them out (#187).
   */
  produce(): void {
    if (this.timeline.tempo === this.sentTempo) return;
    this.sentTempo = this.timeline.tempo;
    this.link.push({ type: 'transportSeek', args: { position: this.seconds(this.playheadTick) } });
    this.link.push(this.loopCommand());
    this.pendingTempos.push({ tempo: this.sentTempo, probe: undefined });
  }

  /**
   * The command queue's last producer, after the projector's: one probe for whatever is
   * waiting for a frame made after this batch, a tempo change or a seek. Without probes, a
   * tempo change is taken as heard at once and a seek is not held.
   */
  produceProbe(): void {
    const tempoWaits = this.pendingTempos.some((p) => p.probe === undefined);
    const seekWaits = this.pendingSeek !== undefined && this.pendingSeek.probe === undefined;
    if (!tempoWaits && !seekWaits) return;
    const probe = this.link.probe?.();
    if (probe === undefined) {
      const last = this.pendingTempos[this.pendingTempos.length - 1];
      if (last !== undefined) this.frameTempo = last.tempo;
      this.pendingTempos = [];
      this.pendingSeek = undefined;
      return;
    }
    this.link.push({ type: 'probe', args: { id: probe } });
    for (const pending of this.pendingTempos) pending.probe ??= probe;
    if (this.pendingSeek !== undefined) this.pendingSeek.probe ??= probe;
  }

  private sendSeek(tick: number): void {
    this.send({ type: 'transportSeek', args: { position: this.seconds(tick) } });
    this.pendingSeek = { tick, probe: undefined };
  }

  private sendLoop(): void {
    this.send(this.loopCommand());
  }

  private loopCommand(): Command {
    const loop = this.loop ?? { start: 0, end: barTicks(this.timeline.timeSignature) * DEFAULT_LOOP_BARS };
    return {
      type: 'transportLoop',
      args: { looping: this.looping, start: this.seconds(loop.start), end: this.seconds(loop.end) },
    };
  }

  private send(command: Command): void {
    this.link.push(command);
  }
}

// ---------------------------------------------------------------------------- the playhead clock

/** Further than this from where the clock expected, in seconds, the playhead jumps instead of easing. */
export const JUMP_SECONDS = 0.1;
/** How much of the difference from each new frame the clock takes up per drawn frame. */
export const EASE = 0.15;
/** Longest a stop holds the playhead with no stopped frame, should the engine not stop. */
export const HOLD_MS = 1000;

/**
 * Where the playhead is for each drawn frame. A frame's position is what was heard at its
 * host time, and moves on in steps of an audio block; between frames, and between drawn
 * frames, the clock moves it on by the time that has passed. A small difference from a
 * new frame is eased in, so the playhead does not judder by a block; a large one (a seek,
 * a loop going back, play or stop) is taken at once.
 */
export class PlayheadClock {
  private shown: number | undefined;
  private shownAtMs = 0;
  /** Held where it was shown since a stop, at this host time, until a stopped frame comes. */
  private heldAtMs: number | undefined;

  /**
   * Stop was pressed: the playhead stays where it was last shown, where the transport stops
   * it, while frames from before the stop reached the engine still say it plays (#187).
   */
  hold(): void {
    this.heldAtMs = this.shownAtMs;
  }

  /** Play was pressed: frames move the playhead again, stopped or not. */
  release(): void {
    this.heldAtMs = undefined;
  }

  /**
   * The first frame at a new tempo: the same place in the music is `ratio` times as many
   * seconds, so what is shown is scaled to match and the new frame is no jump (#187).
   */
  retime(ratio: number): void {
    if (this.shown !== undefined && ratio > 0 && Number.isFinite(ratio)) this.shown *= ratio;
  }

  /**
   * The playhead now, in seconds. `state` is the latest frame's transport, `frameHostMs`
   * its host time, and `hostNowMs` the app's clock now as the page estimates it
   * (`FrameFeed.hostTimeNowMs`).
   */
  position(state: TransportState, frameHostMs: number, hostNowMs: number): number {
    if (this.heldAtMs !== undefined && this.shown !== undefined) {
      if (state.playing && hostNowMs - this.heldAtMs < HOLD_MS) return this.shown;
      this.heldAtMs = undefined;
    }
    const elapsed = Math.max(0, hostNowMs - frameHostMs) / 1000;
    const estimate = state.playing ? wrap(state, state.position + elapsed) : state.position;
    if (!state.playing || this.shown === undefined) {
      this.shown = estimate;
      this.shownAtMs = hostNowMs;
      return estimate;
    }

    const predicted = wrap(state, this.shown + Math.max(0, hostNowMs - this.shownAtMs) / 1000);
    let error = estimate - predicted;
    // Across the loop's end the two can be a loop apart while saying the same thing.
    const length = state.loopEnd - state.loopStart;
    if (state.looping && length > 0 && Math.abs(error) > length / 2) error -= Math.sign(error) * length;
    this.shown = Math.abs(error) > JUMP_SECONDS ? estimate : wrap(state, predicted + error * EASE);
    this.shownAtMs = hostNowMs;
    return this.shown;
  }
}

/**
 * A position inside the loop, if it loops, the frame's position was inside it, and the
 * position has gone past its end. A playhead already past the loop's end plays on.
 */
function wrap(state: TransportState, seconds: number): number {
  const length = state.loopEnd - state.loopStart;
  const inside = state.position >= state.loopStart && state.position < state.loopEnd;
  if (!state.looping || length <= 0 || !inside || seconds < state.loopEnd) return seconds;
  return state.loopStart + ((seconds - state.loopStart) % length);
}

// ---------------------------------------------------------------------------- the readout

/** The readout's parts: bar, beat and sixteenth, each from 1, and minutes and seconds. */
export interface PositionParts {
  readonly bar: string;
  readonly beat: string;
  readonly sixteenth: string;
  readonly clock: string;
}

/**
 * Where the playhead is, for the transport bar: bar, beat and sixteenth from 1, as most
 * DAWs count, then minutes and seconds. Bars and beats follow the time signature: a beat
 * is a 1/denominator note.
 */
export function positionParts(seconds: number, timeline: TimelineValues): PositionParts {
  const ticks = Math.max(0, secondsToTicks(Math.max(0, seconds), timeline.tempo));
  const bar = barTicks(timeline.timeSignature);
  const beat = bar / timeline.timeSignature.numerator;
  const sixteenth = TICKS_PER_QUARTER / 4;
  const bars = Math.floor(ticks / bar);
  const beats = Math.floor((ticks - bars * bar) / beat);
  const sixteenths = Math.floor((ticks - bars * bar - beats * beat) / sixteenth);
  const whole = Math.max(0, seconds);
  const minutes = Math.floor(whole / 60);
  const rest = (whole - minutes * 60).toFixed(3).padStart(6, '0');
  return {
    bar: String(bars + 1),
    beat: String(beats + 1),
    sixteenth: String(sixteenths + 1),
    clock: `${minutes}:${rest}`,
  };
}

/** The readout as one line: `bar.beat.sixteenth · m:ss.mmm`, as the diagnostics and tests read it. */
export function formatPosition(seconds: number, timeline: TimelineValues): string {
  const p = positionParts(seconds, timeline);
  return `${p.bar}.${p.beat}.${p.sixteenth} · ${p.clock}`;
}

/** A place on the timeline as bar and beat, each from 1: `5.1` for the start of bar 5. */
export function formatBarBeat(tick: number, timeSignature: TimelineValues['timeSignature']): string {
  const bar = barTicks(timeSignature);
  const beat = bar / timeSignature.numerator;
  const whole = Math.max(0, tick);
  const bars = Math.floor(whole / bar);
  const beats = Math.floor((whole - bars * bar) / beat);
  return `${bars + 1}.${beats + 1}`;
}

/**
 * The loop range for the transport bar's loop chip: `5.1 – 9.1`, the end being where it goes
 * back. An en dash, not Signal's arrow: the bundled JetBrains Mono subsets have no U+2192, so
 * an arrow would come from another font in the middle of the readout.
 */
export function formatLoopRange(range: TickRange, timeSignature: TimelineValues['timeSignature']): string {
  return `${formatBarBeat(range.start, timeSignature)} – ${formatBarBeat(range.end, timeSignature)}`;
}
