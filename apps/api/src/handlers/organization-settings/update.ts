import { panic, Result } from "better-result";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { InferSelectModel } from "drizzle-orm";
import * as v from "valibot";

import { apiDateSchema } from "@stll/api-contract/api-date";
import { isValidTimeMinimumUnit } from "@stll/api-contract/billing";
import { RELEASED_CITATION_STYLE_IDS } from "@stll/api-contract/citation-styles";
import {
  documentNamePatternProblem,
  MAX_DOCUMENT_NAME_PATTERN_LENGTH,
} from "@stll/api-contract/document-name";
import {
  parsePlainDate,
  parseTimeZoneId,
  Temporal,
  todayFor,
} from "@stll/time";
import type { TimeZoneId } from "@stll/time";

import { ORGANIZATION_AI_INSTRUCTIONS_MAX_LENGTH } from "@/api/db/organization-settings-constants";
import type { SafeDb } from "@/api/db/safe-db-types";
import {
  DEFAULT_DOCUMENT_PROCESSING_MODE,
  DEFAULT_TIME_EDIT_WINDOW_DAYS,
  DEFAULT_TIME_MINIMUM_UNIT_MINUTES,
  DEFAULT_TIME_NARRATIVE_REQUIRED,
  DOCUMENT_PROCESSING_MODE,
  documentProcessingRuns,
  libraryUsageItems,
  organizationSettings,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { arrayOrEmpty } from "@/api/lib/array";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { DEFAULT_MANAGED_AI_RESIDENCY } from "@/api/lib/chat/ai-data-policy";
import type { MANAGED_AI_RESIDENCIES } from "@/api/lib/chat/ai-data-policy";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { validatePattern } from "@/api/lib/matter-reference";
import {
  effectiveOrganizationTimeZone,
  organizationTimeZoneColumns,
  TIME_ZONE_ID_MAX_LENGTH,
} from "@/api/lib/organization-time-zone";
import { pickDefined } from "@/api/lib/pick-defined";
import { LIBRARY_USAGE_DUE_NOW } from "@/api/lib/templates/library-usage/recount";

import { resolveMemoryExtractionEnabledAt } from "./memory-extraction-consent";

const documentProcessingModeSchema = v.union([
  v.literal(DOCUMENT_PROCESSING_MODE.OFF),
  v.literal(DOCUMENT_PROCESSING_MODE.SEARCHABLE_TEXT),
]);

// The literal list mirrors MANAGED_AI_RESIDENCIES: a member on one side only
// fails to compile here.
const managedAIResidencySchema = v.picklist(["eu", "us"]);
type ManagedAIResidencyValue = (typeof MANAGED_AI_RESIDENCIES)[number];
type ManagedAIResidencySchemaValue = v.InferOutput<
  typeof managedAIResidencySchema
>;
type MissingManagedAIResidencySchemaValue = Exclude<
  ManagedAIResidencyValue,
  ManagedAIResidencySchemaValue
>;
type UnexpectedManagedAIResidencySchemaValue = Exclude<
  ManagedAIResidencySchemaValue,
  ManagedAIResidencyValue
>;

true satisfies MissingManagedAIResidencySchemaValue extends never
  ? true
  : never;
true satisfies UnexpectedManagedAIResidencySchemaValue extends never
  ? true
  : never;

const updateOrganizationSettingsBodySchema = v.object({
  documentProcessingMode: v.optional(documentProcessingModeSchema),
  matterNumberPattern: v.optional(
    v.pipe(
      v.string(),
      v.minLength(LIMITS.matterNumberPatternMinLength),
      v.maxLength(LIMITS.matterNumberPatternMaxLength),
    ),
  ),
  matterNumberPadding: v.optional(
    v.pipe(
      v.number(),
      v.integer(),
      v.minValue(LIMITS.matterNumberPaddingMin),
      v.maxValue(LIMITS.matterNumberPaddingMax),
    ),
  ),
  matterNumberingEnabled: v.optional(v.boolean()),
  protectAiActivity: v.optional(v.boolean()),
  notificationDetailsHidden: v.optional(
    v.pipe(
      v.boolean(),
      v.description(
        "True to leave out what notification emails and push alerts are about (task, matter, person, workflow); they then only say what kind of thing happened.",
      ),
    ),
  ),
  documentNamePattern: v.optional(
    v.nullable(
      v.pipe(
        v.string(),
        v.minLength(1),
        v.maxLength(MAX_DOCUMENT_NAME_PATTERN_LENGTH),
        v.description(
          "Token pattern new uploads are renamed to in matters that opt in, e.g. {date}_{matterNumber}_{docType}_{title}. Tokens: {date}, {dateCompact}, {matterNumber}, {docType}, {title}. Send null to turn automatic naming off.",
        ),
      ),
    ),
  ),
  citationStyle: v.optional(
    v.nullable(
      v.pipe(
        v.picklist(RELEASED_CITATION_STYLE_IDS),
        v.description(
          "Style citations of library books are copied in, or null to derive it from the primary practice jurisdiction again",
        ),
      ),
    ),
  ),
  promptCachingEnabled: v.optional(v.boolean()),
  aiInstructions: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(ORGANIZATION_AI_INSTRUCTIONS_MAX_LENGTH),
      v.description(
        "Instructions for every organization chat, taking priority over personal preferences. Send an empty string to clear them.",
      ),
    ),
  ),
  managedAIResidency: v.optional(managedAIResidencySchema),
  memoryExtractionEnabled: v.optional(v.boolean()),
  timeMinimumUnitMinutes: v.optional(
    v.pipe(
      v.number(),
      v.integer(),
      v.minValue(LIMITS.timeMinimumUnitMinutesMin),
      v.maxValue(LIMITS.timeMinimumUnitMinutesMax),
    ),
  ),
  timeEditWindowDays: v.optional(
    v.pipe(v.number(), v.integer(), v.minValue(LIMITS.timeEditWindowDaysMin)),
  ),
  timeLockedThroughMonth: v.optional(v.nullable(apiDateSchema)),
  timeNarrativeRequired: v.optional(v.boolean()),
  timeZone: v.optional(
    v.nullable(
      v.pipe(
        v.string(),
        v.minLength(1),
        v.maxLength(TIME_ZONE_ID_MAX_LENGTH),
        v.description(
          "IANA time zone whose calendar decides the organization's day " +
            "(e.g. Europe/Prague), or null to derive it from the primary " +
            "practice jurisdiction again",
        ),
      ),
    ),
  ),
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Change the organization's general settings: document processing mode, " +
    "matter-number pattern, padding, whether titles show that number, whether notification emails and push alerts include details, prompt caching, organization AI instructions, memory " +
    "extraction, time policy, citation style, and time zone. Only the fields you pass are written and the matter-number " +
    "pattern is validated against its padding first. Turning document " +
    "processing off is refused while an automatic run is still going. " +
    "Practice jurisdictions are set through " +
    "organization-settings.practice-jurisdictions.update.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: { type: "tool", name: "update_organization_settings" },
  body: updateOrganizationSettingsBodySchema,
} satisfies HandlerConfig;

export type UpdateOrganizationSettingsProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  body: v.InferOutput<typeof updateOrganizationSettingsBodySchema>;
  /** The instant the lock-month check reads the organization's day at. */
  now?: Temporal.Instant;
};

type UpdateBody = UpdateOrganizationSettingsProps["body"];
type NormalizedUpdateBody = Omit<UpdateBody, "timeZone"> & {
  timeZone?: TimeZoneId | null;
};
type ExistingTimePolicy = Pick<
  InferSelectModel<typeof organizationSettings>,
  | "timeMinimumUnitMinutes"
  | "timeEditWindowDays"
  | "timeLockedThroughMonth"
  | "timeNarrativeRequired"
>;

const timePolicyValues = (body: UpdateBody) => ({
  ...(body.timeMinimumUnitMinutes !== undefined
    ? { timeMinimumUnitMinutes: body.timeMinimumUnitMinutes }
    : {}),
  ...(body.timeEditWindowDays !== undefined
    ? { timeEditWindowDays: body.timeEditWindowDays }
    : {}),
  ...(body.timeLockedThroughMonth !== undefined
    ? { timeLockedThroughMonth: body.timeLockedThroughMonth }
    : {}),
  ...(body.timeNarrativeRequired !== undefined
    ? { timeNarrativeRequired: body.timeNarrativeRequired }
    : {}),
});

