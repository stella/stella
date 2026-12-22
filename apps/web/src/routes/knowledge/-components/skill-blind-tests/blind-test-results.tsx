import { useState } from "react";

import { useTranslations } from "use-intl";

import type {
  SkillBlindTestContamination,
  SkillBlindTestDecision,
  SkillBlindTestMatch,
  SkillBlindTestResult,
  SkillBlindTestVerdict,
} from "@stll/api-contract/skill-blind-test";
import {
  blindTestDecisionOn,
  blindTestScore,
  blindTestStandings,
} from "@stll/api-contract/skill-blind-test-score";
import type {
  SkillBlindTestDecisions,
  SkillBlindTestStanding,
} from "@stll/api-contract/skill-blind-test-score";
import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "@stll/ui/menu";
import { ReviewStatusBadge } from "@stll/ui/review-status-badge";

import { MarkdownPreview } from "@/components/markdown-preview";
import { useFormatter } from "@/i18n/formatting-context";
import type { OpenSkillBlindTest } from "@/lib/knowledge/skill-blind-test-queries";

import { BlindTestContaminations } from "./blind-test-contaminations";
import {
  CAUSE_KEY,
  CORRECTED_VIEW,
  DECISION_KEY,
  repeatsPoint,
  resultsByUrgency,
  splitByDocuments,
  VERDICT_VIEW,
  viewsAgainst,
} from "./skill-blind-tests.logic";
import type { BlindTestActions } from "./use-blind-test-actions";

type BlindTestResultsProps = {
  contaminations: readonly SkillBlindTestContamination[];
  decide: BlindTestActions["decide"];
  decisions: SkillBlindTestDecisions;
  results: NonNullable<OpenSkillBlindTest["results"]>;
};

/** What the skill got, what it missed and why, the misses first. */
export const BlindTestResults = ({
  contaminations,
  decide,
  decisions,
  results: { extras, plainAnswer, results, skillAnswer },
}: BlindTestResultsProps) => {
  const tTests = useTranslations("knowledge.agentSkills.blindTests");
  const format = useFormatter();
  const { inDocuments, notInDocuments } = splitByDocuments(results, decisions);
  const score = blindTestScore(results, decisions);
  const rows = (shown: readonly SkillBlindTestResult[]) => (
    <ul className="divide-y rounded-xl border">
      {resultsByUrgency(shown).map((result) => (
        <ResultRow
          decide={decide}
          decision={blindTestDecisionOn(result, decisions)}
          key={result.point.id}
          result={result}
        />
      ))}
    </ul>
  );
  return (
    <div className="flex w-full flex-col gap-6">
      <div className="flex flex-col gap-2">
        {score.total === 0 ? (
          <h3 className="text-foreground text-base font-semibold">
            {tTests("noScore")}
          </h3>
        ) : (
          <div className="flex flex-col gap-1">
            <h3 className="text-foreground text-base font-semibold">
              {tTests("scoreWithSkill", {
                found: format.number(score.withSkill),
                total: format.number(score.total),
              })}
            </h3>
            {score.withoutSkill !== null && (
              <p className="text-muted-foreground text-sm">
                {tTests("scoreWithoutSkill", {
                  found: format.number(score.withoutSkill),
                  total: format.number(score.total),
                })}
              </p>
            )}
          </div>
        )}
        <BlindTestContaminations contaminations={contaminations} />
      </div>
      {inDocuments.length > 0 && rows(inDocuments)}
      {notInDocuments.length > 0 && (
        <section className="flex flex-col gap-2">
          {inDocuments.length > 0 && (
            <h4 className="text-foreground text-sm font-medium">
              {tTests("notInDocuments", { count: notInDocuments.length })}
            </h4>
          )}
          {rows(notInDocuments)}
        </section>
      )}
      {extras.length > 0 && (
        <section className="flex flex-col gap-2">
          <h4 className="text-foreground text-sm font-medium">
            {tTests("extras")}
          </h4>
          <ul className="divide-y rounded-xl border">
            {extras.map(({ quote, text }) => (
              <li
                className="flex flex-col gap-1 px-4 py-3"
                key={`${text}\n${quote}`}
              >
                <span className="text-sm text-pretty" dir="auto">
                  {text}
                </span>
                {!repeatsPoint(text, quote) && <Quote>{quote}</Quote>}
              </li>
            ))}
          </ul>
        </section>
      )}
      <div className="flex flex-col items-start gap-3">
        <Answer
          answer={skillAnswer}
          label={tTests("readAnswerWithSkill")}
          note={
            skillAnswer.filesOpened.length === 0
              ? tTests("noFilesOpened")
              : tTests("filesOpened", {
                  files: format.list(skillAnswer.filesOpened),
                })
          }
        />
        {plainAnswer !== null && (
          <Answer
            answer={plainAnswer}
            label={tTests("readAnswerWithoutSkill")}
            note={null}
          />
        )}
      </div>
    </div>
  );
};

const Quote = ({ children }: { children: string }) => (
  <q
    className="text-muted-foreground text-xs text-pretty wrap-break-word"
    dir="auto"
  >
    {children}
  </q>
);

type ResultRowProps = {
  decide: BlindTestActions["decide"];
  decision: SkillBlindTestDecision | null;
  result: SkillBlindTestResult;
};

