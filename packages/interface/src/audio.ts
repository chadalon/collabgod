// SPDX-License-Identifier: GPL-3.0-or-later
//
// The audio settings panel (#27): driver type, output device, sample rate, block size and
// audio threads. Every change is sent to the app at once as a whole choice, which it opens
// and remembers; the app answers with what is open, and sends audioChanged when a device is
// unplugged or comes back. Plain DOM with native lists, which keep the web view's own
// keyboard use; app.css gives it Signal's look (#33).

import type {
  AudioChoice as AudioChoiceSchema,
  AudioDevices as AudioDevicesSchema,
  AudioStatus as AudioStatusSchema,
  Infer,
} from '@collabgod/bridge';

export type AudioChoice = Infer<typeof AudioChoiceSchema>;
export type AudioDevices = Infer<typeof AudioDevicesSchema>;
export type AudioStatus = Infer<typeof AudioStatusSchema>;

export interface Option<V> {
  value: V;
  label: string;
}

/** What each control offers and which entry is selected. */
export interface AudioForm {
  /** Rate and block size cannot be changed: the chosen device is unplugged, and the lists are the fallback's. */
  rateAndSizeLocked: boolean;
  types: Option<string>[];
  type: string;
  devices: Option<string>[];
  device: string;
  sampleRates: Option<number>[];
  sampleRate: number;
  bufferSizes: Option<number>[];
  bufferSize: number;
  audioThreads: Option<number>[];
  threads: number;
}

const blockMs = (samples: number, rate: number): string =>
  rate > 0 ? ` (${((1000 * samples) / rate).toFixed(1)} ms)` : '';

/**
 * The form for what the app listed. It shows what is remembered: in a fallback that is the
 * chosen type and device, marked unplugged, not the device playing in its place (the state line
 * says that). Rate and block size are locked then, since the device offering them is not there.
 */
export function audioForm(devices: AudioDevices): AudioForm {
  const { status } = devices;
  const chosen = status.chosen;
  const { type, device } = currentChoice(status);

  const types: Option<string>[] = devices.types.map((t) => ({ value: t.name, label: t.name }));
  if (type !== '' && !types.some((t) => t.value === type))
    types.push({ value: type, label: `${type} (not on this machine)` });

  const listed = devices.types.find((t) => t.name === type)?.devices ?? [];
  const deviceOptions: Option<string>[] = listed.map((d) => ({ value: d, label: d }));
  if (chosen.device !== '' && chosen.type === type && !listed.includes(chosen.device)) {
    deviceOptions.push({ value: chosen.device, label: `${chosen.device} (unplugged)` });
  }

  const rate = status.sampleRate;
  const sampleRates: Option<number>[] = [
    { value: 0, label: "Device's own" },
    ...status.sampleRates.map((r) => ({ value: r, label: `${r} Hz` })),
  ];
  // The app's default block, not the device's: 10 ms or more where the device offers it, or the
  // device's own if longer (#183). Some drivers offer only shorter sizes, hence "where possible".
  const bufferSizes: Option<number>[] = [
    { value: 0, label: 'Default (10 ms where possible)' },
    ...status.bufferSizes.map((b) => ({ value: b, label: `${b} samples${blockMs(b, rate)}` })),
  ];

  const audioThreads: Option<number>[] = [{ value: 0, label: 'Default (1 until #113)' }];
  for (let n = 1; n <= Math.max(1, status.cpus); n++)
    audioThreads.push({ value: n, label: n === 1 ? '1 (no worker threads)' : String(n) });

  return {
    rateAndSizeLocked: status.state === 'fallback',
    types,
    type,
    devices: deviceOptions,
    device,
    sampleRates,
    sampleRate: status.sampleRates.includes(chosen.sampleRate) ? chosen.sampleRate : 0,
    bufferSizes,
    bufferSize: status.bufferSizes.includes(chosen.bufferSize) ? chosen.bufferSize : 0,
    audioThreads,
    threads: chosen.audioThreads,
  };
}

/**
 * The choice to send when one control changes. A new type or device starts at its own rate and size.
 * A new type gets no device here: the panel picks one with `chooseType`, which names it.
 */
export function changeChoice(current: AudioChoice, field: keyof AudioChoice, value: string | number): AudioChoice {
  switch (field) {
    case 'type':
      return { ...current, type: String(value), device: '', sampleRate: 0, bufferSize: 0 };
    case 'device':
      return { ...current, device: String(value), sampleRate: 0, bufferSize: 0 };
    case 'sampleRate':
      return { ...current, sampleRate: Number(value) };
    case 'bufferSize':
      return { ...current, bufferSize: Math.trunc(Number(value)) };
    case 'audioThreads':
      return { ...current, audioThreads: Math.trunc(Number(value)) };
  }
}

/**
 * The choices to try, in order, when the person picks a driver type. Each names its device:
 * a choice with no device means "that type's default", which is remembered as such, so the app
 * would not notice the device being unplugged, and the person could not pick it by name, since
 * it would already look selected. The device open now comes first if the new type lists it
 * (Windows Audio to its exclusive mode, say), then the type's devices in the driver's order,
 * which puts its default first. The default can be a driver with no hardware behind it (an
 * ASIO driver for an interface that is not there), so the others must be tried too.
 */