const timePolicyAuditChanges = (
  body: UpdateBody,
  existing: ExistingTimePolicy | undefined,
) => ({
  ...(body.timeMinimumUnitMinutes !== undefined &&
  body.timeMinimumUnitMinutes !==
    (existing?.timeMinimumUnitMinutes ?? DEFAULT_TIME_MINIMUM_UNIT_MINUTES)
    ? {
        timeMinimumUnitMinutes: {
          old:
            existing?.timeMinimumUnitMinutes ??
            DEFAULT_TIME_MINIMUM_UNIT_MINUTES,
          new: body.timeMinimumUnitMinutes,
        },
      }
    : {}),
  ...(body.timeEditWindowDays !== undefined &&
  body.timeEditWindowDays !==
    (existing?.timeEditWindowDays ?? DEFAULT_TIME_EDIT_WINDOW_DAYS)
    ? {
        timeEditWindowDays: {
          old: existing?.timeEditWindowDays ?? DEFAULT_TIME_EDIT_WINDOW_DAYS,
          new: body.timeEditWindowDays,
        },
      }
    : {}),
  ...(body.timeLockedThroughMonth !== undefined &&
  body.timeLockedThroughMonth !== (existing?.timeLockedThroughMonth ?? null)
    ? {
        timeLockedThroughMonth: {
          old: existing?.timeLockedThroughMonth ?? null,
          new: body.timeLockedThroughMonth,
        },
      }
    : {}),
  ...(body.timeNarrativeRequired !== undefined &&
  body.timeNarrativeRequired !==
    (existing?.timeNarrativeRequired ?? DEFAULT_TIME_NARRATIVE_REQUIRED)
    ? {
        timeNarrativeRequired: {
          old:
            existing?.timeNarrativeRequired ?? DEFAULT_TIME_NARRATIVE_REQUIRED,
          new: body.timeNarrativeRequired,
        },
      }
    : {}),
});

type ExistingGeneralSettings = ExistingTimePolicy &
  Pick<
    InferSelectModel<typeof organizationSettings>,
    | "managedAIResidency"
    | "promptCachingEnabled"
    | "aiInstructions"
    | "documentProcessingMode"
    | "memoryExtractionEnabled"
    | "timeZone"
    | "practiceJurisdictions"
    | "matterNumberingEnabled"
    | "protectAiActivity"
    | "notificationDetailsHidden"
    | "documentNamePattern"
    | "citationStyle"
  >;

const timeZoneAuditChanges = (
  body: NormalizedUpdateBody,
  existing: Pick<ExistingGeneralSettings, "timeZone"> | undefined,
) =>
  body.timeZone !== undefined && body.timeZone !== (existing?.timeZone ?? null)
    ? { timeZone: { old: existing?.timeZone ?? null, new: body.timeZone } }
    : {};

const organizationAIInstructionsAuditChanges = (
  body: NormalizedUpdateBody,
  existing: ExistingGeneralSettings | undefined,
) => ({
  ...(body.aiInstructions !== undefined &&
  body.aiInstructions !== (existing?.aiInstructions ?? "")
    ? {
        // Audit the change without copying potentially sensitive prompt content.
        aiInstructions: {
          old: {
            characterCount: Array.from(existing?.aiInstructions ?? "").length,
          },
          new: { characterCount: Array.from(body.aiInstructions).length },
        },
      }
    : {}),
});

/** `{ old, new }` when the request sets a value that differs from the stored one. */
const settingChange = <V>(requested: V | undefined, current: V) =>
  requested !== undefined && requested !== current
    ? { old: current, new: requested }
    : undefined;

