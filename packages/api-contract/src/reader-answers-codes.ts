import { ACTION_ADMISSION_CODES } from "./action-admission";
import {
  CHAT_TURN_FAILURE_CODES,
  CHAT_TURN_INTERRUPTION_REASONS,
} from "./chat-turn-errors";

export const READER_ANSWER_ERROR_CODES = [
  ...CHAT_TURN_FAILURE_CODES,
  ...CHAT_TURN_INTERRUPTION_REASONS,
  ...Object.values(ACTION_ADMISSION_CODES),
] as const;
export type ReaderAnswerErrorCode = (typeof READER_ANSWER_ERROR_CODES)[number];

/** A selection whose offsets or quote do not match the anchored reader text. */
export const READER_ANSWER_ANCHOR_MISMATCH_CODE =
  "reader_answer_anchor_mismatch";
