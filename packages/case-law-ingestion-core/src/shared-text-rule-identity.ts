// parser-output-unchanged: Rule identities and evidence schedule replay without changing the installed baseline's admitted text or refusals.
// parser-output-unchanged: Expands the persisted replay candidate evidence to cover encoded text layers.
import { panic } from "better-result";
import { decodeHTMLStrict } from "entities";
import { isStringObject } from "node:util/types";

import {
  containsPlainTextControlCharacter,
  DISALLOWED_PLAIN_TEXT_CONTROL_CHARACTERS,
  PLAIN_TEXT_CONTROL_CHARACTER_REASON,
} from "./plain-text-controls";
import manifest from "./shared-text-rule-versions.json";

export type SharedTextRuleId = keyof typeof manifest;
export const RTF_RESIDUE_RULE_ID = "rtf-residue" satisfies SharedTextRuleId;
export const PLAIN_TEXT_CONTROL_CHARACTER_RULE_VERSION = 2;
/** PostgreSQL text and JSONB cannot contain NUL. The other C0 controls can be stored. */
export const STORED_PLAIN_TEXT_CONTROL_CHARACTERS =
  DISALLOWED_PLAIN_TEXT_CONTROL_CHARACTERS.slice(1);

export const sharedTextRuleForPlainTextRefusal = (reason: string) =>
  reason === "rtf-syntax" || reason === PLAIN_TEXT_CONTROL_CHARACTER_REASON
    ? RTF_RESIDUE_RULE_ID
    : undefined;

export type SharedTextRuleVersionVector = Readonly<
  Partial<Record<SharedTextRuleId, number>>
>;
export type SharedTextRuleEvidence = "present" | "absent" | "unknown";
export type SharedTextRuleEvidenceVector = Readonly<
  Partial<Record<SharedTextRuleId, SharedTextRuleEvidence>>
>;
export type SharedTextRuleRefusal = {
  rule: SharedTextRuleId;
  version: number;
};

export const SHARED_TEXT_RULE_IDS = Object.freeze(
  Object.keys(manifest)
    .filter((rule): rule is SharedTextRuleId => Object.hasOwn(manifest, rule))
    .toSorted(),
);

const manifestVersionVector = (
  field: "baseline" | "version",
): SharedTextRuleVersionVector =>
  Object.freeze(
    Object.fromEntries(
      SHARED_TEXT_RULE_IDS.map((rule) => [rule, manifest[rule][field]]),
    ),
  );

export const SHARED_TEXT_RULE_BASELINE_VERSIONS =
  manifestVersionVector("baseline");
export const SHARED_TEXT_RULE_CURRENT_VERSIONS =
  manifestVersionVector("version");

/** Source keys from the replay declaration that the parser graph validates. */
export const sharedTextRuleConsumerKeys = (
  rule: SharedTextRuleId,
  version: number,
): readonly string[] => {
  const declaration = manifest[rule].replay
    .filter((entry) => entry.version <= version)
    .toSorted((left, right) => right.version - left.version)
    .at(0);
  if (declaration === undefined) {
    return panic(`Missing consumer declaration for shared text rule ${rule}`);
  }
  return declaration.sources;
};

/** The stored epoch must fit a signed PostgreSQL integer. */
export const SHARED_TEXT_RULE_MAX_EPOCH = 2_147_483_647;
export const SHARED_TEXT_RULE_BASELINE_EPOCH = 0;

export const sharedTextRuleVersion = (
  rule: SharedTextRuleId,
  versions: SharedTextRuleVersionVector | null,
): number => {
  const { baseline } = manifest[rule];
  const version = versions?.[rule] ?? baseline;
  if (!Number.isSafeInteger(version) || version < baseline) {
    return panic(
      `Invalid version for shared text rule ${rule}: ${String(version)}`,
    );
  }
  return version;
};

/**
 * The registry only advances individual versions, so any change to the
 * published vector increases this indexed epoch. Keep the vector as the
 * identity: two incomparable vectors can have the same sum.
 */
export const sharedTextRuleEpoch = (
  versions: SharedTextRuleVersionVector | null,
): number => {
  let epoch = SHARED_TEXT_RULE_BASELINE_EPOCH;
  for (const rule of SHARED_TEXT_RULE_IDS) {
    const delta =
      sharedTextRuleVersion(rule, versions) - manifest[rule].baseline;
    if (delta > SHARED_TEXT_RULE_MAX_EPOCH - epoch) {
      return panic("Shared text rule epoch exceeds its storage bound");
    }
    epoch += delta;
  }
  return epoch;
};

