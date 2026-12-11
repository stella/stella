import { panic, Result, TaggedError } from "better-result";

import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";
import type {
  DesktopBillingDraft,
  DesktopBillingDraftClassification,
  DesktopBillingDraftOperation,
  DesktopBillingDraftRequest,
  DesktopBillingGuidedDraftResponse,
  DesktopBillingPlainDraftResponse,
} from "@stll/api-contract/desktop-billing-drafts";

const OPERATION_EFFECT = {
  rewrite: "scalar",
  change_classification: "scalar",
  set_billable: "scalar",
  split: "structural",
  merge: "structural",
  move: "structural",
} as const satisfies Record<
  DesktopBillingDraftOperation["type"],
  "scalar" | "structural"
>;

class BillingDraftValidationError extends TaggedError(
  "BillingDraftValidationError",
)<{ message: string }> {}

export type BillingDraftValidationContext = {
  entries: DesktopBillingDraftRequest["entries"];
  matters: readonly { matterId: string; ledesEnabled: boolean }[];
  earlierEntries: readonly {
    id: string;
    matterId: string;
    dateWorked: string;
  }[];
  guidelines: readonly {
    fileId: string;
    fileName: string;
    sections: readonly string[];
    matterIds?: readonly string[];
  }[];
};

const refuse = (message: string) =>
  Result.err(new BillingDraftValidationError({ message }));

type ValidateBillingDraftOperationsOptions = {
  draft: DesktopBillingDraft;
  entry: BillingDraftValidationContext["entries"][number];
  entries: ReadonlyMap<
    string,
    BillingDraftValidationContext["entries"][number]
  >;
  matters: ReadonlyMap<
    string,
    BillingDraftValidationContext["matters"][number]
  >;
  consumed: Map<string, string>;
  operationOwners: ReadonlySet<string>;
  validClassification: (
    classification: DesktopBillingDraftClassification,
    matterId: string,
  ) => boolean;
};

const validateOperations = ({
  draft,
  entry,
  entries,
  matters,
  consumed,
  operationOwners,
  validClassification,
}: ValidateBillingDraftOperationsOptions) => {
  if (
    draft.operations.length > 1 &&
    draft.operations.some(({ type }) => OPERATION_EFFECT[type] === "structural")
  ) {
    return refuse(
      "A structural operation cannot be combined with other operations on its owner",
    );
  }
  const operationTypes = new Set<string>();
  for (const operation of draft.operations) {
    if (operationTypes.has(operation.type)) {
      return refuse("Duplicate operation types are ambiguous");
    }
    operationTypes.add(operation.type);
    switch (operation.type) {
      case "rewrite":
      case "set_billable":
        break;
      case "change_classification":
        if (!validClassification(operation.classification, entry.matterId)) {
          return refuse(
            "Operation classification does not match the matter billing format",
          );
        }
        break;
      case "split": {
        let total = 0;
        for (const part of operation.parts) {
          total += part.durationMinutes;
          if (!validClassification(part.classification, entry.matterId)) {
            return refuse(
              "Split classification does not match the matter billing format",
            );
          }
        }
        if (total !== entry.durationMinutes) {
          return refuse("Split durations must equal the original duration");
        }
        if (consumed.has(entry.entryId)) {
          return refuse("Structural operations cannot consume an entry twice");
        }
        consumed.set(entry.entryId, entry.entryId);
        break;
      }
      case "merge": {
        const mergeIds = new Set(operation.entryIds);
        if (
          mergeIds.size !== operation.entryIds.length ||
          !mergeIds.has(entry.entryId)
        ) {
          return refuse(
            "Merge must include its owning entry and unique source entries",
          );
        }
        if (!validClassification(operation.classification, entry.matterId)) {
          return refuse(
            "Merge classification does not match the matter billing format",
          );
        }
        for (const id of mergeIds) {
          const source = entries.get(id);
          if (
            !source ||
            source.matterId !== entry.matterId ||
            source.date !== entry.date
          ) {
            return refuse(
              "Merge sources must be selected entries on the same matter and date",
            );
          }
          if (
            consumed.has(id) ||
            (id !== entry.entryId && operationOwners.has(id))
          ) {
            return refuse("Merge sources cannot have conflicting operations");
          }
          consumed.set(id, entry.entryId);
        }
        break;
      }
      case "move":
        if (
          !matters.has(operation.targetMatterId) ||
          operation.targetMatterId === entry.matterId
        ) {
          return refuse(
            "Move target must be a different authorized candidate matter",
          );
        }
        if (
          !validClassification(
            operation.classification,
            operation.targetMatterId,
          )
        ) {
          return refuse(
            "Move classification does not match the target matter billing format",
          );
        }
        if (operation.durationMinutes > entry.durationMinutes) {
          return refuse("Move duration exceeds the original duration");
        }
        if (consumed.has(entry.entryId)) {
          return refuse("Structural operations cannot consume an entry twice");
        }
        consumed.set(entry.entryId, entry.entryId);
        break;
      default:
        return panic("Unknown billing operation", operation satisfies never);
    }
  }
  return Result.ok(undefined);
};

