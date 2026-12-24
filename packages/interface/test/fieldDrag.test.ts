// SPDX-License-Identifier: GPL-3.0-or-later
//
// Dragging the tempo and the beats in a bar (src/fieldDrag.ts, #237), against a fake field:
// the tests run in Node, with no DOM.

import { describe, expect, it, vi } from 'vitest';
import {
  beatsDrag,
  type DragField,
  dragValue,
  FIELD_DRAG_THRESHOLD_PX,
  FieldDrag,
  type FieldPointer,
  tempoDrag,
} from '../src/fieldDrag';

type Listener = (e: FieldPointer) => void;

function fakeField(value: string) {
  const listeners = new Map<string, Listener>();
  const attributes = new Set<string>();
  const doc = { activeElement: undefined as unknown };
  const calls: string[] = [];
  const field: DragField = {
    value,
    disabled: false,
    ownerDocument: doc,
    addEventListener: (type, listener) => listeners.set(type, listener),
    setPointerCapture: (id) => calls.push(`capture ${id}`),
    releasePointerCapture: (id) => calls.push(`release ${id}`),
    focus: () => {
      calls.push('focus');
      doc.activeElement = field;
    },
    select: () => calls.push('select'),
    setAttribute: (name) => attributes.add(name),
    removeAttribute: (name) => attributes.delete(name),
  };
  const send = (type: string, y: number, extra: Partial<FieldPointer> = {}) => {
    const prevent = vi.fn();
    listeners.get(type)?.({
      clientX: 10,
      clientY: y,
      button: 0,
      pointerId: 1,
      shiftKey: false,
      preventDefault: prevent,
      ...extra,
    });
    return prevent;
  };
  return { field, attributes, calls, doc, send };
}

describe('dragValue', () => {
  it('raises the tempo a whole BPM every 4 px up, keeping its fraction, and lowers it down', () => {
    expect(dragValue(120, 0, tempoDrag)).toBe(120);
    expect(dragValue(120, -3, tempoDrag)).toBe(120);
    expect(dragValue(120, -4, tempoDrag)).toBe(121);
    expect(dragValue(120.37, -40, tempoDrag)).toBe(130.37);
    expect(dragValue(120, 8, tempoDrag)).toBe(118);
    // Down a little less than a step is not a step yet.
    expect(dragValue(120, 3, tempoDrag)).toBe(120);
  });

  it('moves the tempo by hundredths a pixel with Shift, without drifting', () => {
    expect(dragValue(120, -7, tempoDrag, true)).toBe(120.07);
    expect(dragValue(120.1, 30, tempoDrag, true)).toBe(119.8);
  });

  it("stays within the fields' ranges", () => {
    expect(dragValue(25, 1000, tempoDrag)).toBe(20);
    expect(dragValue(990, -1000, tempoDrag)).toBe(999);
    expect(dragValue(4, -24, beatsDrag)).toBe(6);
    expect(dragValue(4, 1000, beatsDrag)).toBe(1);
    expect(dragValue(4, -1000, beatsDrag)).toBe(32);
    // Shift changes nothing for beats: they come only in whole steps.
    expect(dragValue(4, -12, beatsDrag, true)).toBe(5);
  });
});

describe('FieldDrag', () => {
  it('shows the value while it drags, and hands it on once when the button comes up', () => {
    const { field, attributes, calls, send } = fakeField('120.00');
    const commit = vi.fn();
    const drag = new FieldDrag(field, tempoDrag, () => 120, commit);
    // The press neither focuses nor selects, and holds the pointer.
    expect(send('pointerdown', 100)).toHaveBeenCalled();
    expect(send('mousedown', 100)).toHaveBeenCalled();
    expect(calls).toEqual(['capture 1']);
    expect(drag.dragging).toBe(false);
    send('pointermove', 90);
    expect(drag.dragging).toBe(true);
    expect(attributes.has('data-dragging')).toBe(true);
    expect(field.value).toBe('122.00');
    send('pointermove', 60);
    expect(field.value).toBe('130.00');
    expect(commit).not.toHaveBeenCalled();
    send('pointerup', 60);
    expect(commit.mock.calls).toEqual([[130]]);
    expect(drag.dragging).toBe(false);
    expect(attributes.has('data-dragging')).toBe(false);
    expect(calls).toEqual(['capture 1', 'release 1']);
  });

  it('starts from the value it reads, not from what the field shows', () => {
    const { field, send } = fakeField('999.00');
    const commit = vi.fn();
    new FieldDrag(field, tempoDrag, () => 100, commit);
    send('pointerdown', 100);
    send('pointerup', 80);
    // No move came between: the release still counts its distance.
    expect(commit.mock.calls).toEqual([[105]]);
  });

  it('hands nothing on for a drag that ends where it began', () => {
    const { field, send } = fakeField('120.00');
    const commit = vi.fn();
    new FieldDrag(field, tempoDrag, () => 120, commit);
    send('pointerdown', 100);
    send('pointermove', 80);
    send('pointerup', 100);
    expect(commit).not.toHaveBeenCalled();
    expect(field.value).toBe('120.00');
  });

  it('takes a press that does not move as a click: the field is focused with its text selected', () => {
    const { field, calls, send } = fakeField('120.00');
    const commit = vi.fn();
    const drag = new FieldDrag(field, tempoDrag, () => 120, commit);
    send('pointerdown', 100);
    send('pointermove', 100 - (FIELD_DRAG_THRESHOLD_PX - 1));
    expect(drag.dragging).toBe(false);
    expect(field.value).toBe('120.00');
    send('pointerup', 100 - (FIELD_DRAG_THRESHOLD_PX - 1));
    expect(commit).not.toHaveBeenCalled();
    expect(calls).toEqual(['capture 1', 'release 1', 'focus', 'select']);
  });

  it('leaves the pointer to the field while it is being typed in', () => {
    const { field, calls, doc, send } = fakeField('120.00');
    const commit = vi.fn();
    new FieldDrag(field, tempoDrag, () => 120, commit);
    doc.activeElement = field;
    expect(send('pointerdown', 100)).not.toHaveBeenCalled();
    expect(send('mousedown', 100)).not.toHaveBeenCalled();
    send('pointermove', 50);
    send('pointerup', 50);
    expect(commit).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(field.value).toBe('120.00');
  });

  it('ignores other buttons, and puts the value back when the drag is taken away', () => {
    const { field, send } = fakeField('4');
    const commit = vi.fn();
    const drag = new FieldDrag(field, beatsDrag, () => 4, commit);
    expect(send('pointerdown', 100, { button: 2 })).not.toHaveBeenCalled();
    send('pointerdown', 100);
    send('pointermove', 76);
    expect(field.value).toBe('6');
    send('pointercancel', 76);
    expect(field.value).toBe('4');
    expect(drag.dragging).toBe(false);
    expect(commit).not.toHaveBeenCalled();
  });
});