export function typeCandidates(devices: AudioDevices, current: AudioChoice, type: string): AudioChoice[] {
  const base = changeChoice(current, 'type', type);
  const listed = devices.types.find((t) => t.name === type)?.devices ?? [];
  const open = devices.status.device;
  const names = listed.includes(open) ? [open, ...listed.filter((d) => d !== open)] : listed;
  // A type with no devices listed: only the app can say whether it opens anything.
  return names.length === 0 ? [base] : names.map((device) => ({ ...base, device }));
}

/**
 * Picks a driver type: tries its devices in turn until the app takes one. The app refuses a
 * device that will not open, keeping what was open before; that is when the next is tried.
 * A device it takes is remembered, even if it then falls back because the device stopped
 * (in use by another program, say): that is the person's choice now, and trying the next
 * device would replace it with one they did not pick. Returns the status of the device taken,
 * or of the last refusal.
 */
export async function chooseType(
  devices: AudioDevices,
  current: AudioChoice,
  type: string,
  choose: (choice: AudioChoice) => Promise<AudioStatus>,
): Promise<AudioStatus> {
  let status = devices.status;
  for (const candidate of typeCandidates(devices, current, type)) {
    status = await choose(candidate);
    const taken = status.chosen.type === type && status.chosen.device === candidate.device;
    if (taken) return status;
  }
  return status;
}

/**
 * The choice as the form shows it, which a change starts from. In a fallback it is the
 * remembered choice: built from the device playing in its place, a change of threads, say,
 * would save that device over the chosen one, which would then never come back. Otherwise it is
 * what is open (the device a type-only choice opened), with the person's rate, size and threads.
 */
export function currentChoice(status: AudioStatus): AudioChoice {
  if (status.state === 'fallback') return { ...status.chosen };
  return {
    type: status.type !== '' ? status.type : status.chosen.type,
    device: status.device !== '' ? status.device : status.chosen.device,
    sampleRate: status.chosen.sampleRate,
    bufferSize: status.chosen.bufferSize,
    audioThreads: status.chosen.audioThreads,
  };
}

/** The panel's line about what is open. */
export function stateLine(status: AudioStatus): string {
  if (status.state === 'none') return 'No output is open.';
  return (
    `${status.sampleRate} Hz, ${status.bufferSize} samples${blockMs(status.bufferSize, status.sampleRate)}, ` +
    `output latency ${status.outputLatencyMs.toFixed(1)} ms${status.state === 'fallback' ? ' (fallback)' : ''}`
  );
}

/** Whether what is open changed, so the device lists may have too. */
export function outputMoved(before: AudioStatus, after: AudioStatus): boolean {
  return before.state !== after.state || before.type !== after.type || before.device !== after.device;
}

/** One line for the diagnostics panel. `lateCallbacks` is the latest frame's, which is newer than the status's. */
export function formatAudio(status: AudioStatus | undefined, lateCallbacks: number | undefined): string {
  if (status === undefined) return 'Audio: not known yet';
  const late = lateCallbacks ?? status.lateCallbacks;
  const dropouts = status.deviceDropouts < 0 ? 'not counted by this device' : String(status.deviceDropouts);
  const counts = `late callbacks ${late} (timed by the app) · device dropouts ${dropouts}`;

  if (status.state === 'none') return `Audio: no output open. ${status.message} · ${counts}`;

  const line =
    `Audio: ${status.device} (${status.type}), ${status.sampleRate} Hz, ${status.bufferSize} samples` +
    `${blockMs(status.bufferSize, status.sampleRate)}, ${status.audioThreads} of ${status.cpus} CPUs for audio, ` +
    `${status.settled ? 'settled' : 'settling'} · ${counts}`;
  return status.message === '' ? line : `${line}\n  ${status.message}`;
}

/** What the panel needs from the app. */
export interface AudioBackend {
  list(): Promise<AudioDevices>;
  choose(choice: AudioChoice): Promise<AudioStatus>;
  report(text: string): void;
}

/** The panel itself. Shown and hidden by the shell; refreshes its lists whenever it is shown. */
type Field = keyof AudioChoice;

export class AudioPanel {
  private devices: AudioDevices | undefined;
  private busy = false;
  /** A choice made while another was still being opened, applied once that one has. */
  private queued: { field: Field; value: string } | undefined;
  private lines: { state: HTMLElement; message: HTMLElement } | undefined;
  /** The form's dropdowns, made once and changed in place: a dropdown that is replaced closes. */
  private readonly selects = new Map<Field, HTMLSelectElement>();
  /** What each dropdown shows, to change only those whose options or selection changed. */
  private readonly shown = new Map<Field, string>();

  constructor(
    private readonly root: HTMLElement,
    private readonly backend: AudioBackend,
  ) {}

  get hidden(): boolean {
    return this.root.hidden !== false;
  }

