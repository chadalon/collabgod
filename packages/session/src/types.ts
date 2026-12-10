// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * The shapes of the session and of the operations that change it.
 *
 * Every editable field of every object has a revision: the id of the operation
 * that last wrote it. Revisions are what make an inverse safe to apply later:
 * an inverse only writes a field while that field still holds the revision the
 * original operation left (ADR-0004, `spikes/session-model` finding 2).
 *
 * Beside each revision is the member whose operation it was, and every track,
 * clip and member records who added it. That is who made what (SYN-9), and it
 * is part of the state like any value, so inverses restore it exactly
 * (ADR-0017).
 */

/** Identifies one operation. Opaque, and unique across the whole session. */
export type OpId = string;

/** A member's id. Opaque, made by the app, never by the relay (ADR-0006). */
export type MemberId = string;

/**
 * Which project a session is. Opaque, made at random by the app when the project
 * is created (at least 128 random bits), and fixed for the life of the session:
 * no operation changes it. A joiner gets it with the session, so every member's
 * copy has the same one (ADR-0017).
 */
export type ProjectId = string;

export type TrackId = string;
export type ClipId = string;

/** The revision of a field no operation has written yet, such as the default tempo. */
export const NO_REVISION: OpId = '';

/** For each field in `F`, the operation that last wrote it. */
export type Revisions<F extends string> = { readonly [K in F]: OpId };

/** The author of a field no operation has written yet. */
export const NO_AUTHOR: MemberId = '';

/**
 * For each field in `F`, the member whose operation last wrote it (SYN-9). Kept
 * beside the revisions, and restored with them by every inverse, so who made
 * what survives undo, rollback and a snapshot, with no log to look it up in.
 */
export type Authors<F extends string> = { readonly [K in F]: MemberId };

// ---------------------------------------------------------------------------
// The session
// ---------------------------------------------------------------------------

export interface TimeSignature {
  readonly numerator: number;
  readonly denominator: number;
}

/** One tempo and one time signature per project (DAW-5). */
export interface TimelineValues {
  /** Quarter notes per minute, whatever the time signature. */
  readonly tempo: number;
  readonly timeSignature: TimeSignature;
}

export type TimelineField = keyof TimelineValues;

export interface Timeline extends TimelineValues {
  readonly rev: Revisions<TimelineField>;
  readonly by: Authors<TimelineField>;
}

/**
 * What checks a member's secret, never the secret itself (ADR-0006). The install
 * keeps the secret; every copy of the project keeps this, so whoever hosts can
 * check a returning member.
 *
 * One scheme so far, `sha256`: `value` is the SHA-256 of the secret, 64 lowercase
 * hex digits. The secret must be at least 128 random bits, which is what makes an
 * unsalted hash safe to share. How a member proves the secret is #36's; it may add
 * a scheme (a public key, say), which is a new format version.
 */
export interface MemberVerifier {
  readonly scheme: 'sha256';
  readonly value: string;
}

/** A person in the project (ADR-0006). Members are marked as removed, never deleted. */
export interface NewMember {
  readonly id: MemberId;
  readonly name: string;
  /** `#rrggbb`, lowercase. */
  readonly colour: string;
  /** Fixed for the life of the member. */
  readonly verifier: MemberVerifier;
}

export interface MemberValues {
  readonly name: string;
  readonly colour: string;
  readonly removed: boolean;
}

export type MemberField = keyof MemberValues;

/** Who added an object: fixed for its life, and put back with it by every inverse. */
export interface Created {
  readonly createdBy: MemberId;
}

export interface Member extends MemberValues, Created {
  readonly id: MemberId;
  readonly verifier: MemberVerifier;
  readonly rev: Revisions<MemberField>;
  readonly by: Authors<MemberField>;
}

