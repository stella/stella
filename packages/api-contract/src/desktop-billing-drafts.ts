import { Result } from "better-result";
import * as v from "valibot";

import { apiDateSchema } from "./api-date";
import { BILLING_CODE_TYPES, TIME_ENTRY_ACTIVITY_GROUPS } from "./billing";
import {
  DESKTOP_TIME_ENTRY_CODE_MAX_LENGTH,
  DESKTOP_TIME_ENTRY_NARRATIVE_MAX_LENGTH,
} from "./desktop-time-entries";
import { uuidSchema } from "./uuid";

export const DESKTOP_BILLING_DRAFT_LIMITS = {
  entries: 20,
  identifierLength: 128,
  matterIdLength: 36,
  dateLength: 10,
  durationMinutes: 1440,
  flags: 20,
  operations: 20,
  splitParts: 20,
  steerLength: 2000,
  narrativeLength: 4000,
  evidenceItems: 20,
  nameLength: 512,
  guidelines: 20,
  codeLength: DESKTOP_TIME_ENTRY_CODE_MAX_LENGTH,
  matchedEarlierEntries: 20,
  languageLength: 35,
  codeNames: 200,
  codeNameLength: 256,
} as const;

const identifierSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(DESKTOP_BILLING_DRAFT_LIMITS.identifierLength),
);
const matterIdSchema = uuidSchema;
const dateSchema = v.pipe(
  apiDateSchema,
  v.maxLength(DESKTOP_BILLING_DRAFT_LIMITS.dateLength),
);
const steeringTextSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(DESKTOP_BILLING_DRAFT_LIMITS.steerLength),
  v.regex(/^[\P{Cc}\n\t]*$/u),
);
const nameSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(DESKTOP_BILLING_DRAFT_LIMITS.nameLength),
);
const narrativeSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(DESKTOP_BILLING_DRAFT_LIMITS.narrativeLength),
);
/** A BCP 47 language tag such as `cs` or `en-GB`. */
const languageTagSchema = v.pipe(
  v.string(),
  v.maxLength(DESKTOP_BILLING_DRAFT_LIMITS.languageLength),
  v.regex(/^[A-Za-z]{2,3}(?:-[A-Za-z\d]{1,8})*$/u),
);
const durationSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(1),
  v.maxValue(DESKTOP_BILLING_DRAFT_LIMITS.durationMinutes),
);

/** Canonicalize a hostname, including IDNs, IPs, and an optional DNS root dot. */
export const normalizeBrowserHost = (value: string): string | null => {
  const input = value.trim();
  const host = input.endsWith(".") ? input.slice(0, -1) : input;
  if (
    host.endsWith(".") ||
    !/^(?:[\p{L}\p{M}\p{N}._-]+|\[[\da-f:.]+\])$/iu.test(host)
  ) {
    return null;
  }
  const parsed = Result.try(() => new URL(`https://${host}/`).hostname);
  return parsed.isOk() && parsed.value.length <= 253 ? parsed.value : null;
};

export const isBrowserHost = (value: string): boolean =>
  normalizeBrowserHost(value) === value;

export const desktopBillingDraftEvidenceSchema = v.strictObject({
  browserHosts: v.optional(
    v.pipe(
      v.array(v.pipe(v.string(), v.check(isBrowserHost))),
      v.maxLength(DESKTOP_BILLING_DRAFT_LIMITS.evidenceItems),
    ),
  ),
  documentNames: v.pipe(
    v.array(nameSchema),
    v.maxLength(DESKTOP_BILLING_DRAFT_LIMITS.evidenceItems),
  ),
  windowTitles: v.pipe(
    v.array(nameSchema),
    v.maxLength(DESKTOP_BILLING_DRAFT_LIMITS.evidenceItems),
  ),
});

export const desktopBillingDraftEntrySchema = v.strictObject({
  entryId: identifierSchema,
  matterId: matterIdSchema,
  date: dateSchema,
  timezone: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  durationMinutes: durationSchema,
  appNames: v.pipe(v.array(nameSchema), v.maxLength(20)),
  evidence: v.optional(desktopBillingDraftEvidenceSchema),
});