const ResultRow = ({ decide, decision, result }: ResultRowProps) => {
  const { cause, point, withoutSkill, withSkill } = result;
  const t = useTranslations();
  const tTests = useTranslations("knowledge.agentSkills.blindTests");
  // The heading over the group already says why the others do not count.
  const { withSkill: standing } = blindTestStandings(result, decision);
  const isApart =
    cause?.type === "fact_not_in_documents" && standing === "not_counted";
  // Why the skill missed the point, while the point still counts as missed.
  const shownCause =
    isApart || (decision !== null && standing !== "not_found") ? null : cause;
  const isSaving = decide.isPending && decide.variables.pointId === point.id;
  return (
    <li className="flex flex-col gap-2 px-4 py-3">
      <div className="flex items-start gap-3">
        <span
          className="text-foreground min-w-0 flex-1 text-sm font-medium text-pretty wrap-break-word"
          dir="auto"
        >
          {point.text}
        </span>
        {!isApart && (
          <PointState
            decision={decision}
            standing={standing}
            verdict={withSkill.verdict}
          />
        )}
      </div>
      {shownCause !== null && (
        <p className="text-muted-foreground text-sm">
          {t(CAUSE_KEY[shownCause.type], { path: shownCause.path ?? "" })}
        </p>
      )}
      <Collapsible>
        <div className="-ms-2 flex flex-wrap items-center gap-x-1">
          <CollapsibleTrigger render={<Button size="xs" variant="ghost" />}>
            {tTests("compareWords")}
          </CollapsibleTrigger>
          <Menu>
            <MenuTrigger
              disabled={isSaving}
              render={<Button size="xs" variant="ghost" />}
            >
              {decision === null
                ? tTests("disagree")
                : tTests("yourView", { view: t(DECISION_KEY[decision]) })}
            </MenuTrigger>
            <MenuPopup>
              {viewsAgainst(withSkill.verdict).map((option) => (
                <MenuItem
                  key={option}
                  onClick={() =>
                    decide.mutate({ pointId: point.id, decision: option })
                  }
                >
                  {t(DECISION_KEY[option])}
                </MenuItem>
              ))}
              {decision !== null && (
                <>
                  <MenuSeparator />
                  <MenuItem
                    onClick={() =>
                      decide.mutate({ pointId: point.id, decision: null })
                    }
                  >
                    {tTests("takeBack")}
                  </MenuItem>
                </>
              )}
            </MenuPopup>
          </Menu>
        </div>
        <CollapsiblePanel>
          <div className="pt-2">
            <DetailsGrid labelWidth="lg" orientation="auto" variant="list">
              <DetailsItem label={tTests("outcome")}>
                {point.quote === null ? (
                  tTests("ownPoint")
                ) : (
                  <Quote>{point.quote}</Quote>
                )}
              </DetailsItem>
              <DetailsItem label={tTests("withSkill")}>
                <AnswerWords match={withSkill} />
              </DetailsItem>
              {withoutSkill !== null && (
                <DetailsItem label={tTests("withoutSkill")}>
                  <AnswerWords match={withoutSkill} />
                </DetailsItem>
              )}
            </DetailsGrid>
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </li>
  );
};

type PointStateProps = {
  decision: SkillBlindTestDecision | null;
  standing: SkillBlindTestStanding;
  verdict: SkillBlindTestVerdict;
};

/** The state that counts: the author's, with stella's own verdict beside it. */
const PointState = ({ decision, standing, verdict }: PointStateProps) => {
  const t = useTranslations();
  const tTests = useTranslations("knowledge.agentSkills.blindTests");
  const verdictLabel = t(VERDICT_VIEW[verdict].labelKey);
  const { labelKey, tone } =
    decision === null ? VERDICT_VIEW[verdict] : CORRECTED_VIEW[standing];
  return (
    <span className="flex max-w-1/2 shrink-0 flex-col items-end gap-1">
      <ReviewStatusBadge size="sm" tone={tone} variant="solid">
        {t(labelKey)}
      </ReviewStatusBadge>
      {decision !== null && (
        <span className="text-muted-foreground text-xs">
          {tTests("stellaVerdict", { verdict: verdictLabel })}
        </span>
      )}
    </span>
  );
};

/** The answer's own words on a point, or the verdict where it has none. */
const AnswerWords = ({
  match: { quote, verdict },
}: {
  match: SkillBlindTestMatch;
}) => {
  const t = useTranslations();
  return quote === null ? (
    <span className="text-muted-foreground">
      {t(VERDICT_VIEW[verdict].labelKey)}
    </span>
  ) : (
    <Quote>{quote}</Quote>
  );
};

type AnswerProps = {
  answer: { text: string };
  label: string;
  note: string | null;
};

const Answer = ({ answer: { text }, label, note }: AnswerProps) => {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <Collapsible className="w-full" onOpenChange={setIsOpen} open={isOpen}>
      <CollapsibleTrigger render={<Button size="sm" variant="outline" />}>
        {label}
      </CollapsibleTrigger>
      <CollapsiblePanel hiddenUntilFound={false}>
        <div className="mt-3 flex flex-col gap-3 rounded-xl border px-4 py-3">
          {note !== null && (
            <p className="text-muted-foreground text-xs">{note}</p>
          )}
          <div className="max-w-[80ch]" dir="auto">
            <MarkdownPreview>{text}</MarkdownPreview>
          </div>
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
};
