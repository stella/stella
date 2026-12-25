/**
 * One position as a row, shared by every surface that shows positions: the
 * review facet's confirm step, the playbook editor's cards, and the results.
 *
 * It lives here rather than beside the playbook editor because the inspector
 * is shared chrome: a facet that reached into `@/routes/_protected…` for a row
 * would bind the panel to a route it can be mounted outside of, which
 * `inspector-route-boundary.test.ts` enforces.
 */

import { useTranslations } from "use-intl";

import { POSITION_SEVERITIES } from "@stll/api-contract/document-review";
import { Button } from "@stll/ui/button";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "@stll/ui/menu";
import type { ReviewSeverityLevel } from "@stll/ui/review-severity-dot";
import { ReviewSeverityDot } from "@stll/ui/review-severity-dot";
import { cn } from "@stll/ui/utils";

import type { ReferencePassageTexts } from "@/components/ai-suggestions/document-review-passage-texts";
import { quotedPassages } from "@/components/ai-suggestions/document-review-passage-texts";
import {
  PASSAGE_COLLAPSE,
  ReviewStandardPassages,
} from "@/components/ai-suggestions/review-passage-side";
import type { TranslationKey } from "@/i18n/types";
import type {
  PositionSeverity,
  ReferencePassage,
} from "@/lib/knowledge/playbook-types";

/** Reference passages carry the document they were quoted from by id only, so
 *  a caller that knows the run's pinned references can name them. */
export type ReferenceNameLookup = ReadonlyMap<string, string>;

const SEVERITY_LABEL_KEYS = {
  blocker: "knowledge.playbooks.severity.blocker",
  high: "common.high",
  medium: "common.medium",
  low: "common.low",
} as const satisfies Record<PositionSeverity, TranslationKey>;

/** The playbook's severity vocabulary on the product's shared review scale.
 *  `blocker` has no direct counterpart on the shared scale and carries the
 *  same weight as a `critical` finding. */
const POSITION_SEVERITY_LEVEL = {
  blocker: "critical",
  high: "high",
  medium: "medium",
  low: "low",
} as const satisfies Record<PositionSeverity, ReviewSeverityLevel>;

const isSeverity = (value: string): value is PositionSeverity =>
  POSITION_SEVERITIES.some((severity) => severity === value);

export const SeverityChip = ({
  severity,
  onChange,
  labelClassName,
}: {
  severity: PositionSeverity;
  onChange: (severity: PositionSeverity) => void;
  /** Lets a narrow surface keep the dot and drop the word. */
  labelClassName?: string | undefined;
}) => {
  const t = useTranslations();
  const level = POSITION_SEVERITY_LEVEL[severity];
  return (
    <Menu>
      <MenuTrigger
        aria-label={t("knowledge.playbooks.severityLabel")}
        render={<Button size="xs" variant="ghost" />}
      >
        <ReviewSeverityDot level={level} />
        <span className={cn("text-muted-foreground", labelClassName)}>
          {t(SEVERITY_LABEL_KEYS[severity])}
        </span>
      </MenuTrigger>
      <MenuPopup>
        <MenuRadioGroup
          onValueChange={(value) => {
            if (typeof value === "string" && isSeverity(value)) {
              onChange(value);
            }
          }}
          value={severity}
        >
          {POSITION_SEVERITIES.map((option) => (
            <MenuRadioItem key={option} value={option}>
              {t(SEVERITY_LABEL_KEYS[option])}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
};

/**
 * A position's pinned reference passages, drawn exactly as the results card
 * draws its "Standard" column: one block per document, clause numbers hanging
 * in the margin, the same key-term marks, the same collapse. A playbook
 * position and the finding it produces must not read as two different things.
 *
 * Collapsed to the opening lines wherever a position appears in a list. The
 * quote is the evidence behind the issue, and a reviewer reading twenty
 * proposed positions is reading the issues; the expander names how many
 * passages are behind it so the cost of opening it is stated.
 */
export const ReferencePassageList = ({
  passages,
  referenceNames,
  texts,
}: {
  passages: readonly ReferencePassage[];
  referenceNames: ReferenceNameLookup | undefined;
  /** The words for the whole surface's passages, read once for the list. */
  texts: ReferencePassageTexts;
}) => {
  const t = useTranslations();
  return (
    <div className="space-y-3">
      {groupPassagesByReference(passages).map((group) => {
        const quoted = quotedPassages(group.passages, texts.textById);
        // Nothing yet is not the same as nothing to show: while the words are
        // still being read the group draws no block at all.
        if (quoted.length === 0 && texts.pending) {
          return null;
        }
        return (
          <ReviewStandardPassages
            collapse={PASSAGE_COLLAPSE.compact}
            emptyLabel={t("inspector.review.passageUnavailable")}
            key={group.fileFieldId}
            label={
              referenceNames?.get(group.fileFieldId) ??
              t("inspector.review.referenceDocument")
            }
            passages={quoted}
          />
        );
      })}
    </div>
  );
};

type ReferencePassageGroup = {
  fileFieldId: string;
  passages: ReferencePassage[];
};

/** Passages read as one continuous quote per document, in the order they were
 *  pinned; the label above each group names the document they came from. */
const groupPassagesByReference = (
  passages: readonly ReferencePassage[],
): ReferencePassageGroup[] => {
  const groups: ReferencePassageGroup[] = [];
  for (const passage of passages) {
    const group = groups.find(
      (candidate) => candidate.fileFieldId === passage.fileFieldId,
    );
    if (group === undefined) {
      groups.push({ fileFieldId: passage.fileFieldId, passages: [passage] });
      continue;
    }
    group.passages.push(passage);
  }
  return groups;
};
