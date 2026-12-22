import * as v from "valibot";

import type { SkillBlindTestErrorCode } from "@stll/api-contract/skill-blind-test";

import type { SafeId } from "@/api/lib/branded-types";
import {
  brandPersistedEntityId,
  brandPersistedEntityVersionId,
} from "@/api/lib/safe-id-boundaries";
import type { SkillFileText } from "@/api/lib/skill-blind-tests/comparison";

/** One prompt set; an answer is comparable only with one of its own version. */
export const BLIND_TEST_PROMPT_VERSION = 1;
export const BLIND_TEST_MODEL_TASK = "chat";
/** The action every call of a test is metered as. */
export const BLIND_TEST_USAGE_ACTION = "subagent";

/** Model steps the run with the skill may take. */
export const SKILL_ANSWER_MAX_STEPS = 12;
export const ANSWER_OUTPUT_TOKENS = 8000;
export const COMPARISON_OUTPUT_TOKENS = 16_000;
/** What one call may answer with on a model whose own limit is not known:
 *  sent as the request's limit, so no call takes more than is counted. */
export const UNLISTED_MODEL_OUTPUT_TOKENS = 16_000;
/** A call that leaves the model less than this to answer with is not made. */
export const MIN_OUTPUT_TOKENS = 1000;

/**
 * Tokens one test may set aside over all its calls and repeats. It holds for
 * an organization's own provider key too, which no usage balance bounds.
 */
export const BLIND_TEST_TOKEN_CEILING = 1_500_000;
/** Low on purpose: Czech and Polish take more tokens than English. */
const CHARS_PER_TOKEN = 3;
export const tokensForChars = (chars: number): number =>
  Math.ceil(chars / CHARS_PER_TOKEN);

/** Characters of a skill's files read when looking for the cause of a miss. */
export const SKILL_READING_CHARS = 300_000;

const storedDocumentEntries = {
  entityId: v.pipe(v.string(), v.transform(brandPersistedEntityId)),
  entityVersionId: v.pipe(
    v.string(),
    v.transform(brandPersistedEntityVersionId),
  ),
  /** Of the text the test used. */
  sha256: v.string(),
  name: v.string(),
  text: v.string(),
};

/** The documents of the packet, in the order the run sees them. */
export const storedPacketSchema = v.strictObject({
  documents: v.array(v.strictObject(storedDocumentEntries)),
});
export type StoredPacket = v.InferOutput<typeof storedPacketSchema>;

export const storedOutcomeSchema = v.strictObject({
  ...storedDocumentEntries,
  /** Where the skill repeats the outcome, for the author to judge. */
  skillPassage: v.nullable(
    v.strictObject({ path: v.string(), excerpt: v.string() }),
  ),
});
export type StoredOutcome = v.InferOutput<typeof storedOutcomeSchema>;

export const storedAnswerSchema = v.strictObject({
  text: v.string(),
  /** The skill's files the run opened; empty for the run without it. */
  filesOpened: v.array(v.string()),
});
export type StoredAnswer = v.InferOutput<typeof storedAnswerSchema>;

/** The skill as it stood when the test read it. */
export type FrozenSkill = {
  id: SafeId<"agentSkill">;
  name: string;
  description: string;
  /** Every text file, `SKILL.md` first. */
  files: SkillFileText[];
};

/**
 * All a run may know: numbered texts and the skill. A document's name, its
 * matter and the outcome have no place here, because a file name alone can
 * say how the case ended.
 */
export type BlindInput = {
  documents: readonly string[];
  skill: FrozenSkill | null;
};

/** Why a step ended without its result; `stopped` is the author's own doing. */
export type BlindStepEnd = SkillBlindTestErrorCode | "stopped";