const createBillingDraftResponseSchemas = (profile: "canonical" | "model") => {
  const identifier = profile === "canonical" ? identifierSchema : v.string();
  const matterId =
    profile === "canonical"
      ? matterIdSchema
      : v.pipe(
          v.string(),
          v.maxLength(DESKTOP_BILLING_DRAFT_LIMITS.matterIdLength),
        );
  const name = profile === "canonical" ? nameSchema : v.string();
  const narrative = profile === "canonical" ? narrativeSchema : v.string();
  const duration = profile === "canonical" ? durationSchema : v.number();
  const language = profile === "canonical" ? languageTagSchema : v.string();
  const codeSchema =
    profile === "canonical"
      ? v.pipe(
          v.string(),
          v.minLength(1),
          v.maxLength(DESKTOP_BILLING_DRAFT_LIMITS.codeLength),
        )
      : v.string();
  const targetMatterNameSchema =
    profile === "canonical"
      ? v.pipe(v.string(), v.maxLength(DESKTOP_BILLING_DRAFT_LIMITS.nameLength))
      : v.string();
  const array = <Schema extends v.GenericSchema>(
    schema: Schema,
    { min, max }: { min?: number; max: number },
  ) => {
    if (profile === "model") {
      return v.array(schema);
    }
    if (min === undefined) {
      return v.pipe(v.array(schema), v.maxLength(max));
    }
    return v.pipe(v.array(schema), v.minLength(min), v.maxLength(max));
  };
  const desktopBillingDraftClassificationSchema = v.union([
    v.strictObject({
      type: v.literal("ledes"),
      taskCode: codeSchema,
      activityCode: codeSchema,
    }),
    v.strictObject({
      type: v.literal("activity_group"),
      activityGroup: v.picklist(TIME_ENTRY_ACTIVITY_GROUPS),
    }),
  ]);

  const desktopBillingDraftRuleRefSchema = v.strictObject({
    fileId: identifier,
    fileName: name,
    section: name,
  });

  const desktopBillingDraftFlagSchema = v.strictObject({
    text: narrative,
    ruleRef: desktopBillingDraftRuleRefSchema,
    fix: v.optional(v.literal("split")),
  });

  const splitPartSchema = v.strictObject({
    durationMinutes: duration,
    narrative,
    classification: desktopBillingDraftClassificationSchema,
    billable: v.boolean(),
  });

  const desktopBillingDraftOperationSchema = v.union([
    v.strictObject({ type: v.literal("rewrite"), narrative }),
    v.strictObject({
      type: v.literal("change_classification"),
      classification: desktopBillingDraftClassificationSchema,
    }),
    v.strictObject({ type: v.literal("set_billable"), billable: v.boolean() }),
    v.strictObject({
      type: v.literal("split"),
      parts: array(splitPartSchema, {
        min: 2,
        max: DESKTOP_BILLING_DRAFT_LIMITS.splitParts,
      }),
    }),
    v.strictObject({
      type: v.literal("merge"),
      entryIds: array(identifier, {
        min: 2,
        max: DESKTOP_BILLING_DRAFT_LIMITS.entries,
      }),
      narrative,
      classification: desktopBillingDraftClassificationSchema,
      billable: v.boolean(),
    }),
    v.strictObject({
      type: v.literal("move"),
      targetMatterId: matterId,
      targetMatterName: targetMatterNameSchema,
      durationMinutes: duration,
      narrative,
      classification: desktopBillingDraftClassificationSchema,
      billable: v.boolean(),
    }),
  ]);

  const desktopBillingDraftSchema = v.strictObject({
    entryId: identifier,
    narrative,
    /** The language the narrative is written in. */
    narrativeLanguage: language,
    classification: desktopBillingDraftClassificationSchema,
    flags: array(desktopBillingDraftFlagSchema, {
      max: DESKTOP_BILLING_DRAFT_LIMITS.flags,
    }),
    matchedEarlierEntryIds: array(identifier, {
      max: DESKTOP_BILLING_DRAFT_LIMITS.matchedEarlierEntries,
    }),
    operations: array(desktopBillingDraftOperationSchema, {
      max: DESKTOP_BILLING_DRAFT_LIMITS.operations,
    }),
  });

  const guidedResponseEntries = {
    drafts: array(desktopBillingDraftSchema, {
      min: 1,
      max: DESKTOP_BILLING_DRAFT_LIMITS.entries,
    }),
    checkedGuidelines: array(
      v.strictObject({ fileId: identifier, fileName: name }),
      { max: DESKTOP_BILLING_DRAFT_LIMITS.guidelines },
    ),
  };

  // A description only: no classification, guideline flags or operations.
  const desktopBillingPlainDraftSchema = v.strictObject({
    entryId: identifier,
    narrative,
    /** The language the narrative is written in. */
    narrativeLanguage: language,
    matchedEarlierEntryIds: array(identifier, {
      max: DESKTOP_BILLING_DRAFT_LIMITS.matchedEarlierEntries,
    }),
  });

  const plainResponseEntries = {
    drafts: array(desktopBillingPlainDraftSchema, {
      min: 1,
      max: DESKTOP_BILLING_DRAFT_LIMITS.entries,
    }),
  };

  return {
    desktopBillingDraftClassificationSchema,
    desktopBillingDraftRuleRefSchema,
    desktopBillingDraftFlagSchema,
    desktopBillingDraftOperationSchema,
    desktopBillingDraftSchema,
    guidedResponseEntries,
    plainResponseEntries,
  };
};

