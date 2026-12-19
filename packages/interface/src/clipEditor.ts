// SPDX-License-Identifier: GPL-3.0-or-later
//
// Editing clips with the pointer and the keyboard (#32): selecting a clip, dragging it or
// its handles, and the keys that delete, duplicate and split it. What each gesture does is
// in `editing.ts`; this keeps the state of the one under way and asks the host to show its
// preview and to make its operation when it ends.
//
// Pointer positions are CSS pixels inside the arrangement (right of the track headers and
// below the ruler), as the camera has them. No DOM here, so the tests drive it directly.
//
// Mouse:
//   click a clip               select it; click elsewhere to select nothing
//   drag a clip                move it, along its track or to another; snapped unless Shift
//   Alt+drag a clip            a copy of it, where it is let go
//   drag a clip's edge         trim it; the left edge keeps the audio that stays where it was
//   drag a top corner handle   fade in or out: its length, once it has gone 3 px sideways
//   drag a fade's curve        up and down bends it, finely with Shift (#198)
//   double-click a fade's curve  back to a straight line
//   drag the top centre handle clip gain, up louder and down quieter; Shift for fine steps
//   Escape while dragging      the drag has no effect
// Keys, with a clip selected:
//   Delete or Backspace        delete it
//   Ctrl/Cmd+D                 a copy straight after it
//   S, or Ctrl/Cmd+E           split it at the playhead

import type { Change, Clip, ClipId, SessionView, TrackId } from '@collabgod/session';
import { type Camera, rowToY, tickToX, xToTick, yToRow } from './timeline/camera';
import {
  type ClipBox,
  clipBox,
  clipsEditedBy,
  cursorFor,
  describeGesture,
  fadeHandleTick,
  duplicateChange,
  fadeHandlesMeet,
  type Gesture,
  gestureChange,
  handles,
  hitClip,
  type PointerAt,
  Preview,
  splitChange,
  straightenFade,
} from './editing';

/** What the editor needs from the page. */
export interface ClipEditorHost {
  /** The open project's session: what edits are made to. */
  readonly view: SessionView;
  readonly camera: () => Camera;
  /** A tick on the grid, or a whole tick when `free` or snapping is off. */
  readonly snap: (tick: number, free: boolean) => number;
  readonly playhead: () => number;
  /** How long a clip's file is in seconds, if known. */
  readonly fileSeconds: (clip: Clip) => number | undefined;
  /**
   * Finds out how long a clip's file is, when `fileSeconds` does not know yet, and settles once
   * `fileSeconds` knows or it cannot be found out. Never rejects.
   */
  readonly readFileSeconds: (clip: Clip) => Promise<unknown>;
  /** A new clip id. */
  readonly newClipId: () => ClipId;
  /** A new track id, for a clip moved below the last track. */
  readonly newTrackId: () => TrackId;
  /** Makes one operation, one undo step. Resolves false if it had no effect. */
  readonly submit: (change: Change) => Promise<boolean>;
  /** Shows a preview in place of the session, or the session again with undefined. */
  readonly showPreview: (view: SessionView | undefined) => void;
  /**
   * What the project is busy with, such as `Saving "Song"`, when an edit made now would wait for
   * it (#197). Undefined when it would be made at once.
   */
  readonly waitingFor?: () => string | undefined;
  /** Something to tell the person, briefly. */
  readonly notice: (text: string) => void;
  /** Selection or what is drawn over the clips changed. */
  readonly redraw: () => void;
}

export interface Modifiers {
  readonly shift: boolean;
  readonly alt: boolean;
}

/** A rectangle drawn over the clips, in CSS pixels inside the arrangement, with straight RGBA. */
export interface Mark {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly colour: readonly [number, number, number, number];
}

/** How far the pointer moves before a press on a clip becomes a drag, in CSS pixels. */
export const DRAG_THRESHOLD = 3;

const SELECTED: Mark['colour'] = [1, 1, 1, 0.95];
const HANDLE: Mark['colour'] = [1, 1, 1, 0.9];
const HANDLE_EDGE: Mark['colour'] = [0.05, 0.06, 0.08, 0.9];
const DROP_LANE: Mark['colour'] = [0.4, 0.6, 1, 0.25];
const DROP_LINE: Mark['colour'] = [0.5, 0.7, 1, 0.9];