const validateDraftCoverage = (
  drafts: readonly { entryId: string }[],
  selected: BillingDraftValidationContext["entries"],
) => {
  if (
    new Set(selected.map(({ entryId }) => entryId)).size !== selected.length
  ) {
    return refuse("Selected entry identifiers must be unique");
  }
  const draftIds = new Set(drafts.map(({ entryId }) => entryId));
  if (draftIds.size !== drafts.length || draftIds.size !== selected.length) {
    return refuse("Drafts must cover each selected entry exactly once");
  }
  return Result.ok(undefined);
};

type ValidateEarlierEntryMatchesOptions = {
  matchedEarlierEntryIds: readonly string[];
  entry: BillingDraftValidationContext["entries"][number];
  earlierEntries: ReadonlyMap<
    string,
    BillingDraftValidationContext["earlierEntries"][number]
  >;
};

const validateEarlierEntryMatches = ({
  matchedEarlierEntryIds,
  entry,
  earlierEntries,
}: ValidateEarlierEntryMatchesOptions) => {
  const matchedIds = new Set(matchedEarlierEntryIds);
  if (matchedIds.size !== matchedEarlierEntryIds.length) {
    return refuse("Earlier entry references must be unique");
  }
  for (const id of matchedIds) {
    const earlier = earlierEntries.get(id);
    if (earlier?.matterId !== entry.matterId) {
      return refuse(
        "Earlier entry reference is outside the caller's matter context",
      );
    }
    if (earlier.dateWorked > entry.date) {
      return refuse("History matches cannot be dated after the selected entry");
    }
  }
  return Result.ok(undefined);
};

/** Validate plain descriptions against fresh authorized context, including
 * client-round-tripped results. */
export const validatePlainBillingDraftResult = (
  result: DesktopBillingPlainDraftResponse,
  context: Pick<BillingDraftValidationContext, "entries" | "earlierEntries">,
) => {
  const coverage = validateDraftCoverage(result.drafts, context.entries);
  if (coverage.isErr()) {
    return coverage;
  }
  const entries = new Map(
    context.entries.map((entry) => [entry.entryId, entry]),
  );
  const earlierEntries = new Map(
    context.earlierEntries.map((entry) => [entry.id, entry]),
  );
  for (const draft of result.drafts) {
    const entry = entries.get(draft.entryId);
    if (!entry) {
      return refuse("Draft references an unselected entry");
    }
    const matches = validateEarlierEntryMatches({
      matchedEarlierEntryIds: draft.matchedEarlierEntryIds,
      entry,
      earlierEntries,
    });
    if (matches.isErr()) {
      return matches;
    }
  }
  return Result.ok(undefined);
};

