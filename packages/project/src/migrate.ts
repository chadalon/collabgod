// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Migrations from older format versions to newer ones.
 *
 * When the format changes, raise `PROJECT_VERSION` in `format.ts`, change the
 * writer and the checks in `load.ts` to the new shape, and add a migration here
 * that turns a document of the old version into one of the new. Each migration
 * goes exactly one version up and sets `version` itself; `loadProject` runs
 * them in order, so a file from any older version reaches the current one. Then
 * add the old version's example file to `test/files/` and describe the change
 * in `docs/project-format.md`.
 *
 * A migration works on the parsed JSON, never on the model, so it keeps working
 * however much the model changes later. It must be pure and must not drop what
 * a person made: anything it cannot express in the new version is a reason not
 * to change the format that way.
 */

/** Turns a parsed document of version `from` into one of version `from + 1`. */
export interface Migration {
  readonly from: number;
  readonly migrate: (file: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>;
}

type Plain = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is Plain =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `value` with `fields` set, if it is an object; anything else as it was, for the checks after to refuse. */
const withFields = (value: unknown, fields: Plain): unknown => (isObject(value) ? { ...value, ...fields } : value);

const mapList = (value: unknown, fn: (item: unknown) => unknown): unknown =>
  Array.isArray(value) ? value.map(fn) : value;

// ---------------------------------------------------------------------------
// 1 to 2: fade curves (#198)
// ---------------------------------------------------------------------------

/**
 * Version 2 gives each clip a curve for each fade. A version 1 fade was always a straight
 * line, which is curve 0. No operation wrote it and no member made it, so its revision and
 * author are empty, as for the default tempo. The same goes for every clip an undo or redo
 * would put back or compare, so those still match the clips they were made for, and every
 * entry of the history works exactly as it did.
 */
const LINEAR = { fadeInCurve: 0, fadeOutCurve: 0 } as const;
const UNWRITTEN = { fadeInCurve: '', fadeOutCurve: '' } as const;

/**
 * A clip's values with linear curves, put straight after its fade out, where the app writes them:
 * an undo entry saved again is then the same text as one the app made.
 */
function withCurves(values: unknown): unknown {
  if (!isObject(values)) return values;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    out[key] = value;
    if (key === 'fadeOut') Object.assign(out, LINEAR);
  }
  return { ...out, ...LINEAR };
}

/** A clip as the session holds it: values, revisions, authors. */
const clipV2 = (clip: unknown): unknown =>
  isObject(clip)
    ? { ...(withCurves(clip) as Plain), rev: withFields(clip['rev'], UNWRITTEN), by: withFields(clip['by'], UNWRITTEN) }
    : clip;

/** What an inverse that puts a clip back gives it besides its values. */
const restoreV2 = (restore: unknown): unknown =>
  isObject(restore)
    ? { ...restore, rev: withFields(restore['rev'], UNWRITTEN), by: withFields(restore['by'], UNWRITTEN) }
    : restore;

/**
 * An inverse in the undo or redo history, with every clip in it given linear fades. A split's
 * inverses also write the left part's fade out curve now: linear, unwritten, as it was.
 */
function changeV2(change: unknown): unknown {
  if (!isObject(change)) return change;
  switch (change['type']) {
    case 'batch':
      return { ...change, changes: mapList(change['changes'], changeV2) };
    case 'clip.add':
      return change['restore'] === undefined
        ? { ...change, clip: withCurves(change['clip']) }
        : { ...change, clip: withCurves(change['clip']), restore: restoreV2(change['restore']) };
    case 'clip.remove':
      return change['ifClip'] === undefined ? change : { ...change, ifClip: clipV2(change['ifClip']) };
    case 'track.add':
      return isObject(change['restore'])
        ? { ...change, restore: { ...change['restore'], clips: mapList(change['restore']['clips'], clipV2) } }
        : change;
    case 'track.remove':
      return isObject(change['ifUnchanged'])
        ? {
            ...change,
            ifUnchanged: { ...change['ifUnchanged'], clips: mapList(change['ifUnchanged']['clips'], clipV2) },
          }
        : change;
    case 'clip.unsplit':
    case 'clip.resplit':
      return {
        ...change,
        right: clipV2(change['right']),
        left: withFields(change['left'], { fadeOutCurve: 0 }),
        expect: withFields(change['expect'], { fadeOutCurve: '' }),
        restore: withFields(change['restore'], { fadeOutCurve: '' }),
        restoreBy: withFields(change['restoreBy'], { fadeOutCurve: '' }),
      };
    default:
      return change;
  }
}

const historyEntryV2 = (entry: unknown): unknown =>
  isObject(entry) ? { ...entry, inverse: changeV2(entry['inverse']) } : entry;

export const fadeCurves: Migration = {
  from: 1,
  migrate: (file) => {
    const history = file['history'];
    const migrated: Record<string, unknown> = { ...file, version: 2, clips: mapList(file['clips'], clipV2) };
    if (isObject(history)) {
      migrated['history'] = {
        ...history,
        undo: mapList(history['undo'], historyEntryV2),
        redo: mapList(history['redo'], historyEntryV2),
      };
    }
    return migrated;
  },
};

/** Every migration, oldest first. */
export const MIGRATIONS: readonly Migration[] = Object.freeze([fadeCurves]);
