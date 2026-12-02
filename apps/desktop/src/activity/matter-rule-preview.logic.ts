import * as v from "valibot";

import { type MatterRule, prepareMatterRuleMatcher } from "./matter-learning";

const durationSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
export const matterRulePreviewDaySchema = v.strictObject({
  evidence: v.array(
    v.strictObject({
      app: v.string(),
      title: v.nullable(v.string()),
      documentPath: v.nullable(v.string()),
      browserHost: v.nullable(v.string()),
      durationMs: durationSchema,
    }),
  ),
  protectedMs: durationSchema,
});

type MatterRulePreviewOptions = {
  day: v.InferOutput<typeof matterRulePreviewDaySchema>;
  rules: readonly MatterRule[];
  draft: MatterRule;
  openMatterIds: ReadonlySet<string>;
};

const PREVIEW_EXAMPLE_LIMIT = 5;

/** Compare the saved rule set with the proposed edit over local, eligible time. */
export const previewMatterRule = ({
  day,
  rules,
  draft,
  openMatterIds,
}: MatterRulePreviewOptions) => {
  const isOpen = (id: string) => openMatterIds.has(id);
  const before = prepareMatterRuleMatcher(rules, isOpen);
  const after = prepareMatterRuleMatcher(
    rules.map((rule) => (rule.id === draft.id ? draft : rule)),
    isOpen,
  );
  const matchesDraft = prepareMatterRuleMatcher([draft], isOpen);
  const examples = new Map<string, number>();
  let newlyAssignedMs = 0;
  let reassignedMs = 0;
  let removedMs = 0;
  let conflictMs = 0;

  for (const evidence of day.evidence) {
    const { app, title, documentPath, browserHost, durationMs } = evidence;
    if (matchesDraft(evidence).type === "matched") {
      const label =
        { title, documentPath, browserHost, app: title }[draft.field] ?? app;
      examples.set(label, (examples.get(label) ?? 0) + durationMs);
    }
    const previous = before(evidence);
    const next = after(evidence);
    const previouslyWon =
      previous.type === "matched" && previous.rule.id === draft.id;
    if (
      next.type === "conflict" &&
      (previouslyWon || next.rules.some(({ id }) => id === draft.id))
    ) {
      conflictMs += durationMs;
    } else if (next.type === "matched" && next.rule.id === draft.id) {
      if (previous.type !== "matched") {
        newlyAssignedMs += durationMs;
      } else if (!previouslyWon) {
        reassignedMs += durationMs;
      }
    } else if (previouslyWon) {
      removedMs += durationMs;
    }
  }

  return {
    newlyAssignedMs,
    reassignedMs,
    removedMs,
    conflictMs,
    protectedMs: day.protectedMs,
    examples: [...examples]
      .sort(
        (left, right) => right[1] - left[1] || left[0].localeCompare(right[0]),
      )
      .slice(0, PREVIEW_EXAMPLE_LIMIT),
  };
};
