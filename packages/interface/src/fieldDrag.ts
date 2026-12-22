// SPDX-License-Identifier: GPL-3.0-or-later
//
// Dragging a number field up or down to change it, as the tempo and the time signature's
// beats are in other DAWs (#237). Up raises the value, down lowers it. While it drags the
// field shows the new value and nothing else changes; when the button comes up the value is
// handed on once, so a drag is one edit and one undo step, however far it went. A press
// that does not move is a click: the field takes the focus with its text selected, to be
// typed over as before. Once it has the focus, the pointer is the field's own again, to put
// the caret or select, and the arrow keys and typing are unchanged.
//
// The rule (`dragValue`) is pure, and the wiring (`FieldDrag`) asks only for what it uses
// of the element, so both are tested in Node with no DOM.

/** How a field's value follows a drag. */
export interface DragSpec {
  readonly min: number;
  readonly max: number;
  /** Pixels of movement for one step. */
  readonly pxPerStep: number;
  /** One step. */
  readonly step: number;
  /** With Shift held, one fine step a pixel; none means Shift changes nothing. */
  readonly fineStep?: number;
  /** Decimal places the value is kept to, so steps of 0.01 do not drift. */
  readonly decimals: number;
}

/** The tempo: a whole BPM every 4 px, or 0.01 a pixel with Shift; within the field's 20 to 999. */
export const tempoDrag: DragSpec = { min: 20, max: 999, pxPerStep: 4, step: 1, fineStep: 0.01, decimals: 2 };
/** Beats in a bar: one every 12 px, within the field's 1 to 32. */
export const beatsDrag: DragSpec = { min: 1, max: 32, pxPerStep: 12, step: 1, decimals: 0 };

/** How far the pointer moves, in pixels, before a press is a drag, not a click. */
export const FIELD_DRAG_THRESHOLD_PX = 3;

/**
 * The value after a drag `dy` pixels down from `start`: whole steps from where it began, so
 * a tempo of 120.37 drags to 121.37, 122.37 and on; fine steps with Shift. Kept within the
 * spec's range and to its decimals.
 */
export function dragValue(start: number, dy: number, spec: DragSpec, fine = false): number {
  const up = -dy;
  const moved =
    fine && spec.fineStep !== undefined ? Math.trunc(up) * spec.fineStep : Math.trunc(up / spec.pxPerStep) * spec.step;
  const scale = 10 ** spec.decimals;
  const value = Math.round((start + moved) * scale) / scale;
  return Math.min(spec.max, Math.max(spec.min, value));
}

/** The pointer as a drag reads it. */
export interface FieldPointer {
  readonly clientX: number;
  readonly clientY: number;
  readonly button: number;
  readonly pointerId: number;
  readonly shiftKey: boolean;
  preventDefault(): void;
}

/** What a drag uses of the field. */
export interface DragField {
  value: string;
  readonly disabled: boolean;
  readonly ownerDocument: { readonly activeElement: unknown };
  addEventListener(
    type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel' | 'mousedown',
    listener: (e: FieldPointer) => void,
  ): void;
  setPointerCapture(pointerId: number): void;
  releasePointerCapture(pointerId: number): void;
  focus(options?: { preventScroll?: boolean }): void;
  select(): void;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

interface Press {
  readonly pointerId: number;
  readonly x: number;
  readonly y: number;
  readonly start: number;
  dragging: boolean;
}

/**
 * Makes a number field draggable. `read` gives the value a drag starts from (the session's,
 * not whatever the field shows), and `commit` takes the value where the drag ended, once,
 * only if it moved it. While dragging, the field has `data-dragging`, for the cursor.
 */
export class FieldDrag {
  private press: Press | undefined;

  constructor(
    private readonly field: DragField,
    private readonly spec: DragSpec,
    private readonly read: () => number,
    private readonly commit: (value: number) => void,
  ) {
    field.addEventListener('pointerdown', (e) => this.down(e));
    field.addEventListener('pointermove', (e) => this.move(e));
    field.addEventListener('pointerup', (e) => this.up(e));
    field.addEventListener('pointercancel', (e) => this.cancel(e));
    // Some engines focus on mousedown even when pointerdown was cancelled.
    field.addEventListener('mousedown', (e) => {
      if (this.press !== undefined) e.preventDefault();
    });
  }

  /** Whether a drag is changing the field now, so nothing else writes its value. */
  get dragging(): boolean {
    return this.press?.dragging === true;
  }

  private down(e: FieldPointer): void {
    const typing = this.field.ownerDocument.activeElement === this.field;
    if (e.button !== 0 || this.field.disabled || typing || this.press !== undefined) return;
    // No focus and no text selection on the press: a drag must not select the field's
    // text, and a click focuses it on release instead.
    e.preventDefault();
    this.field.setPointerCapture(e.pointerId);
    this.press = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, start: this.read(), dragging: false };
  }

  private move(e: FieldPointer): void {
    const press = this.press;
    if (press === undefined || e.pointerId !== press.pointerId) return;
    const dy = e.clientY - press.y;
    if (!press.dragging) {
      if (!this.beyondThreshold(press, e)) return;
      press.dragging = true;
      this.field.setAttribute('data-dragging', '');
    }
    this.field.value = this.format(dragValue(press.start, dy, this.spec, e.shiftKey));
  }

  private up(e: FieldPointer): void {
    const press = this.end(e);
    if (press === undefined) return;
    if (!press.dragging && !this.beyondThreshold(press, e)) {
      // A click: the field takes the focus to be typed in, its text selected.
      this.field.focus({ preventScroll: true });
      this.field.select();
      return;
    }
    const value = dragValue(press.start, e.clientY - press.y, this.spec, e.shiftKey);
    this.field.value = this.format(value);
    if (value !== press.start) this.commit(value);
  }

  private cancel(e: FieldPointer): void {
    const press = this.end(e);
    // Taken away mid-drag: nothing is changed, and the field shows the value it began at.
    if (press?.dragging === true) this.field.value = this.format(press.start);
  }

  private end(e: FieldPointer): Press | undefined {
    const press = this.press;
    if (press === undefined || e.pointerId !== press.pointerId) return undefined;
    this.press = undefined;
    this.field.removeAttribute('data-dragging');
    this.field.releasePointerCapture(e.pointerId);
    return press;
  }

  private beyondThreshold(press: Press, e: FieldPointer): boolean {
    return Math.hypot(e.clientX - press.x, e.clientY - press.y) >= FIELD_DRAG_THRESHOLD_PX;
  }

  private format(value: number): string {
    return value.toFixed(this.spec.decimals);
  }
}