/** Validate guideline-checked suggestions against fresh authorized context,
 * including client-round-tripped results. */
export const validateBillingDraftResult = (
  result: DesktopBillingGuidedDraftResponse,
  context: BillingDraftValidationContext,
) => {
  const entries = new Map<
    string,
    BillingDraftValidationContext["entries"][number]
  >();
  for (const entry of context.entries) {
    entries.set(entry.entryId, entry);
  }
  const matters = new Map<
    string,
    BillingDraftValidationContext["matters"][number]
  >();
  for (const matter of context.matters) {
    matters.set(matter.matterId, matter);
  }
  const earlierEntries = new Map<
    string,
    BillingDraftValidationContext["earlierEntries"][number]
  >();
  for (const entry of context.earlierEntries) {
    earlierEntries.set(entry.id, entry);
  }
  const guidelines = new Map<
    string,
    BillingDraftValidationContext["guidelines"][number]
  >();
  for (const file of context.guidelines) {
    guidelines.set(file.fileId, file);
  }
  const validClassification = (
    classification: DesktopBillingDraftClassification,
    matterId: string,
  ) => {
    const matter = matters.get(matterId);
    if (!matter) {
      return false;
    }
    switch (classification.type) {
      case "ledes":
        return matter.ledesEnabled;
      case "activity_group":
        // Internal entries require a null matter; every draft in this slice is matter-backed.
        return (
          !matter.ledesEnabled &&
          classification.activityGroup === TIME_ENTRY_ACTIVITY_GROUP.CLIENT
        );
      default:
        return panic(
          "Unknown billing classification",
          classification satisfies never,
        );
    }
  };

  const coverage = validateDraftCoverage(result.drafts, context.entries);
  if (coverage.isErr()) {
    return coverage;
  }
  const checkedIds = new Set(
    result.checkedGuidelines.map((file) => file.fileId),
  );
  if (
    checkedIds.size !== result.checkedGuidelines.length ||
    checkedIds.size !== guidelines.size
  ) {
    return refuse(
      "Checked guidelines must cover the supplied files exactly once",
    );
  }
  for (const checked of result.checkedGuidelines) {
    if (guidelines.get(checked.fileId)?.fileName !== checked.fileName) {
      return refuse("Checked guideline does not match an authorized file");
    }
  }

  // Structural operations consume original entries; overlapping proposals have no safe application order.
  const consumed = new Map<string, string>();
  const operationOwners = new Set(
    result.drafts
      .filter((draft) => draft.operations.length > 0)
      .map((draft) => draft.entryId),
  );

  for (const draft of result.drafts) {
    const entry = entries.get(draft.entryId);
    if (!entry) {
      return refuse("Draft references an unselected entry");
    }
    if (!validClassification(draft.classification, entry.matterId)) {
      return refuse(
        "Draft classification does not match the matter billing format",
      );
    }
    const matches = validateEarlierEntryMatches({
      matchedEarlierEntryIds: draft.matchedEarlierEntryIds,
      entry,
      earlierEntries,
    });
    if (matches.isErr()) {
      return matches;
    }
    for (const { ruleRef, fix } of draft.flags) {
      const file = guidelines.get(ruleRef.fileId);
      if (
        !file ||
        file.fileName !== ruleRef.fileName ||
        !file.sections.includes(ruleRef.section) ||
        (file.matterIds !== undefined &&
          !file.matterIds.includes(entry.matterId))
      ) {
        return refuse(
          "Guideline flag must cite an authorized file and section for this matter",
        );
      }
      if (
        fix === "split" &&
        !draft.operations.some(({ type }) => type === "split")
      ) {
        return refuse("A split fix must include a reviewable split operation");
      }
    }
    const operations = validateOperations({
      draft,
      entry,
      entries,
      matters,
      consumed,
      operationOwners,
      validClassification,
    });
    if (operations.isErr()) {
      return operations;
    }
  }
  return Result.ok(undefined);
};