  async toggle(): Promise<void> {
    this.root.hidden = !this.hidden;
    if (!this.hidden) await this.refresh();
  }

  /** Lists the devices again and redraws what changed. */
  async refresh(): Promise<void> {
    try {
      this.devices = await this.backend.list();
      this.render();
    } catch (e) {
      this.backend.report(`audioDevices: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** The app says the output changed. While open, the lists are scanned again, since a device came or went. */
  statusChanged(status: AudioStatus): void {
    if (this.devices === undefined) return;
    // While the panel makes a change it may try several devices, and the app announces each
    // refusal on the way. The change itself shows where it ended, so a refusal it got past
    // (ASIO's default driver, when another one opens) does not flash up.
    if (this.busy) return;
    const before = this.devices.status;
    this.devices = { ...this.devices, status };
    if (this.hidden) return;
    // A device came or went only if what is open changed. Anything else (the engine settling, a
    // message) changes only the status lines.
    if (outputMoved(before, status)) void this.refresh();
    else this.updateLines(status);
  }

  private async change(field: Field, value: string): Promise<void> {
    if (this.devices === undefined) return;
    if (this.busy) {
      // Not dropped: the newest choice made while another is opening is applied after it.
      this.queued = { field, value };
      return;
    }
    this.busy = true;
    try {
      const current = currentChoice(this.devices.status);
      const status =
        field === 'type'
          ? await chooseType(this.devices, current, value, (c) => this.backend.choose(c))
          : await this.backend.choose(changeChoice(current, field, value));
      this.devices = { ...this.devices, status };
      // The answer has the new device's rates and block sizes: show them now, not after the
      // rescan, which on Windows covers five driver types and lands while the engine settles.
      this.render(field);
      await this.refresh();
    } catch (e) {
      this.backend.report(`chooseAudioOutput: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.busy = false;
    }
    const next = this.queued;
    this.queued = undefined;
    if (next !== undefined) await this.change(next.field, next.value);
  }

  /** The two status lines alone. */
  private updateLines(status: AudioStatus): void {
    if (this.lines === undefined) return;
    const { state, message } = this.lines;
    state.className = `state ${status.state}`;
    state.textContent = stateLine(status);
    message.className = 'message';
    message.textContent = status.message;
    message.hidden = status.message === '';
  }

  /** Makes the form, once. */
  private build(): void {
    const doc = this.root.ownerDocument;
    const row = (label: string, field: Field): HTMLElement => {
      const wrapper = doc.createElement('label');
      wrapper.textContent = label;
      const select = doc.createElement('select');
      select.addEventListener('change', () => void this.change(field, select.value));
      // A dropdown is not changed while it has focus (it may be open); it catches up here.
      select.addEventListener('blur', () => this.render());
      this.selects.set(field, select);
      wrapper.append(select);
      return wrapper;
    };

    const heading = doc.createElement('h2');
    heading.textContent = 'Audio output';
    const state = doc.createElement('p');
    const message = doc.createElement('p');
    this.lines = { state, message };
    const hint = doc.createElement('p');
    hint.className = 'hint';
    hint.textContent = 'Changes apply at once and are remembered. Ctrl+, (Cmd+, on a Mac) closes this.';

    this.root.replaceChildren(
      heading,
      row('Driver', 'type'),
      row('Output', 'device'),
      row('Sample rate', 'sampleRate'),
      row('Block size', 'bufferSize'),
      row('Audio threads', 'audioThreads'),
      state,
      message,
      hint,
    );
  }

  /**
   * Brings the form up to date, changing only the dropdowns whose options or selection changed.
   * One that has focus is left alone, since replacing an open dropdown's options closes it, unless
   * it is `changed`: the one just chosen from, whose dropdown has closed.
   */
  private render(changed?: Field): void {
    if (this.devices === undefined) return;
    if (this.selects.size === 0) this.build();
    const form = audioForm(this.devices);
    const doc = this.root.ownerDocument;

    const update = <V extends string | number>(
      field: Field,
      options: Option<V>[],
      selected: V,
      disabled = false,
    ): void => {
      const select = this.selects.get(field);
      if (select === undefined) return;
      const key = JSON.stringify([options, selected, disabled]);
      // The dropdown just chosen from is always redrawn: if the app refused, nothing it shows has
      // changed, yet the dropdown shows the refused entry, and picking it again would fire no change.
      if (this.shown.get(field) === key && field !== changed) return;
      if (doc.activeElement === select && field !== changed) return;
      this.shown.set(field, key);
      select.disabled = disabled;
      select.replaceChildren(
        ...options.map((o) => {
          const option = doc.createElement('option');
          option.value = String(o.value);
          option.textContent = o.label;
          option.selected = o.value === selected;
          return option;
        }),
      );
    };

    update('type', form.types, form.type);
    update('device', form.devices, form.device);
    update('sampleRate', form.sampleRates, form.sampleRate, form.rateAndSizeLocked);
    update('bufferSize', form.bufferSizes, form.bufferSize, form.rateAndSizeLocked);
    update('audioThreads', form.audioThreads, form.threads);
    this.updateLines(this.devices.status);
  }
}
