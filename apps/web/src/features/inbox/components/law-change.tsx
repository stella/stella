import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import type { SIGNAL_KIND, SignalEvidence } from "@stll/api-contract/signals";
import { UserText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";
import { GitPullRequestIcon, SkillIcon } from "@stll/ui/icons";

import { LawSuggestionWait } from "@/components/law-suggestion-wait";
import { useFormatter } from "@/i18n/formatting-context";
import type { InboxSignalDetail } from "@/lib/inbox/queries";
import { formatValidityDate } from "@/lib/statutes/statute-format";

type LawChangeProps = {
  evidence: Extract<SignalEvidence, { kind: typeof SIGNAL_KIND.LAW_CHANGE }>;
};

export const LawChangeSummary = ({ evidence }: LawChangeProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const date = formatValidityDate(evidence.inForce, format);
  return (
    <>
      {date !== null && (
        <span className="block">{t("lawHome.inForceFrom", { date })}</span>
      )}
      {t.rich("inbox.lawChange.affected", {
        count: evidence.passageCount,
        skillName: evidence.skillName,
        bdi: (chunks) => <UserText>{chunks}</UserText>,
      })}
    </>
  );
};

export const OpenAffectedSkill = ({ evidence }: LawChangeProps) => {
  const t = useTranslations();
  const { proposalId } = evidence;
  return (
    <Button
      render={
        <Link
          params={{ skillId: evidence.skillId }}
          search={proposalId === null ? {} : { proposalId }}
          to="/knowledge/tools/skills/$skillId"
        />
      }
      size="sm"
      variant="outline"
    >
      {proposalId === null ? <SkillIcon /> : <GitPullRequestIcon />}
      {proposalId === null
        ? t("inbox.lawChange.openSkill")
        : t("common.openProposal")}
    </Button>
  );
};

type LawChangeEvidenceProps = LawChangeProps & {
  waitsForComputerUntil: InboxSignalDetail["waitsForComputerUntil"];
};

export const LawChangeEvidence = ({
  evidence,
  waitsForComputerUntil,
}: LawChangeEvidenceProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const date = formatValidityDate(evidence.inForce, format);
  return (
    <div className="flex flex-col items-start gap-3">
      <DetailsGrid orientation="vertical" variant="list">
        <DetailsItem label={t("inbox.evidence.previous")}>
          <UserText as="p" className="wrap-anywhere whitespace-pre-wrap">
            {evidence.previously}
          </UserText>
        </DetailsItem>
        <DetailsItem label={t("inbox.evidence.current")}>
          <UserText as="p" className="wrap-anywhere whitespace-pre-wrap">
            {evidence.now}
          </UserText>
        </DetailsItem>
        {date !== null && (
          <DetailsItem label={t("billing.rates.effectiveFrom")}>
            {date}
          </DetailsItem>
        )}
        {evidence.transitional !== null && (
          <DetailsItem label={t("inbox.lawChange.transitional")}>
            <UserText as="p" className="wrap-anywhere whitespace-pre-wrap">
              {evidence.transitional}
            </UserText>
          </DetailsItem>
        )}
      </DetailsGrid>
      <LawSuggestionWait
        className="text-muted-foreground text-xs"
        until={waitsForComputerUntil}
      />
      <OpenAffectedSkill evidence={evidence} />
    </div>
  );
};
