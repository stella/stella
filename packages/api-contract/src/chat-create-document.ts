import * as v from "valibot";

/**
 * What the model passes `create-document`: the file name and the body in
 * `@`-directives. `workspaceId` is intentionally not here: where a draft is
 * saved is the person's choice, not something the model passes.
 */
export const createDocumentInputSchema = v.strictObject({
  name: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(256),
    v.description("Document file name (without .docx extension)"),
  ),
  source: v.pipe(
    v.string(),
    v.minLength(1),
    v.description(
      "Document body written as `@`-directives (see tool description).",
    ),
  ),
});

export type CreateDocumentInput = v.InferOutput<
  typeof createDocumentInputSchema
>;

const DOWNLOAD_EXTENSION = ".docx";
const MAX_DOWNLOAD_FILENAME_LENGTH = 255;
const UNSAFE_DOWNLOAD_FILENAME_CHARACTERS = '"/\\<>\r\n\0|*?:';

/** The `.docx` name a draft is downloaded or saved under. */
export const buildCreateDocumentDownloadFileName = (name: string): string => {
  let sanitized = "";
  for (const character of name) {
    sanitized += UNSAFE_DOWNLOAD_FILENAME_CHARACTERS.includes(character)
      ? "_"
      : character;
  }
  sanitized = sanitized.split("..").join("__");
  let firstNonDot = 0;
  while (sanitized.at(firstNonDot) === ".") {
    firstNonDot += 1;
  }
  let lastNonDot = sanitized.length;
  while (lastNonDot > firstNonDot && sanitized.at(lastNonDot - 1) === ".") {
    lastNonDot -= 1;
  }
  const safeBase =
    `${firstNonDot > 0 ? "_" : ""}${sanitized.slice(
      firstNonDot,
      lastNonDot,
    )}${lastNonDot < sanitized.length ? "_" : ""}` || "document";
  return `${safeBase.slice(
    0,
    MAX_DOWNLOAD_FILENAME_LENGTH - DOWNLOAD_EXTENSION.length,
  )}${DOWNLOAD_EXTENSION}`;
};

// The check a cloud chat turn runs on a `create-document` draft before it
// answers: what the verifier model must answer, and the verification the
// draft's tool result carries for the chat, its history and every client.

export const DRAFT_FINDING_KINDS = [
  "party",
  "date",
  "amount",
  "defined_term",
  "signature_block",
  "missing_or_shortened_provision",
  "other",
] as const;

export const DRAFT_FINDING_FIXABILITY = {
  fixable: "fixable",
  needsUser: "needs_user",
} as const;

const FINDING_QUOTE_MAX_CHARS = 600;
const FINDING_PROBLEM_MAX_CHARS = 500;
const MAX_FINDINGS = 20;

const findingQuote = v.pipe(v.string(), v.maxLength(FINDING_QUOTE_MAX_CHARS));

const draftFindingSchema = v.strictObject({
  kind: v.picklist(DRAFT_FINDING_KINDS),
  fixability: v.picklist(Object.values(DRAFT_FINDING_FIXABILITY)),
  problem: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(FINDING_PROBLEM_MAX_CHARS),
  ),
  /** Verbatim from the sources; empty only when the sources are silent. */
  sourceQuote: findingQuote,
  /** Verbatim from the draft; empty only when the draft omits the point. */
  draftQuote: findingQuote,
});

export type DraftFinding = v.InferOutput<typeof draftFindingSchema>;

/** What the verifier model must answer, validated before anything uses it. */
export const draftVerifierOutputSchema = v.strictObject({
  findings: v.pipe(v.array(draftFindingSchema), v.maxLength(MAX_FINDINGS)),
});

export const DRAFT_VERIFICATION_STATUS = {
  notApplicable: "not_applicable",
  passed: "passed",
  revised: "revised",
  needsUser: "needs_user",
  failed: "failed",
} as const;

export const DRAFT_VERIFICATION_SKIP_REASONS = [
  // The turn read nothing the draft could be checked against.
  "no_sources",
  // The turn already spent its one verify-and-revise round.
  "round_used",
] as const;

export const DRAFT_VERIFICATION_FAILURE_REASONS = [
  "timeout",
  "model_error",
  "invalid_output",
] as const;

const findingList = v.pipe(
  v.array(draftFindingSchema),
  v.minLength(1),
  v.maxLength(MAX_FINDINGS),
);

/**
 * The verification a draft's tool result carries. `revised`: at least one
 * finding is fixable, so the model revises the draft once; `needs_user`:
 * every finding needs the user. Absent on a result the check has not run on
 * (a draft compiled before the check existed).
 */
export const draftVerificationSchema = v.variant("status", [
  v.strictObject({
    status: v.literal(DRAFT_VERIFICATION_STATUS.notApplicable),
    reason: v.picklist(DRAFT_VERIFICATION_SKIP_REASONS),
  }),
  v.strictObject({ status: v.literal(DRAFT_VERIFICATION_STATUS.passed) }),
  v.strictObject({
    status: v.literal(DRAFT_VERIFICATION_STATUS.revised),
    findings: findingList,
  }),
  v.strictObject({
    status: v.literal(DRAFT_VERIFICATION_STATUS.needsUser),
    findings: findingList,
  }),
  v.strictObject({
    status: v.literal(DRAFT_VERIFICATION_STATUS.failed),
    reason: v.picklist(DRAFT_VERIFICATION_FAILURE_REASONS),
  }),
]);

export type DraftVerification = v.InferOutput<typeof draftVerificationSchema>;

/** The key the verification rides under on a draft's tool output. */
export const DRAFT_VERIFICATION_OUTPUT_KEY = "verification";