interface Drag {
  gesture: Gesture;
  /** Pressed where the fade handles meet: the way it is first dragged says which fade it moves. */
  readonly eitherFade: boolean;
  readonly downX: number;
  readonly downY: number;
  /** Where the pointer was last, and the keys held, so a drag can be updated with it still. */
  lastX: number;
  lastY: number;
  lastMods: Modifiers;
  /**
   * The copy's id, made the first time Alt is down during a move and kept for the rest of the
   * drag, so switching between copy and move never shows the engine a new clip.
   */
  copyId: ClipId | undefined;
  started: boolean;
  preview: Preview | undefined;
  change: Change | undefined;
}

export class ClipEditor {
  private selectedId: ClipId | undefined;
  private drag: Drag | undefined;
  /** A finished drag's preview, shown until its operation has been made. */
  private committing: Preview | undefined;
  private statusText: string | undefined;
  /** Where dragged files would land, in the arrangement. */
  private dropHint: { x: number; y: number } | undefined;
  /**
   * The fade curve each of the last two presses was on, as `clipId fadeInCurve`, or undefined
   * for a press anywhere else. A double click acts only if both of its presses were on that
   * curve: curves are grabbed only on a selected clip, and the first press may have selected it.
   */
  private pressedCurves: [string | undefined, string | undefined] = [undefined, undefined];

  constructor(private readonly host: ClipEditorHost) {}

  /** The clip selected, if it is still there. */
  get selected(): Clip | undefined {
    return this.selectedId === undefined ? undefined : this.host.view.clips.get(this.selectedId);
  }

  /**
   * What a drag under way is doing, for the status line; or, while the last drag's edit waits
   * for the project to finish something, what it waits for (#197).
   */
  get status(): string | undefined {
    if (this.drag !== undefined) return this.statusText;
    if (this.committing === undefined) return undefined;
    const behind = this.host.waitingFor?.();
    return behind === undefined ? undefined : waitingText(behind);
  }

  /** Whether a drag is under way: the timeline must not pan or move the playhead meanwhile. */
  get dragging(): boolean {
    return this.drag !== undefined;
  }

  /**
   * Whether a drag is under way or its edit is still being made. The keys that edit clips, and
   * undo and redo, wait until it is not: they would change what the drag is changing.
   */
  get busy(): boolean {
    return this.drag !== undefined || this.committing !== undefined;
  }

  /** The session shown in place of the project's while a drag is under way, or ending. */
  get preview(): SessionView | undefined {
    return (this.drag?.preview ?? this.committing)?.session;
  }

  select(clipId: ClipId | undefined): void {
    if (this.selectedId === clipId) return;
    this.selectedId = clipId;
    this.host.redraw();
  }

  /** The pointer's cursor over `x`, `y`. */
  cursorAt(x: number, y: number): string {
    const kind = this.drag?.started === true ? this.drag.gesture.kind : undefined;
    if (kind !== undefined) return kind === 'move' ? 'grabbing' : cursorFor(kind);
    if (this.committing !== undefined) return 'default';
    return cursorFor(hitClip(this.shown(), this.host.camera(), x, y, this.selectedId)?.part);
  }