export interface TrackValues {
  readonly name: string;
  /**
   * Where the track sits in the track list. Tracks are ordered by this key, then
   * by id. See `position.ts`: a reorder writes one track's key and nothing else,
   * so it does not disturb a track someone else adds at the same time.
   */
  readonly position: string;
}

export type TrackField = keyof TrackValues;

export interface NewTrack extends TrackValues {
  readonly id: TrackId;
}

export interface Track extends NewTrack, Created {
  readonly rev: Revisions<TrackField>;
  readonly by: Authors<TrackField>;
}

/**
 * The audio a clip plays, by content (ADR-0008). Never a path: where the file
 * lives on a machine is that machine's business and stays on it.
 */
export interface SampleRef {
  /** SHA-256 of the file's bytes, 64 lowercase hex digits. The sample's identity. */
  readonly fileHash: string;
  /** SHA-256 of the decoded PCM audio, when the indexer could compute it. */
  readonly audioHash?: string;
  /** The file's name when the clip was made, for display and for suggestions. */
  readonly name: string;
}

export interface ClipValues {
  readonly trackId: TrackId;
  /** Position on the timeline, in ticks. */
  readonly start: number;
  /** Duration in ticks. Always more than zero. */
  readonly length: number;
  /**
   * Seconds into the file where the clip's audio starts. Seconds of the file,
   * not ticks, so a tempo change does not change which audio a clip starts on.
   */
  readonly offset: number;
  /** Clip gain in decibels. */
  readonly gain: number;
  /** Fade lengths in ticks. They may add up to more than the clip; see `effectiveFades`. */
  readonly fadeIn: number;
  readonly fadeOut: number;
  /**
   * The shape of each fade, from -1 to +1: 0 is a straight line, above 0 bows it up (louder
   * sooner on a fade in, held longer on a fade out), below 0 bows it down. `fadeGain` says
   * exactly what each value sounds like (#198).
   */
  readonly fadeInCurve: number;
  readonly fadeOutCurve: number;
}

export type ClipField = keyof ClipValues;

export interface NewClip extends ClipValues {
  readonly id: ClipId;
  /** Fixed for the life of the clip. A different sample is a different clip. */
  readonly sample: SampleRef;
}

