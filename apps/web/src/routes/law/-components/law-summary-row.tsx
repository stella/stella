import type { ReactNode } from "react";

import { createCaseLawDecisionRouteParams } from "@stll/api-contract/case-law-decision-route";
import { decisionHeadnoteText } from "@stll/api-contract/case-law-text-field";
import { TruncatedText } from "@stll/ui/truncated-text";

import {
  type Decision,
  decisionLinkElement,
  formatDecisionDate,
} from "@/features/case-law/components/decision-cells";
import { useFormatter } from "@/i18n/formatting-context";

export const LAW_ROW_CLASS =
  "hover:bg-muted focus-visible:ring-ring -mx-2 block min-w-0 rounded-md px-2 py-2.5 text-start focus-visible:ring-2";
export function LawSummary({
  title,
  meta,
}: {
  title: string;
  meta: ReactNode;
}) {
  return (
    <span className="flex min-w-0 flex-col gap-1">
      <TruncatedText
        lines={2}
        className="text-sm leading-5 font-medium wrap-anywhere"
      >
        {title}
      </TruncatedText>
      <span className="text-muted-foreground flex flex-wrap items-baseline gap-x-1 text-xs leading-5 wrap-anywhere">
        {meta}
      </span>
    </span>
  );
}

type Preview = Pick<
  Decision,
  | "id"
  | "country"
  | "caseNumber"
  | "court"
  | "decisionDate"
  | "language"
  | "languageAlternates"
  | "headnote"
  | "slug"
>;
export function DecisionSummary({
  decision,
  showCourt = true,
}: {
  decision: Preview;
  showCourt?: boolean;
}) {
  const format = useFormatter();
  const subject = decisionHeadnoteText(decision.headnote).trim();
  const meta = [
    subject ? decision.caseNumber : null,
    showCourt ? decision.court : null,
    decision.decisionDate === null
      ? null
      : formatDecisionDate(decision.decisionDate, format),
  ].filter(Boolean);
  return decisionLinkElement({
    className: LAW_ROW_CLASS,
    children: (
      <LawSummary
        title={subject || decision.caseNumber}
        meta={<bdi>{meta.join(" · ")}</bdi>}
      />
    ),
    params: createCaseLawDecisionRouteParams({
      caseNumber: decision.caseNumber,
      country: decision.country,
      court: decision.court,
      decisionId: decision.id,
      language: decision.language,
      languageAlternates: decision.languageAlternates,
      slug: decision.slug,
    }),
  });
}