  /** A press of the main button. True if it was on a clip, and the editor takes the pointer until it is let go. */
  down(x: number, y: number, mods: Modifiers): boolean {
    // While the last drag is being made, what is drawn is its preview, not the session: a press
    // would grab a clip where it is not drawn. The pointer is taken so that the timeline does
    // nothing either, and the person presses again once it is made.
    const busy = this.drag !== undefined || this.committing !== undefined;
    const view = this.host.view;
    const camera = this.host.camera();
    const hit = busy ? undefined : hitClip(view, camera, x, y, this.selectedId);
    const curve = hit?.part === 'fadeInCurve' || hit?.part === 'fadeOutCurve' ? `${hit.clipId} ${hit.part}` : undefined;
    this.pressedCurves = [this.pressedCurves[1], curve];
    if (busy) {
      this.explainWait();
      return true;
    }
    if (hit === undefined) {
      this.select(undefined);
      return false;
    }
    const clip = view.clips.get(hit.clipId);
    if (clip === undefined) return false;
    this.select(clip.id);
    const copyId = hit.part === 'body' && mods.alt ? this.host.newClipId() : undefined;
    const gesture: Gesture =
      hit.part === 'body'
        ? {
            kind: 'move',
            clip,
            grab: xToTick(camera, x) - clip.start,
            newTrackId: this.host.newTrackId(),
          }
        : hit.part === 'gain'
          ? { kind: 'gain', clip, downY: y }
          : hit.part === 'fadeInCurve' || hit.part === 'fadeOutCurve'
            ? { kind: hit.part, clip, downY: y }
            : hit.part === 'fadeIn' || hit.part === 'fadeOut'
              ? { kind: hit.part, clip, grab: xToTick(camera, x) - fadeHandleTick(clip, hit.part) }
              : { kind: hit.part, clip };
    const eitherFade =
      (hit.part === 'fadeIn' || hit.part === 'fadeOut') &&
      fadeHandlesMeet(clipBox(clip, view.trackOrder.indexOf(clip.trackId), camera));
    this.drag = {
      gesture,
      eitherFade,
      downX: x,
      downY: y,
      lastX: x,
      lastY: y,
      lastMods: mods,
      copyId,
      started: false,
      preview: undefined,
      change: undefined,
    };
    this.copyIf(this.drag, mods.alt);
    if (gesture.kind === 'right' && this.host.fileSeconds(clip) === undefined) this.readLength(this.drag);
    return true;
  }

  move(x: number, y: number, mods: Modifiers): void {
    const drag = this.drag;
    if (drag === undefined) return;
    drag.lastX = x;
    drag.lastY = y;
    drag.lastMods = mods;
    // Alt decides copy or move for as long as the drag lasts, not only as it begins.
    this.copyIf(drag, mods.alt);
    if (!drag.started) {
      if (Math.hypot(x - drag.downX, y - drag.downY) < DRAG_THRESHOLD) return;
      // A fade handle only moves sideways, so its drag waits until it has gone sideways as far:
      // moved only up or down, it would set the length to the grid under the pointer (Chad's
      // review). Where the handles meet, leftwards then takes the fade in and rightwards the
      // fade out.
      const fadeHandle = drag.gesture.kind === 'fadeIn' || drag.gesture.kind === 'fadeOut';
      if (fadeHandle && Math.abs(x - drag.downX) < DRAG_THRESHOLD) return;
      drag.started = true;
      if (drag.eitherFade) {
        const kind = x < drag.downX ? 'fadeIn' : 'fadeOut';
        const { clip } = drag.gesture;
        const grab = this.pointerAt(drag.downX, drag.downY, mods).tick - fadeHandleTick(clip, kind);
        drag.gesture = { kind, clip, grab };
      }
    }
    drag.change = gestureChange(drag.gesture, this.pointerAt(x, y, mods), {
      view: this.host.view,
      snap: this.host.snap,
      ...this.fileSecondsOf(drag.gesture.clip),
    });
    this.showDrag(drag);
  }

  /**
   * Alt or Shift went down or up with the pointer still: a drag under way follows them at once,
   * as if the pointer had moved there. True if there was a drag to update.
   */
  modifiersChanged(mods: Modifiers): boolean {
    const drag = this.drag;
    if (drag === undefined) return false;
    this.move(drag.lastX, drag.lastY, mods);
    return true;
  }

  /** The button was let go: the gesture's operation is made, once. */
  up(x: number, y: number, mods: Modifiers): void {
    const drag = this.drag;
    if (drag === undefined) return;
    if (drag.started) this.move(x, y, mods);
    this.drag = undefined;
    this.statusText = undefined;
    const change = drag.started ? drag.change : undefined;
    if (change === undefined) {
      this.endPreview(drag.preview);
      return;
    }
    if (drag.gesture.kind === 'move' && drag.gesture.copyId !== undefined) this.selectedId = drag.gesture.copyId;
    // The preview stays on screen until the edit is made, so nothing jumps back meanwhile.
    this.committing = drag.preview;
    void this.submit(change).finally(() => {
      if (this.committing === drag.preview) this.endPreview(drag.preview);
    });
  }

