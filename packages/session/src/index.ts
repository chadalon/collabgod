// SPDX-License-Identifier: GPL-3.0-or-later

export * from './types';
export {
  DEFAULT_TEMPO,
  DEFAULT_TIME_SIGNATURE,
  effectiveFades,
  FADE_CURVE_OCTAVES,
  fadeExponent,
  fadeGain,
  fileTimeAt,
  isColour,
  isFadeCurve,
  isHash,
  isMemberName,
  isSampleName,
  isSampleRef,
  isTrackName,
  MAX_BATCH_CHANGES,
  MAX_CLIP_GAIN_DB,
  MAX_FADE_CURVE,
  MAX_ID_LENGTH,
  MAX_MEMBER_NAME_LENGTH,
  MAX_SAMPLE_NAME_LENGTH,
  MAX_TEMPO,
  MAX_TIME_SIGNATURE_NUMERATOR,
  MAX_TRACK_NAME_LENGTH,
  MIN_CLIP_GAIN_DB,
  MIN_FADE_CURVE,
  MIN_TEMPO,
  TICKS_PER_QUARTER,
  TIME_SIGNATURE_DENOMINATORS,
  secondsToTicks,
  ticksToSeconds,
} from './values';
export { isPosition, MAX_POSITION_LENGTH, positionBetween, trackPositionAt } from './position';
export { canonical, sameClip, Session, type SessionSnapshot, type SessionView } from './session';
export {
  type HistoryEntry,
  opIdSource,
  type ReceiveResult,
  Replica,
  type ReplicaOptions,
  type Sequenced,
  Sequencer,
  type SubmitResult,
  type UndoHistory,
  type UndoResult,
} from './replica';