const canonicalBillingDraftSchemas =
  createBillingDraftResponseSchemas("canonical");
const modelBillingDraftSchemas = createBillingDraftResponseSchemas("model");

export const {
  desktopBillingDraftClassificationSchema,
  desktopBillingDraftRuleRefSchema,
  desktopBillingDraftFlagSchema,
  desktopBillingDraftOperationSchema,
  desktopBillingDraftSchema,
} = canonicalBillingDraftSchemas;

/** Drafts checked against the organization's bound billing guideline files,
 * with billing classifications, guideline flags and reviewable operations. */
export const desktopBillingGuidedDraftResponseSchema = v.strictObject({
  mode: v.literal("guided"),
  ...canonicalBillingDraftSchemas.guidedResponseEntries,
});

/** Descriptions drafted without guideline files: no classification, flags,
 * operations or checked guidelines exist in this shape. */
export const desktopBillingPlainDraftResponseSchema = v.strictObject({
  mode: v.literal("plain"),
  ...canonicalBillingDraftSchemas.plainResponseEntries,
});

// A union, not a variant: native response validation reads `anyOf` and
// refuses `oneOf`. The `mode` literal still discriminates both branches.
export const desktopBillingDraftResponseSchema = v.union([
  desktopBillingGuidedDraftResponseSchema,
  desktopBillingPlainDraftResponseSchema,
]);

/** The `mode` a draft result names, derived from both branches. */
export const desktopBillingDraftModeSchema = v.picklist([
  desktopBillingGuidedDraftResponseSchema.entries.mode.literal,
  desktopBillingPlainDraftResponseSchema.entries.mode.literal,
]);

/** Compact model grammar; every generated result must pass the canonical
 * schema once the server names its mode. */
export const desktopBillingDraftModelResponseSchema = v.strictObject(
  modelBillingDraftSchemas.guidedResponseEntries,
);

/** Compact model grammar for plain descriptions. */
export const desktopBillingPlainDraftModelResponseSchema = v.strictObject(
  modelBillingDraftSchemas.plainResponseEntries,
);

/** The caller's own earlier entries a draft cites, so the review can show
 * what "consistent with" refers to without a second request. */
export const desktopBillingDraftEarlierEntrySchema = v.strictObject({
  id: identifierSchema,
  dateWorked: dateSchema,
  durationMinutes: durationSchema,
  narrative: v.pipe(
    v.string(),
    v.maxLength(DESKTOP_TIME_ENTRY_NARRATIVE_MAX_LENGTH),
  ),
});

/** The name a matter's own billing code list gives a code the drafts use. */
export const desktopBillingDraftCodeNameSchema = v.strictObject({
  matterId: matterIdSchema,
  type: v.picklist(BILLING_CODE_TYPES),
  code: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(DESKTOP_BILLING_DRAFT_LIMITS.codeLength),
  ),
  name: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(DESKTOP_BILLING_DRAFT_LIMITS.codeNameLength),
  ),
});

/** What the endpoint returns: the model's result, which a steering request
 * sends back unchanged as `previousResult`, the cited earlier entries, and
 * the names the matters' billing code lists give the codes the drafts use. */
export const desktopBillingDraftReviewSchema = v.strictObject({
  result: desktopBillingDraftResponseSchema,
  codeNames: v.pipe(
    v.array(desktopBillingDraftCodeNameSchema),
    v.maxLength(DESKTOP_BILLING_DRAFT_LIMITS.codeNames),
  ),
  earlierEntries: v.pipe(
    v.array(desktopBillingDraftEarlierEntrySchema),
    v.maxLength(
      DESKTOP_BILLING_DRAFT_LIMITS.entries *
        DESKTOP_BILLING_DRAFT_LIMITS.matchedEarlierEntries,
    ),
  ),
});

export const desktopBillingDraftRequestSchema = v.pipe(
  v.strictObject({
    entries: v.pipe(
      v.array(desktopBillingDraftEntrySchema),
      v.minLength(1),
      v.maxLength(DESKTOP_BILLING_DRAFT_LIMITS.entries),
      v.check(
        (entries) =>
          new Set(entries.map(({ entryId }) => entryId)).size ===
          entries.length,
        "Selected entry identifiers must be unique",
      ),
    ),
    steer: v.optional(steeringTextSchema),
    previousResult: v.optional(desktopBillingDraftResponseSchema),
  }),
  v.check(
    (request) =>
      request.previousResult === undefined || request.steer !== undefined,
    "Previous drafts require a steering instruction",
  ),
);