  /**
   * A double click of the main button. On a fade's curve on the selected clip, the curve goes
   * back to a straight line, as one operation. True if it was on a fade's curve.
   */
  doubleClick(x: number, y: number): boolean {
    if (this.busy) return false;
    const view = this.host.view;
    const hit = hitClip(view, this.host.camera(), x, y, this.selectedId);
    if (hit === undefined || (hit.part !== 'fadeInCurve' && hit.part !== 'fadeOutCurve')) return false;
    const key = `${hit.clipId} ${hit.part}`;
    if (this.pressedCurves[0] !== key || this.pressedCurves[1] !== key) return false;
    const clip = view.clips.get(hit.clipId);
    if (clip === undefined) return false;
    const change = straightenFade(clip, hit.part === 'fadeInCurve' ? 'fadeIn' : 'fadeOut');
    if (change !== undefined) void this.submit(change);
    return true;
  }

  /**
   * Tells the person why a press or a key did nothing, if it was because the last drag's edit is
   * still being made: the arrangement never ignores them without saying why (#197). True if it
   * told them. During a drag it says nothing: the person is still holding the button.
   */
  explainWait(): boolean {
    if (this.drag !== undefined || this.committing === undefined) return false;
    const behind = this.host.waitingFor?.();
    this.host.notice(
      behind === undefined ? 'Your last edit is still being made: try again in a moment.' : waitingText(behind),
    );
    return true;
  }

  /** The drag ends with no effect: Escape, or the pointer was lost. */
  cancel(): boolean {
    const drag = this.drag;
    if (drag === undefined) return false;
    this.drag = undefined;
    this.statusText = undefined;
    this.endPreview(drag.preview);
    return true;
  }

  /**
   * The project's session changed (an edit, someone else's, an undo): a drag under way shows
   * its change on the session as it is now. Its preview is copied again from it.
   */
  projectChanged(): void {
    const drag = this.drag;
    if (drag?.preview !== undefined) {
      drag.preview = undefined;
      this.showDrag(drag);
    }
  }

  /**
   * An undo or redo made `changes`: the clip it brought back or changed is selected, so the
   * person sees what it did. One it removed is no longer selected.
   */
  followHistory(changes: readonly Change[]): void {
    const edited = changes.flatMap(clipsEditedBy).filter((id) => this.host.view.clips.has(id));
    const last = edited.at(-1);
    if (last !== undefined) this.select(last);
    else if (this.selectedId !== undefined && !this.host.view.clips.has(this.selectedId)) this.select(undefined);
  }

  // -------------------------------------------------------------------------- keys

  deleteSelected(): boolean {
    const clip = this.selected;
    if (clip === undefined) return false;
    void this.submit({ type: 'clip.remove', clipId: clip.id });
    this.select(undefined);
    return true;
  }

  duplicateSelected(): boolean {
    const clip = this.selected;
    if (clip === undefined) return false;
    const id = this.host.newClipId();
    void this.submit(duplicateChange(clip, id)).then((ok) => {
      if (ok) this.select(id);
    });
    return true;
  }

  splitSelected(): boolean {
    const clip = this.selected;
    if (clip === undefined) return false;
    const change = splitChange(clip, this.host.playhead(), this.host.newClipId);
    if (typeof change === 'string') this.host.notice(change);
    else void this.submit(change);
    return true;
  }

  // -------------------------------------------------------------------------- drawing

  /** Files are dragged over `x`, `y` in the arrangement, or not any more (undefined). */
  setDropHint(at: { x: number; y: number } | undefined): void {
    this.dropHint = at;
    this.host.redraw();
  }

  /** The selection's outline and handles, and where dragged files would land, over the clips. */
  marks(): Mark[] {
    return [...this.dropMarks(), ...this.selectionMarks()];
  }

  private dropMarks(): Mark[] {
    const at = this.dropHint;
    if (at === undefined) return [];
    const camera = this.host.camera();
    const row = yToRow(camera, at.y);
    if (row < 0) return [];
    // Below the last track, where a new one is made for the files.
    const top = rowToY(camera, Math.min(row, this.host.view.trackOrder.length));
    const x = tickToX(camera, this.host.snap(xToTick(camera, at.x), false));
    return [
      { x: -1, y: top, width: 1e6, height: camera.trackHeight, colour: DROP_LANE },
      { x: x - 1, y: top, width: 2, height: camera.trackHeight, colour: DROP_LINE },
    ];
  }

