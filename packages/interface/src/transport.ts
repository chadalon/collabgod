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
  private pendingTempo: { readonly tempo: number; readonly probe: number } | undefined;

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
    if (wasPlaying) this.send({ type: 'transportSeek', args: { position: this.seconds(this.playheadTick) } });
  }

  toggle(): void {
    if (this.wantPlaying) this.stop();
    else this.play();
  }

  /** Moves the playhead, playing or not. */
  seek(tick: number): void {
    this.playheadTick = Math.max(0, tick);
    this.send({ type: 'transportSeek', args: { position: this.seconds(this.playheadTick) } });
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
   * Another project was opened, or a new one made: stopped at the start with no loop. The
   * metronome stays as the person left it: it is about them, not the project.
   */
  reset(timeline: TimelineValues): void {
    this.timeline = timeline;
    this.sentTempo = timeline.tempo;
    this.frameTempo = timeline.tempo;
    this.pendingTempo = undefined;
    this.wantPlaying = false;
    this.looping = false;
    this.loop = undefined;
    this.playheadTick = 0;
    this.send({ type: 'transportStop', args: {} });
    this.send({ type: 'transportSeek', args: { position: 0 } });
    this.sendLoop();
  }

  /** The playhead as the latest frame shows it, in seconds, so a tempo change keeps its place. */
  observe(positionSeconds: number): void {
    this.playheadTick = this.frameTicks(positionSeconds);
  }

  /**
   * A frame is being drawn whose `lastProbe` is this. If it is the first made at a new
   * tempo, returns how much its seconds are to the last frame's for the same place in the
   * music (the old tempo over the new), for the playhead clock; otherwise undefined.
   */
  frameSeen(lastProbe: number): number | undefined {
    const pending = this.pendingTempo;
    if (pending === undefined || lastProbe < pending.probe) return undefined;
    const ratio = this.frameTempo / pending.tempo;
    this.frameTempo = pending.tempo;
    this.pendingTempo = undefined;
    return ratio;
  }

  /** A frame's position, in seconds at the tempo it was made at, in ticks. */
  frameTicks(seconds: number): number {
    return secondsToTicks(seconds, this.frameTempo);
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
   * The command queue's producer, after the projector's: after a tempo change, the
   * playhead and the loop at their new places in seconds, in the same batch as the clips.
   */
  produce(): void {
    if (this.timeline.tempo === this.sentTempo) return;
    this.sentTempo = this.timeline.tempo;
    this.link.push({ type: 'transportSeek', args: { position: this.seconds(this.playheadTick) } });
    this.link.push(this.loopCommand());
    const probe = this.link.probe?.();
    if (probe === undefined) {
      this.frameTempo = this.sentTempo;
      this.pendingTempo = undefined;
    } else {
      this.link.push({ type: 'probe', args: { id: probe } });
      this.pendingTempo = { tempo: this.sentTempo, probe };
    }
  }

  /**
   * Puts the engine back as the person left it, after the page loads: the engine may still
   * hold what an earlier page asked for.
   */
  resend(): void {
    this.send(this.wantPlaying ? { type: 'transportPlay', args: {} } : { type: 'transportStop', args: {} });
    this.sendLoop();
    this.send({ type: 'metronome', args: { on: this.metronomeOn } });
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

/**
 * Where the playhead is, for the transport bar: bar, beat and sixteenth from 1, as most
 * DAWs count, then minutes and seconds. Bars and beats follow the time signature: a beat
 * is a 1/denominator note.
 */
export function formatPosition(seconds: number, timeline: TimelineValues): string {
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
  return `${bars + 1}.${beats + 1}.${sixteenths + 1} · ${minutes}:${rest}`;
}
