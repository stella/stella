import { useState } from "react";

import { useTranslations } from "use-intl";

import type { SkillBuildCheck } from "@stll/api-contract/skill-build";
import { Button } from "@stll/ui/button";
import {
  List,
  ListGroup,
  ListGroupDescription,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemStatus,
  ListItemTitle,
} from "@stll/ui/list";
import { ReviewDiffText } from "@stll/ui/review-diff-text";
import { diffWords } from "@stll/ui/review-word-diff";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@stll/ui/table";

import { useFormatter } from "@/i18n/formatting-context";
import { useMessageLocale } from "@/i18n/message-locale";
import {
  type SkillCorrection,
  summarizeChecks,
} from "@/routes/knowledge/-member/skill-build/skill-build.logic";

/** Corrections shown before the reader asks for the rest. */
const CORRECTIONS_SHOWN = 2;

/** How the skill's citations compare with their sources. */
export const SkillBuildChecks = ({
  checks,
}: {
  checks: readonly SkillBuildCheck[];
}) => {
  const t = useTranslations();
  const tNew = useTranslations("knowledge.agentSkills.create");
  const format = useFormatter();
  const locale = useMessageLocale();
  if (checks.length === 0) {
    return (
      <p className="text-muted-foreground text-sm">{tNew("checksEmpty")}</p>
    );
  }
  const summary = summarizeChecks(checks, locale);
  return (
    <>
      <h2 className="text-foreground text-base font-semibold">
        {tNew("checksSummary", {
          checked: format.number(summary.checked),
          total: format.number(summary.total),
        })}
      </h2>
      <div className="w-full overflow-hidden rounded-xl border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("common.folder")}</TableHead>
              <TableHead numeric>{tNew("checked")}</TableHead>
              <TableHead numeric>{tNew("corrected")}</TableHead>
              <TableHead numeric>{t("common.unverified")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {summary.folders.map((folder) => (
              <TableRow key={folder.folder}>
                <TableCell>
                  <bdi dir="ltr">{folder.folder}</bdi>
                </TableCell>
                <TableCell numeric>{format.number(folder.checked)}</TableCell>
                <TableCell numeric>{format.number(folder.corrected)}</TableCell>
                <TableCell numeric>
                  {format.number(folder.unverified)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {summary.corrected.length > 0 && (
        <CorrectedCitations corrected={summary.corrected} />
      )}
    </>
  );
};

const CorrectedCitations = ({
  corrected,
}: {
  corrected: readonly SkillCorrection[];
}) => {
  const t = useTranslations();
  const tNew = useTranslations("knowledge.agentSkills.create");
  const format = useFormatter();
  const [showsAll, setShowsAll] = useState(false);
  const shown = showsAll ? corrected : corrected.slice(0, CORRECTIONS_SHOWN);
  const hidden = corrected.length - shown.length;
  return (
    <ListGroup className="w-full">
      <ListGroupHeader>
        <ListGroupHeading>
          <ListGroupTitle>{tNew("correctedForYou")}</ListGroupTitle>
        </ListGroupHeading>
        <ListGroupDescription>
          {format.number(corrected.length)}
        </ListGroupDescription>
      </ListGroupHeader>
      <List>
        {shown.map((check) => (
          <CorrectedRow check={check} key={check.id} />
        ))}
        {hidden > 0 && (
          <ListItem
            render={
              <Button onClick={() => setShowsAll(true)} variant="plain" />
            }
          >
            <span className="text-muted-foreground text-sm">
              {t("common.showMoreCount", { count: format.number(hidden) })}
            </span>
          </ListItem>
        )}
      </List>
    </ListGroup>
  );
};

const CorrectedRow = ({ check }: { check: SkillCorrection }) => {
  const t = useTranslations();
  const [isComparing, setIsComparing] = useState(false);
  return (
    <ListItem>
      <ListItemStatus tone="success" />
      <ListItemContent>
        <ListItemTitle>{check.citation}</ListItemTitle>
        <ListItemDescription dir="ltr">{check.path}</ListItemDescription>
        {isComparing && (
          <p
            className="pt-1 text-sm wrap-break-word whitespace-pre-wrap"
            dir="auto"
          >
            <ReviewDiffText
              segments={diffWords(check.before, check.after).map(
                ({ token, type }) => ({ text: token, type }),
              )}
            />
          </p>
        )}
      </ListItemContent>
      <ListItemActions>
        <Button
          aria-expanded={isComparing}
          onClick={() => setIsComparing((current) => !current)}
          size="sm"
          variant="ghost"
        >
          {t("fileDetail.compare")}
        </Button>
      </ListItemActions>
    </ListItem>
  );
};