export const SHARED_TEXT_RULE_CURRENT_EPOCH = sharedTextRuleEpoch(
  SHARED_TEXT_RULE_CURRENT_VERSIONS,
);

export type SharedTextRuleWork = "current" | "replay" | "metadata-only";

export const classifySharedTextRuleIdentity = (
  storedVersions: SharedTextRuleVersionVector | null,
  evidence: SharedTextRuleEvidenceVector,
  targetVersions = SHARED_TEXT_RULE_CURRENT_VERSIONS,
): SharedTextRuleWork => {
  // A worker on an older deployment cannot safely supersede a newer vector.
  if (
    Object.keys(storedVersions ?? {}).some(
      (rule) => !Object.hasOwn(manifest, rule),
    )
  ) {
    return "current";
  }
  let work: SharedTextRuleWork = "current";
  for (const rule of SHARED_TEXT_RULE_IDS) {
    const stored = sharedTextRuleVersion(rule, storedVersions);
    const target = sharedTextRuleVersion(rule, targetVersions);
    if (stored > target) {
      return "current";
    }
    if (stored < target) {
      if (evidence[rule] !== "absent") {
        work = "replay";
      } else if (work === "current") {
        work = "metadata-only";
      }
    }
  }
  return work;
};

const RTF_TEXT_MARKER = /[\\{}]/u;
const MAX_RTF_EVIDENCE_ENTITY_DECODES = 8;

/** A necessary candidate predicate for RTF residue, never a rejection test. */
export const mayContainRtfResidue = (storedText: string): boolean => {
  let text = storedText;
  // A bounded scan may overselect a deeply encoded string. It cannot certify
  // absence if another normalization pass might introduce a marker.
  for (let pass = 0; pass < MAX_RTF_EVIDENCE_ENTITY_DECODES; pass += 1) {
    if (RTF_TEXT_MARKER.test(text) || containsPlainTextControlCharacter(text)) {
      return true;
    }
    if (!text.includes("&")) {
      return false;
    }
    const decoded = decodeHTMLStrict(text);
    if (decoded === text) {
      return false;
    }
    text = decoded;
  }
  return true;
};

type RuleEvidenceInput = {
  /** Complete only when the projection accounts for every rule input. */
  projection: "complete" | "incomplete";
  storedText: unknown;
  refusal?: SharedTextRuleRefusal;
};

export const rtfResidueEvidence = ({
  projection,
  storedText,
  refusal,
}: RuleEvidenceInput): SharedTextRuleEvidence => {
  if (refusal?.rule === RTF_RESIDUE_RULE_ID) {
    return "present";
  }

  let evidence: SharedTextRuleEvidence =
    projection === "complete" ? "absent" : "unknown";
  const pending = [storedText];
  const seen = new WeakSet<object>();
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "string" && mayContainRtfResidue(value)) {
      return "present";
    }
    if (isStringObject(value)) {
      // Deliberately use the intrinsic: a stored wrapper cannot override it.
      if (mayContainRtfResidue(String.prototype.valueOf.call(value))) {
        return "present";
      }
      continue;
    }
    if (typeof value !== "object" || value === null) {
      if (
        value !== undefined &&
        value !== null &&
        typeof value !== "string" &&
        typeof value !== "boolean" &&
        !(typeof value === "number" && Number.isFinite(value))
      ) {
        evidence = "unknown";
      }
      continue;
    }
    if (seen.has(value)) {
      continue;
    }
    seen.add(value);
    if (
      Array.isArray(value) ||
      Object.getPrototypeOf(value) === Object.prototype
    ) {
      // Stored JSON has neither cycles nor accessors. Scan field values only:
      // metadata field names never go through the plain-text rule.
      for (const entry of Object.values(value)) {
        pending.push(entry);
      }
    } else {
      evidence = "unknown";
    }
  }
  return evidence;
};

type SharedTextRuleEvidenceEvaluator = (
  input: RuleEvidenceInput,
) => SharedTextRuleEvidence;

const sharedTextRuleConditions = {
  [RTF_RESIDUE_RULE_ID]: rtfResidueEvidence,
} satisfies Record<SharedTextRuleId, SharedTextRuleEvidenceEvaluator | null>;

/** An explicit null declares that a rule requires the full population. */
export const captureSharedTextRuleEvidence = (
  input: RuleEvidenceInput,
): SharedTextRuleEvidenceVector => {
  const conditions: Record<
    SharedTextRuleId,
    SharedTextRuleEvidenceEvaluator | null
  > = sharedTextRuleConditions;
  return Object.fromEntries(
    SHARED_TEXT_RULE_IDS.map((rule) => [
      rule,
      conditions[rule]?.(input) ?? "unknown",
    ]),
  );
};