/** Opaque server revision of the caller's own settings; `null` before the
 * first write. */
const billingDraftSettingsRevisionSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(64),
);

/** A withdrawal carries no revision, so it applies whatever the caller last
 * read. A grant or a preference change applies only to the revision it was
 * made on. */
/** The one settings change a member can always make. */
export const desktopBillingDraftWithdrawalSchema = v.strictObject({
  type: v.literal("withdraw_consent"),
});

export const desktopBillingDraftSettingsRequestSchema = v.variant("type", [
  desktopBillingDraftWithdrawalSchema,
  v.strictObject({
    type: v.literal("grant_consent"),
    revision: v.nullable(billingDraftSettingsRevisionSchema),
  }),
  v.strictObject({
    type: v.literal("set_preference"),
    revision: v.nullable(billingDraftSettingsRevisionSchema),
    preference: v.nullable(steeringTextSchema),
  }),
]);

/** What drafting the caller gets: `off` while the organization has AI
 * billing drafts switched off, `plain` descriptions while no firm guideline
 * file is bound, `guided` drafts checked against the bound files. */
export const desktopBillingDraftEffectiveModeSchema = v.picklist([
  "off",
  "plain",
  "guided",
]);

/** Refusal codes a client branches on instead of reading messages. */
export const DESKTOP_BILLING_DRAFT_REFUSAL_CODE = {
  organizationOff: "billing_drafts_off",
  consentRequired: "billing_draft_consent_required",
  /** The firm guideline binding changed while the request was prepared. */
  modeChanged: "billing_draft_mode_changed",
  /** A bound guideline file is past what the drafting prompt may carry. */
  contextTooLarge: "billing_draft_context_too_large",
  /** The caller may not create time entries, so no draft can become one. */
  timeEntryNotPermitted: "billing_draft_time_entry_not_permitted",
  /** A selected matter is not one the caller can record time on. */
  matterUnavailable: "billing_draft_matter_unavailable",
} as const;

export const desktopBillingDraftSettingsResponseSchema = v.strictObject({
  revision: v.nullable(billingDraftSettingsRevisionSchema),
  effectiveMode: desktopBillingDraftEffectiveModeSchema,
  consent: v.picklist(["granted", "revoked"]),
  preference: v.nullable(
    v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(DESKTOP_BILLING_DRAFT_LIMITS.steerLength),
    ),
  ),
});

/** Every write leaves the caller's row in place, so its answer always names
 * a revision. */
export const desktopBillingDraftSettingsUpdateResponseSchema = v.strictObject({
  ...desktopBillingDraftSettingsResponseSchema.entries,
  revision: billingDraftSettingsRevisionSchema,
});

export type DesktopBillingDraftRequest = v.InferOutput<
  typeof desktopBillingDraftRequestSchema
>;
export type DesktopBillingDraftResponse = v.InferOutput<
  typeof desktopBillingDraftResponseSchema
>;
export type DesktopBillingDraftMode = v.InferOutput<
  typeof desktopBillingDraftModeSchema
>;
export type DesktopBillingGuidedDraftResponse = v.InferOutput<
  typeof desktopBillingGuidedDraftResponseSchema
>;
export type DesktopBillingPlainDraftResponse = v.InferOutput<
  typeof desktopBillingPlainDraftResponseSchema
>;
export type DesktopBillingDraftReview = v.InferOutput<
  typeof desktopBillingDraftReviewSchema
>;
export type DesktopBillingDraft = v.InferOutput<
  typeof desktopBillingDraftSchema
>;
export type DesktopBillingDraftOperation = v.InferOutput<
  typeof desktopBillingDraftOperationSchema
>;
export type DesktopBillingDraftClassification = v.InferOutput<
  typeof desktopBillingDraftClassificationSchema
>;
export type DesktopBillingDraftEffectiveMode = v.InferOutput<
  typeof desktopBillingDraftEffectiveModeSchema
>;
export type DesktopBillingDraftSettingsRequest = v.InferOutput<
  typeof desktopBillingDraftSettingsRequestSchema
>;
export type DesktopBillingDraftSettingsResponse = v.InferOutput<
  typeof desktopBillingDraftSettingsResponseSchema
>;
export type DesktopBillingDraftCodeName = v.InferOutput<
  typeof desktopBillingDraftCodeNameSchema
>;