export interface Clip extends NewClip, Created {
  readonly rev: Revisions<ClipField>;
  readonly by: Authors<ClipField>;
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

/**
 * A guarded write to some fields of one object. Only ever produced as an inverse.
 *
 * It applies only while every field in `set` was last written by the operation
 * named in `expect`, and when it applies each field gets back the revision in
 * `restore` and the author in `restoreBy`. All three must name exactly the
 * fields in `set`.
 */
export interface FieldPatch<V> {
  readonly set: Partial<V>;
  readonly expect: Partial<{ readonly [K in keyof V]: OpId }>;
  readonly restore: Partial<{ readonly [K in keyof V]: OpId }>;
  readonly restoreBy: Partial<{ readonly [K in keyof V]: MemberId }>;
}

/** What an inverse that puts an object back gives it, besides its values: exactly what it had. */
export interface Restore<F extends string> extends Created {
  readonly rev: Revisions<F>;
  readonly by: Authors<F>;
}

/** What a split writes to the clip that keeps the left part: it ends where the cut is, with no fade out. */
export type SplitField = 'length' | 'fadeOut' | 'fadeOutCurve';

/**
 * The two halves of a split, as its inverses carry them. `clip.unsplit` takes
 * the right part away and `clip.resplit` puts it back; each is the other's
 * inverse, and neither recomputes anything, so each undoes the other exactly.
 */
export interface SplitParts {
  /** The left part, which keeps the original clip's id. */
  readonly clipId: ClipId;
  /** The right part, exactly. */
  readonly right: Clip;
  /** The left part's length, fade out and fade out curve to write. */
  readonly left: { readonly length: number; readonly fadeOut: number; readonly fadeOutCurve: number };
  /** Applies only while those fields of the left part were last written by these operations. */
  readonly expect: Revisions<SplitField>;
  /** The revisions they get back. */
  readonly restore: Revisions<SplitField>;
  /** The authors they get back. */
  readonly restoreBy: Authors<SplitField>;
}

/**
 * Every way the session can change. An operation carries one of these.
 *
 * Direct edits (add, remove, rename, move, trim, gain, fade and so on) are what
 * a person does, and they are unconditional: of two edits to the same field, the
 * later one in the shared order wins. The forms with `restore`,
 * `ifUnchanged` or `ifClip`, and the `*.patch`, `clip.unsplit`, `clip.resplit`
 * and `member.unadd` types, are inverses. They are guarded by revisions, so an
 * inverse applied late never overwrites something another person changed in the
 * meantime.
 *
 * A `batch` makes several of them one operation, and so one undo step (ADR-0025).
 */
export type Change = SingleChange | Batch;

/**
 * Several changes made as one operation, in order, all or nothing: if one of them has no
 * effect, none has, and the session is exactly as it was. Its inverse is a batch of its
 * parts' inverses in reverse order, so an undo of it, too, applies whole or not at all
 * (ADR-0025). A batch never holds a batch, or a change to a member's place in the session
 * (`member.add`, `member.unadd`), which is never undone with other edits (ADR-0006).
 */
export interface Batch {
  readonly type: 'batch';
  readonly changes: readonly BatchPart[];
}

/** What a batch may hold. */
export type BatchPart = Exclude<SingleChange, { readonly type: 'member.add' | 'member.unadd' }>;

/** Every change but a batch. */
export type SingleChange =
  // Timeline
  | { readonly type: 'tempo.set'; readonly tempo: number }
  | { readonly type: 'timeSignature.set'; readonly timeSignature: TimeSignature }
  | ({ readonly type: 'timeline.patch' } & FieldPatch<TimelineValues>)
  // Members
  | {
      readonly type: 'member.add';
      readonly member: NewMember;
      /** Present when this puts back a member that `member.unadd` took out. */
      readonly restore?: { readonly removed: boolean } & Restore<MemberField>;
    }
  | { readonly type: 'member.rename'; readonly memberId: MemberId; readonly name: string }
  | { readonly type: 'member.recolour'; readonly memberId: MemberId; readonly colour: string }
  /** Marks the member as removed. Their old edits keep naming them. */
  | { readonly type: 'member.remove'; readonly memberId: MemberId }
  | ({ readonly type: 'member.patch'; readonly memberId: MemberId } & FieldPatch<MemberValues>)
  /**
   * The inverse of `member.add`, so an unconfirmed add can be rolled back. Applies
   * only while the member is exactly as added. Not something a person does: members
   * are never deleted (ADR-0006).
   */
  | { readonly type: 'member.unadd'; readonly memberId: MemberId; readonly ifMember: Member }
  // Tracks
  | {
      readonly type: 'track.add';
      readonly track: NewTrack;
      /** Present when this puts back a removed track: its revisions, authors and the clips it held. */
      readonly restore?: { readonly clips: readonly Clip[] } & Restore<TrackField>;
    }
  | {
      readonly type: 'track.remove';
      readonly trackId: TrackId;
      /** Present on an inverse: the track and its clips must be exactly these. */
      readonly ifUnchanged?: { readonly track: Track; readonly clips: readonly Clip[] };
    }
  | { readonly type: 'track.rename'; readonly trackId: TrackId; readonly name: string }
  /** Reorder: give the track a new position key. See `trackPositionAt`. */
  | { readonly type: 'track.move'; readonly trackId: TrackId; readonly position: string }
  | ({ readonly type: 'track.patch'; readonly trackId: TrackId } & FieldPatch<TrackValues>)
  // Clips
  | {
      readonly type: 'clip.add';
      readonly clip: NewClip;
      /** Present when this puts back a removed clip. */
      readonly restore?: Restore<ClipField>;
    }
  | {
      readonly type: 'clip.remove';
      readonly clipId: ClipId;
      /** Present on an inverse: the clip must be exactly this. */
      readonly ifClip?: Clip;
    }
  /** Move to another place, on the same track or another one. */
  | { readonly type: 'clip.move'; readonly clipId: ClipId; readonly trackId: TrackId; readonly start: number }
  /**
   * Move one edge of a clip, or both, to a point in its audio: `from` and `to`
   * are seconds into the clip's file, where the clip should start and end.
   * Give either or both; an edge not given stays where it is. `fileTimeAt`
   * turns the tick where a person dropped an edge into such a point.
   *
   * Tying edges to the audio keeps a trim's meaning whatever happened first:
   * after someone moves the clip, the edge still lands on the same sound; of
   * two trims to the same edge at once, the later one wins; trims to opposite
   * edges are independent. The model turns each point into a whole tick through
   * where the clip's audio sits now, and works out the new `offset` from that
   * whole tick, so the audio never moves.
   */
  | {
      readonly type: 'clip.trim';
      readonly clipId: ClipId;
      readonly from?: number;
      readonly to?: number;
    }
  /**
   * Cut a clip in two, `at` ticks from its start. The clip keeps the left part
   * and its fade-in; the right part becomes `newClipId` and takes the fade-out.
   * Each fade keeps its curve; the two new edges have no fade, and a linear curve.
   * `at` counts from the clip's start, so a split still cuts the same audio if
   * someone moved the clip in the meantime.
   */
  | { readonly type: 'clip.split'; readonly clipId: ClipId; readonly newClipId: ClipId; readonly at: number }
  /** The inverse of a split: remove the right part, which must be exactly `right`, and give the left part back its length. */
  | ({ readonly type: 'clip.unsplit' } & SplitParts)
  /** The inverse of an unsplit: put the right part back exactly and shorten the left part again. */
  | ({ readonly type: 'clip.resplit' } & SplitParts)
  | { readonly type: 'clip.gain'; readonly clipId: ClipId; readonly gain: number }
  /**
   * Set a clip's fade lengths and curves: any of the four, at least one. A field not given stays
   * as it is, so bending a curve leaves the lengths, and someone else's change to them, alone.
   * Of those given, only the fields whose value changes are written.
   */
  | {
      readonly type: 'clip.fade';
      readonly clipId: ClipId;
      readonly fadeIn?: number;
      readonly fadeOut?: number;
      readonly fadeInCurve?: number;
      readonly fadeOutCurve?: number;
    }
  | ({ readonly type: 'clip.patch'; readonly clipId: ClipId } & FieldPatch<ClipValues>);

export type ChangeType = Change['type'];

/** One edit, as it goes into the shared order. */
export interface Operation {
  /** Lets a resent operation be recognised. Unique across the session. */
  readonly id: OpId;
  /** The member who made it. The relay stamps this from the connection it has checked (ADR-0006). */
  readonly author: MemberId;
  readonly change: Change;
}

/** Why an operation had no effect. None of these is an error: the state is unchanged and valid. */
export type RejectReason =
  /** Malformed: a wrong type, a value out of range, a path where a name belongs. */
  | 'invalid'
  /** Adds something whose id is already taken. */
  | 'id-exists'
  /** The track, clip or member it edits is gone. */
  | 'target-missing'
  /** The track a clip would go to is gone. */
  | 'track-missing'
  /** The value no longer fits the target, such as a split point past a clip someone shortened. */
  | 'out-of-range'
  /** An inverse whose target someone else has written since. */
  | 'guard-failed'
  /** The state already is what the operation asks for. */
  | 'no-change';

export type ApplyResult =
  | {
      readonly applied: true;
      /** The guarded change that takes the session back to exactly where it was. */
      readonly inverse: Change;
    }
  | { readonly applied: false; readonly reason: RejectReason };
