// SPDX-License-Identifier: GPL-3.0-or-later
//
// The audio panel's DOM behaviour, on a fake document just big enough for it: a dropdown that is
// open (has focus) is never changed or replaced under the person, and a choice made while another
// is still opening is not dropped. Found in the manual check on Windows (#165): after choosing a
// device, the block-size dropdown closed itself while the engine settled.

import { functions } from '@collabgod/bridge';
import { describe, expect, it } from 'vitest';
import { type AudioChoice, type AudioDevices, AudioPanel, type AudioStatus } from '../src/audio';

class FakeElement {
  readonly children: FakeElement[] = [];
  readonly listeners = new Map<string, (() => void)[]>();
  className = '';
  hidden = false;
  disabled = false;
  selected = false;
  private text = '';
  private ownValue = '';

  constructor(
    readonly tagName: string,
    readonly ownerDocument: FakeDocument,
  ) {}

  get textContent(): string {
    return this.text;
  }
  set textContent(t: string) {
    this.text = t;
    this.children.length = 0;
  }
  get value(): string {
    if (this.tagName === 'select') return this.children.find((o) => o.selected)?.value ?? this.children[0]?.value ?? '';
    return this.ownValue;
  }
  set value(v: string) {
    if (this.tagName === 'select') for (const o of this.children) o.selected = o.value === v;
    else this.ownValue = v;
  }
  append(...nodes: FakeElement[]): void {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: FakeElement[]): void {
    this.children.length = 0;
    this.children.push(...nodes);
  }
  addEventListener(type: string, fn: () => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  dispatch(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn();
  }
  all(tag: string): FakeElement[] {
    return this.children.flatMap((c) => [...(c.tagName === tag ? [c] : []), ...c.all(tag)]);
  }
}

class FakeDocument {
  activeElement: FakeElement | null = null;
  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }
}

const example = functions.audioDevices.example.result;
const listing = (status: Partial<AudioStatus> = {}): AudioDevices => ({
  ...example,
  status: { ...example.status, ...status },
});

function setup() {
  const doc = new FakeDocument();
  const root = doc.createElement('section');
  root.hidden = true;
  let devices = listing();
  const chosen: AudioChoice[] = [];
  let release: (() => void) | undefined;
  let holdChoose = false;
  const refuse = new Set<string>();
  const panel = new AudioPanel(root as unknown as HTMLElement, {
    list: async () => devices,
    choose: async (c) => {
      chosen.push(c);
      if (refuse.has(c.device)) {
        devices = listing({ ...devices.status, message: `"${c.device}" did not open` });
        return devices.status;
      }
      if (holdChoose) await new Promise<void>((r) => (release = r));
      devices = listing({
        chosen: c,
        device: c.device || devices.status.device,
        bufferSizes: [256, 512],
        bufferSize: 512,
      });
      return devices.status;
    },
    report: () => undefined,
  });
  const selects = () => root.all('select');
  const blockSize = () => selects()[3];
  const pick = async (select: FakeElement, value: string) => {
    doc.activeElement = select;
    select.value = value;
    select.dispatch('change');
    await new Promise((r) => setTimeout(r, 0));
  };
  return {
    doc,
    panel,
    selects,
    blockSize,
    pick,
    chosen,
    setDevices: (d: AudioDevices) => (devices = d),
    holdChoose: (h: boolean) => (holdChoose = h),
    refuse: (device: string) => refuse.add(device),
    release: () => release?.(),
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('AudioPanel', () => {
  it('keeps its dropdowns across updates instead of replacing them', async () => {
    const t = setup();
    await t.panel.toggle();
    const before = t.blockSize();
    t.panel.statusChanged({ ...example.status, settled: false });
    t.panel.statusChanged({ ...example.status, settled: true });
    await t.panel.refresh();
    expect(t.blockSize()).toBe(before);
  });

  it('does not change a dropdown that has focus, and catches it up when it loses focus', async () => {
    const t = setup();
    await t.panel.toggle();
    const select = t.blockSize();
    if (select === undefined) throw new Error('no block-size dropdown');
    const options = select.children;
    t.doc.activeElement = select; // open
    t.setDevices(listing({ bufferSizes: [128, 256] }));
    await t.panel.refresh();
    expect(select.children).toBe(options);
    expect(select.children.map((o) => o.value)).toEqual(['0', '441']);

    t.doc.activeElement = null;
    select.dispatch('blur');
    expect(select.children.map((o) => o.value)).toEqual(['0', '128', '256']);
  });

  it("shows the new device's block sizes from the answer, with the dropdown chosen from updated", async () => {
    const t = setup();
    await t.panel.toggle();
    const device = t.selects()[1];
    if (device === undefined) throw new Error('no device dropdown');
    await t.pick(device, 'Speakers (Realtek(R) Audio)');
    await flush();
    expect(t.blockSize()?.children.map((o) => o.value)).toEqual(['0', '256', '512']);
    expect(device.value).toBe('Speakers (Realtek(R) Audio)');
  });

  it('after a refusal, the dropdown chosen from shows what is still open, so the entry can be picked again', async () => {
    const t = setup();
    await t.panel.toggle();
    const device = t.selects()[1];
    if (device === undefined) throw new Error('no device dropdown');
    t.refuse('Speakers (Realtek(R) Audio)');
    await t.pick(device, 'Speakers (Realtek(R) Audio)');
    await flush();
    expect(device.value).toBe('Focusrite USB (Focusrite USB Audio)');
    expect(t.chosen).toHaveLength(1);
    await t.pick(device, 'Speakers (Realtek(R) Audio)');
    await flush();
    expect(t.chosen).toHaveLength(2);
  });

  it('applies a choice made while another is still opening, instead of dropping it', async () => {
    const t = setup();
    await t.panel.toggle();
    const [, device, , size] = t.selects();
    if (device === undefined || size === undefined) throw new Error('no dropdowns');
    t.holdChoose(true);
    await t.pick(device, 'Speakers (Realtek(R) Audio)');
    await t.pick(size, '441');
    expect(t.chosen).toHaveLength(1);
    t.holdChoose(false);
    t.release();
    await flush();
    await flush();
    expect(t.chosen.map((c) => [c.device, c.bufferSize])).toEqual([
      ['Speakers (Realtek(R) Audio)', 0],
      ['Speakers (Realtek(R) Audio)', 441],
    ]);
  });
});