/** The general settings this request changes, each as `{ old, new }`. */
const generalSettingAuditChanges = (
  body: NormalizedUpdateBody,
  existing: ExistingGeneralSettings | undefined,
) => {
  const matterNumberingEnabled = settingChange(
    body.matterNumberingEnabled,
    existing?.matterNumberingEnabled ?? false,
  );
  const protectAiActivity = settingChange(
    body.protectAiActivity,
    existing?.protectAiActivity ?? false,
  );
  const notificationDetailsHidden = settingChange(
    body.notificationDetailsHidden,
    existing?.notificationDetailsHidden ?? false,
  );
  const documentNamePattern = settingChange(
    body.documentNamePattern,
    existing?.documentNamePattern ?? null,
  );
  const citationStyle = settingChange(
    body.citationStyle,
    existing?.citationStyle ?? null,
  );
  const managedAIResidency = settingChange(
    body.managedAIResidency,
    existing?.managedAIResidency ?? DEFAULT_MANAGED_AI_RESIDENCY,
  );
  const promptCachingEnabled = settingChange(
    body.promptCachingEnabled,
    existing?.promptCachingEnabled ?? true,
  );
  const documentProcessingMode = settingChange(
    body.documentProcessingMode,
    existing?.documentProcessingMode ?? DEFAULT_DOCUMENT_PROCESSING_MODE,
  );
  const memoryExtractionEnabled = settingChange(
    body.memoryExtractionEnabled,
    existing?.memoryExtractionEnabled ?? false,
  );
  return {
    ...(matterNumberingEnabled ? { matterNumberingEnabled } : {}),
    ...(protectAiActivity ? { protectAiActivity } : {}),
    ...(notificationDetailsHidden ? { notificationDetailsHidden } : {}),
    ...(documentNamePattern ? { documentNamePattern } : {}),
    ...(citationStyle ? { citationStyle } : {}),
    ...(managedAIResidency ? { managedAIResidency } : {}),
    ...(promptCachingEnabled ? { promptCachingEnabled } : {}),
    ...(documentProcessingMode ? { documentProcessingMode } : {}),
    ...(memoryExtractionEnabled ? { memoryExtractionEnabled } : {}),
  };
};

const organizationSettingsAuditChanges = (
  body: NormalizedUpdateBody,
  existing: ExistingGeneralSettings | undefined,
) => ({
  ...(body.matterNumberPattern !== undefined ||
  body.matterNumberPadding !== undefined
    ? {
        matterNumberPattern: {
          old: null,
          new: body.matterNumberPattern,
        },
        matterNumberPadding: {
          old: null,
          new: body.matterNumberPadding,
        },
      }
    : {}),
  ...generalSettingAuditChanges(body, existing),
  ...organizationAIInstructionsAuditChanges(body, existing),
  ...timePolicyAuditChanges(body, existing),
  ...timeZoneAuditChanges(body, existing),
});

/**
 * The body with its zone in the tz database's spelling, which is what gets
 * stored, audited and echoed; `null` when the zone is not one the runtime
 * knows.
 */
const normalizeTimeZone = ({
  timeZone,
  ...otherSettings
}: UpdateBody): NormalizedUpdateBody | null => {
  if (timeZone === undefined || timeZone === null) {
    return timeZone === null
      ? { ...otherSettings, timeZone: null }
      : otherSettings;
  }
  const parsed = parseTimeZoneId(timeZone);
  return parsed === null ? null : { ...otherSettings, timeZone: parsed };
};

const invalidLockedMonth = () =>
  Result.err(
    new HandlerError({
      status: 400,
      code: "invalid_time_locked_month",
      message:
        "timeLockedThroughMonth must be the last day of a month that has " +
        "ended in the organization's time zone",
    }),
  );

/**
 * The zone a lock month is judged in: the zone this request sets, else the
 * stored one, else the jurisdiction default. A request that changes both is
 * judged in its new zone, the one the lock will be read in afterwards.
 */
const lockMonthZone = (
  requested: TimeZoneId | null | undefined,
  existing:
    | Pick<ExistingGeneralSettings, "timeZone" | "practiceJurisdictions">
    | undefined,
): TimeZoneId =>
  effectiveOrganizationTimeZone({
    timeZone:
      requested === undefined ? (existing?.timeZone ?? null) : requested,
    practiceJurisdictions: arrayOrEmpty(existing?.practiceJurisdictions),
  });

type IsClosedMonthOptions = {
  lockedThrough: Temporal.PlainDate;
  zone: TimeZoneId;
  now: Temporal.Instant;
};

/** A month is closed once its last day is before the organization's today. */
const isClosedMonth = ({
  lockedThrough,
  zone,
  now,
}: IsClosedMonthOptions): boolean =>
  Temporal.PlainDate.compare(lockedThrough, todayFor(zone, now)) < 0;

/** Whether an upload or repair OCR run of the organization is still running. */
const hasRunningAutomaticOcr = async (
  tx: Pick<Transaction, "select">,
  organizationId: SafeId<"organization">,
): Promise<boolean> => {
  const running = await tx
    .select({ id: documentProcessingRuns.id })
    .from(documentProcessingRuns)
    .where(
      and(
        eq(documentProcessingRuns.organizationId, organizationId),
        eq(documentProcessingRuns.kind, "ocr"),
        eq(documentProcessingRuns.status, "running"),
        inArray(documentProcessingRuns.requestSource, ["upload", "repair"]),
      ),
    )
    .limit(1);
  return running.length > 0;
};