  private selectionMarks(): Mark[] {
    const view = this.shown();
    const clip = this.selectedId === undefined ? undefined : view.clips.get(this.selectedId);
    if (clip === undefined) return [];
    const row = view.trackOrder.indexOf(clip.trackId);
    if (row < 0) return [];
    const box = clipBox(clip, row, this.host.camera());
    const marks: Mark[] = outline(box);
    if (box.width >= handles.minWidthForEdges) {
      marks.push(...handle(box.x + box.fadeInX, box.y), ...handle(box.x + box.fadeOutX, box.y));
    }
    if (box.width >= handles.minWidthForGain) marks.push(...handle(box.x + box.width / 2, box.y));
    return marks;
  }

  // -------------------------------------------------------------------------- the rest

  /** Makes a move drag a copy while `alt` is down, and a move again when it is not. */
  private copyIf(drag: Drag, alt: boolean): void {
    const gesture = drag.gesture;
    if (gesture.kind !== 'move' || alt === (gesture.copyId !== undefined)) return;
    if (alt) {
      drag.copyId ??= this.host.newClipId();
      drag.gesture = { ...gesture, copyId: drag.copyId };
    } else {
      const { copyId: _, ...move } = gesture;
      drag.gesture = move;
    }
  }

  /** What is on screen: the preview while there is one. */
  private shown(): SessionView {
    return this.preview ?? this.host.view;
  }

  private pointerAt(x: number, y: number, mods: Modifiers): PointerAt {
    const camera = this.host.camera();
    return { tick: xToTick(camera, x), row: yToRow(camera, y), x, y, fine: mods.shift };
  }

  /**
   * A right edge stops where the clip ends until its file's length is known (#195): a project just
   * opened knows none until the waveforms are read. Once it is, the drag goes on to the pointer.
   */
  private readLength(drag: Drag): void {
    void this.host.readFileSeconds(drag.gesture.clip).then(() => {
      if (this.drag === drag && drag.started) this.move(drag.lastX, drag.lastY, drag.lastMods);
    });
  }

  private fileSecondsOf(clip: Clip): { fileSeconds?: number } {
    const seconds = this.host.fileSeconds(clip);
    return seconds === undefined ? {} : { fileSeconds: seconds };
  }

  private showDrag(drag: Drag): void {
    drag.preview ??= new Preview(this.host.view);
    // A change that cannot be shown, because the clip went meanwhile, shows nothing; it is still
    // made when the drag ends, so the person is told it had no effect.
    drag.preview.show(drag.change);
    this.statusText = describeGesture(drag.gesture, drag.change, this.host.view.timeline.tempo);
    this.host.showPreview(drag.preview.session);
  }

  private endPreview(preview: Preview | undefined): void {
    if (this.committing === preview) this.committing = undefined;
    // Another drag's preview, if one is showing, stays.
    if (preview !== undefined) this.host.showPreview(this.preview);
    this.host.redraw();
  }

  /** Makes an edit; a failure to make it at all (not an edit that had no effect) is a notice. */
  private submit(change: Change): Promise<boolean> {
    return this.host.submit(change).catch((e: unknown) => {
      this.host.notice(`The edit failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    });
  }
}

/** What the status line and a notice say while the last drag's edit waits for `behind`. */
export function waitingText(behind: string): string {
  return `${behind}: your last edit is made when it is done.`;
}

function outline(box: ClipBox): Mark[] {
  const w = 1.5;
  return [
    { x: box.x, y: box.y, width: box.width, height: w, colour: SELECTED },
    { x: box.x, y: box.y + box.height - w, width: box.width, height: w, colour: SELECTED },
    { x: box.x, y: box.y, width: w, height: box.height, colour: SELECTED },
    { x: box.x + box.width - w, y: box.y, width: w, height: box.height, colour: SELECTED },
  ];
}

/** A handle: a light square with a dark edge, centred on `x` at the top of the clip. */
function handle(x: number, top: number): Mark[] {
  const s = handles.size;
  return [
    { x: x - s / 2 - 1, y: top, width: s + 2, height: s + 2, colour: HANDLE_EDGE },
    { x: x - s / 2, y: top + 1, width: s, height: s, colour: HANDLE },
  ];
}