// Shared org-settings update logic reused by the HTTP handler and the
// `update_organization_settings` MCP tool, so both emit the identical audit event and
// enforce the matter-pattern/padding pairing and pattern validation. Only the
// non-secret settings live here; provider-secret writes are separate,
// dashboard-only endpoints (mcp: internal).
export const updateOrganizationSettingsHandler = async function* ({
  safeDb,
  organizationId,
  recordAuditEvent,
  body: requestBody,
  now = Temporal.Now.instant(),
}: UpdateOrganizationSettingsProps) {
  const body = normalizeTimeZone(requestBody);
  if (body === null) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: "invalid_time_zone",
        message:
          "timeZone must be an IANA time zone such as Europe/Prague or " +
          "America/New_York; fixed offsets like +01:00 are not accepted",
      }),
    );
  }
  const matterPattern = body.matterNumberPattern;
  const matterPadding = body.matterNumberPadding;
  const wantsMatterUpdate =
    matterPattern !== undefined || matterPadding !== undefined;

  if (
    wantsMatterUpdate &&
    (matterPattern === undefined || matterPadding === undefined)
  ) {
    return Result.err(
      new HandlerError({
        status: 400,
        message:
          "matterNumberPattern and matterNumberPadding must be sent together",
      }),
    );
  }

  if (matterPattern !== undefined && matterPadding !== undefined) {
    const validation = validatePattern(matterPattern, matterPadding);

    if (Result.isError(validation)) {
      return Result.err(
        new HandlerError({ status: 400, message: validation.error.message }),
      );
    }
  }

  const namePatternProblem =
    typeof body.documentNamePattern === "string"
      ? documentNamePatternProblem(body.documentNamePattern)
      : null;
  if (namePatternProblem !== null) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: "invalid_document_name_pattern",
        message: namePatternProblem,
      }),
    );
  }

  if (
    body.timeMinimumUnitMinutes !== undefined &&
    !isValidTimeMinimumUnit(body.timeMinimumUnitMinutes)
  ) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: "invalid_time_minimum_unit",
        message: "timeMinimumUnitMinutes must be a positive divisor of 60",
      }),
    );
  }

  const lockedThrough = body.timeLockedThroughMonth
    ? parsePlainDate(body.timeLockedThroughMonth)
    : null;
  if (
    body.timeLockedThroughMonth &&
    (lockedThrough === null || lockedThrough.day !== lockedThrough.daysInMonth)
  ) {
    return invalidLockedMonth();
  }

  const timePolicyUpdate = timePolicyValues(body);
  const matterNumberingUpdate = pickDefined(body, ["matterNumberingEnabled"]);
  const privacyUpdate = pickDefined(body, [
    "protectAiActivity",
    "notificationDetailsHidden",
  ]);
  const documentNamingUpdate = pickDefined(body, ["documentNamePattern"]);
  const citationStyleUpdate = pickDefined(body, ["citationStyle"]);

  const updateOutcome = yield* Result.await(
    safeDb(async (tx) => {
      // Only touch optional settings when the body carries them; omission
      // keeps a concurrent toggle request from being clobbered by a stale read.
      const wantsManagedAIResidencyUpdate =
        body.managedAIResidency !== undefined;
      const wantsAIInstructionsUpdate = body.aiInstructions !== undefined;
      const wantsPromptCachingUpdate = body.promptCachingEnabled !== undefined;
      const wantsDocumentProcessingUpdate =
        body.documentProcessingMode !== undefined;
      const wantsMemoryExtractionUpdate =
        body.memoryExtractionEnabled !== undefined;
      const wantsTimeZoneUpdate = body.timeZone !== undefined;
      const needsSerializedSettingsRead = [
        wantsManagedAIResidencyUpdate,
        wantsPromptCachingUpdate,
        wantsAIInstructionsUpdate,
        wantsDocumentProcessingUpdate,
        wantsMemoryExtractionUpdate,
        wantsTimeZoneUpdate,
        Object.keys({
          ...timePolicyUpdate,
          ...matterNumberingUpdate,
          ...privacyUpdate,
          ...documentNamingUpdate,
          ...citationStyleUpdate,
        }).length > 0,
      ].some(Boolean);

      // Coordinate extraction consent changes with the background worker's
      // persistence transaction as well as concurrent settings requests.
      if (wantsMemoryExtractionUpdate) {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext(${organizationId}))`,
        );
      }

      if (needsSerializedSettingsRead) {
        // Ensure there is a row to lock. Concurrent first-time updates block
        // on the unique organization key here, then read the committed
        // predecessor below; an absent optional settings row cannot bypass
        // audit serialization.
        await tx
          .insert(organizationSettings)
          .values({
            id: createSafeId<"organizationSettings">(),
            organizationId,
          })
          .onConflictDoNothing({
            target: organizationSettings.organizationId,
          });
      }
      const existingRows = needsSerializedSettingsRead
        ? (
            await withAggregateRowQuery({
              tx,
              aggregate: "organizationSettings",
              id: organizationId,
              mode: "update",
              select: (queryTx) =>
                queryTx
                  .select({
                    organizationId: organizationSettings.organizationId,
                    documentProcessingMode:
                      organizationSettings.documentProcessingMode,
                    memoryExtractionEnabled:
                      organizationSettings.memoryExtractionEnabled,
                    matterNumberingEnabled:
                      organizationSettings.matterNumberingEnabled,
                    protectAiActivity: organizationSettings.protectAiActivity,
                    notificationDetailsHidden:
                      organizationSettings.notificationDetailsHidden,
                    documentNamePattern:
                      organizationSettings.documentNamePattern,
                    citationStyle: organizationSettings.citationStyle,
                    promptCachingEnabled:
                      organizationSettings.promptCachingEnabled,
                    aiInstructions: organizationSettings.aiInstructions,
                    managedAIResidency: organizationSettings.managedAIResidency,
                    timeMinimumUnitMinutes:
                      organizationSettings.timeMinimumUnitMinutes,
                    timeEditWindowDays: organizationSettings.timeEditWindowDays,
                    timeLockedThroughMonth:
                      organizationSettings.timeLockedThroughMonth,
                    timeNarrativeRequired:
                      organizationSettings.timeNarrativeRequired,
                    ...organizationTimeZoneColumns,
                  })
                  .from(organizationSettings),
            })
          ).rows
        : [];
      const existing = existingRows.at(0);
      if (
        lockedThrough !== null &&
        !isClosedMonth({
          lockedThrough,
          zone: lockMonthZone(body.timeZone, existing),
          now,
        })
      ) {
        return { type: "invalid_locked_month" } as const;
      }
      const memoryExtractionEnabledAt =
        body.memoryExtractionEnabled === undefined
          ? undefined
          : resolveMemoryExtractionEnabledAt({
              currentEnabled: existing?.memoryExtractionEnabled ?? false,
              nextEnabled: body.memoryExtractionEnabled,
              now: new Date(),
            });

      if (
        body.documentProcessingMode === DOCUMENT_PROCESSING_MODE.OFF &&
        (await hasRunningAutomaticOcr(tx, organizationId))
      ) {
        return { type: "automatic_ocr_running" } as const;
      }

      // Insert path needs schema defaults for any required column
      // the body did not carry. Matter columns are NOT NULL with
      // schema defaults — Drizzle infers them when omitted.
      await tx
        .insert(organizationSettings)
        .values({
          id: createSafeId<"organizationSettings">(),
          organizationId,
          ...(wantsMatterUpdate
            ? {
                matterNumberPattern: body.matterNumberPattern,
                matterNumberPadding: body.matterNumberPadding,
              }
            : {}),
          ...(wantsManagedAIResidencyUpdate
            ? { managedAIResidency: body.managedAIResidency }
            : {}),
          ...(wantsAIInstructionsUpdate
            ? { aiInstructions: body.aiInstructions }
            : {}),
          ...(wantsPromptCachingUpdate
            ? { promptCachingEnabled: body.promptCachingEnabled }
            : {}),
          ...(wantsDocumentProcessingUpdate
            ? { documentProcessingMode: body.documentProcessingMode }
            : {}),
          ...(wantsMemoryExtractionUpdate
            ? {
                memoryExtractionEnabled: body.memoryExtractionEnabled,
                ...(memoryExtractionEnabledAt !== undefined
                  ? { memoryExtractionEnabledAt }
                  : {}),
              }
            : {}),
          ...timePolicyUpdate,
          ...(wantsTimeZoneUpdate ? { timeZone: body.timeZone } : {}),
          matterNumberingEnabled: body.matterNumberingEnabled,
          protectAiActivity: body.protectAiActivity,
          notificationDetailsHidden: body.notificationDetailsHidden,
          documentNamePattern: body.documentNamePattern,
          citationStyle: body.citationStyle,
        })
        .onConflictDoUpdate({
          target: organizationSettings.organizationId,
          set: {
            ...(wantsMatterUpdate
              ? {
                  matterNumberPattern: body.matterNumberPattern,
                  matterNumberPadding: body.matterNumberPadding,
                }
              : {}),
            ...(wantsManagedAIResidencyUpdate
              ? { managedAIResidency: body.managedAIResidency }
              : {}),
            ...(wantsAIInstructionsUpdate
              ? { aiInstructions: body.aiInstructions }
              : {}),
            ...(wantsPromptCachingUpdate
              ? { promptCachingEnabled: body.promptCachingEnabled }
              : {}),
            ...(wantsDocumentProcessingUpdate
              ? { documentProcessingMode: body.documentProcessingMode }
              : {}),
            ...(wantsMemoryExtractionUpdate
              ? {
                  memoryExtractionEnabled: body.memoryExtractionEnabled,
                  ...(memoryExtractionEnabledAt !== undefined
                    ? { memoryExtractionEnabledAt }
                    : {}),
                }
              : {}),
            timeMinimumUnitMinutes: timePolicyUpdate.timeMinimumUnitMinutes,
            timeEditWindowDays: timePolicyUpdate.timeEditWindowDays,
            timeLockedThroughMonth: timePolicyUpdate.timeLockedThroughMonth,
            timeNarrativeRequired: timePolicyUpdate.timeNarrativeRequired,
            ...(wantsTimeZoneUpdate ? { timeZone: body.timeZone } : {}),
            matterNumberingEnabled: body.matterNumberingEnabled,
            protectAiActivity: body.protectAiActivity,
            notificationDetailsHidden: body.notificationDetailsHidden,
            documentNamePattern: body.documentNamePattern,
            citationStyle: body.citationStyle,
            updatedAt: new Date(),
          },
        });

      if (wantsTimeZoneUpdate) {
        // The zone decides the window of every usage count.
        await tx
          .update(libraryUsageItems)
          .set({ refreshDueAt: LIBRARY_USAGE_DUE_NOW })
          .where(eq(libraryUsageItems.organizationId, organizationId));
      }

      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
        resourceId: organizationId,
        changes: organizationSettingsAuditChanges(body, existing),
      });
      return { type: "updated" } as const;
    }),
  );

  switch (updateOutcome.type) {
    case "automatic_ocr_running":
      return Result.err(
        new HandlerError({
          status: 409,
          message:
            "Wait for document processing to finish before disabling OCR",
        }),
      );
    case "invalid_locked_month":
      return invalidLockedMonth();
    case "updated":
      break;
    default:
      updateOutcome satisfies never;
      return panic("Unhandled organization settings update outcome");
  }

  return Result.ok({
    ...(body.matterNumberPattern !== undefined
      ? { matterNumberPattern: body.matterNumberPattern }
      : {}),
    ...(body.matterNumberPadding !== undefined
      ? { matterNumberPadding: body.matterNumberPadding }
      : {}),
    ...(body.managedAIResidency !== undefined
      ? { managedAIResidency: body.managedAIResidency }
      : {}),
    ...(body.aiInstructions !== undefined
      ? { aiInstructions: body.aiInstructions }
      : {}),
    ...(body.promptCachingEnabled !== undefined
      ? { promptCachingEnabled: body.promptCachingEnabled }
      : {}),
    ...(body.documentProcessingMode !== undefined
      ? { documentProcessingMode: body.documentProcessingMode }
      : {}),
    ...(body.memoryExtractionEnabled !== undefined
      ? { memoryExtractionEnabled: body.memoryExtractionEnabled }
      : {}),
    ...timePolicyUpdate,
    ...(body.timeZone !== undefined ? { timeZone: body.timeZone } : {}),
    ...matterNumberingUpdate,
    ...privacyUpdate,
    ...documentNamingUpdate,
    ...citationStyleUpdate,
  });
};

const updateOrganizationSettings = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body, recordAuditEvent }) {
    return yield* updateOrganizationSettingsHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      recordAuditEvent,
      body,
    });
  },
);

export default updateOrganizationSettings;
