import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { AUDIT_CHANGES_STATUS } from "@stll/api-contract/audit-log";
import {
  Accordion,
  AccordionItem,
  AccordionPanel,
  AccordionTrigger,
} from "@stll/ui/accordion";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ArrowRightIcon } from "@stll/ui/icons";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@stll/ui/table";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import type { fetchAuditLogs } from "@/routes/_protected.settings/organization/-queries/audit-logs";

import {
  auditChangeHighlight,
  auditChangeRows,
  formatAuditValue,
  isStructuredAuditValue,
} from "./audit-change-details.logic";
import type { AuditChangeRow } from "./audit-change-details.logic";
import { auditFieldLabelKey, fieldLabel } from "./audit-display-projection";

type AuditChangeDetailsProps = Pick<
  Awaited<ReturnType<typeof fetchAuditLogs>>["items"][number],
  "changes" | "changesStatus"
>;

/** A changed field's name: translated where it has one, else as recorded. */
const AuditFieldName = ({ field }: { field: string }) => {
  const t = useTranslations();
  const label = auditFieldLabelKey(field);
  return label === null ? <bdi>{fieldLabel(field)}</bdi> : t(label);
};

type AuditChangeSummaryProps = AuditChangeDetailsProps & { action: string };

/** The closed row's one line about a change; an entry may have none. */
export const AuditChangeSummary = ({
  action,
  changes,
  changesStatus,
}: AuditChangeSummaryProps) => {
  const t = useTranslations();
  const highlight = auditChangeHighlight({ action, changes, changesStatus });
  if (highlight === null) {
    return null;
  }
  const emptyValue = t("settings.organization.auditLogsEmptyValue");
  return (
    <span className="flex min-w-0 items-baseline gap-2">
      <TruncatedText>
        {t(highlight.label)}: <bdi>{highlight.before ?? emptyValue}</bdi>{" "}
        <DirectionalIcon
          className="inline size-3 align-baseline"
          icon={ArrowRightIcon}
        />
        <span className="sr-only">
          {t("settings.organization.auditLogsChangedTo")}
        </span>{" "}
        <bdi>{highlight.after ?? emptyValue}</bdi>
      </TruncatedText>
      {highlight.more > 0 && (
        <span className="shrink-0">
          {t("settings.organization.auditLogsMoreChanges", {
            count: highlight.more,
          })}
        </span>
      )}
    </span>
  );
};

/** Every changed field with its value before and after. */
export const AuditChangeDetails = ({
  changes,
  changesStatus,
}: AuditChangeDetailsProps) => {
  const t = useTranslations();
  switch (changesStatus) {
    case AUDIT_CHANGES_STATUS.unrecognizedResource:
      return (
        <p className="text-muted-foreground">
          {t("common.detailsHiddenUnrecognizedResource")}
        </p>
      );
    case AUDIT_CHANGES_STATUS.featureUnavailable:
      return (
        <p className="text-muted-foreground">
          {t("common.detailsHiddenFeatureUnavailable")}
        </p>
      );
    case AUDIT_CHANGES_STATUS.visible: {
      const rows = auditChangeRows(changes);
      if (rows.length === 0) {
        return (
          <p className="text-muted-foreground">
            {t("settings.organization.auditLogsNoChanges")}
          </p>
        );
      }
      return (
        <div className="flex flex-col gap-2">
          <Table className="table-fixed" scroll="parent">
            <TableHeader>
              <TableRow>
                <TableHead className="w-1/4">
                  {t("chat.toolCall.field")}
                </TableHead>
                <TableHead>
                  {t("settings.organization.auditLogsBefore")}
                </TableHead>
                <TableHead>
                  {t("settings.organization.auditLogsAfter")}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <AuditChangeDetailRow key={row.field} row={row} />
              ))}
            </TableBody>
          </Table>
          <Accordion>
            <AccordionItem value="raw-changes">
              <AccordionTrigger size="compact">
                {t("common.details")}
              </AccordionTrigger>
              <AccordionPanel keepMounted size="compact">
                <pre className="font-mono text-xs whitespace-pre-wrap">
                  <bdi>{JSON.stringify(changes, null, 2)}</bdi>
                </pre>
              </AccordionPanel>
            </AccordionItem>
          </Accordion>
        </div>
      );
    }
    default:
      changesStatus satisfies never;
      return panic("Audit changes require a supported status");
  }
};

// Values wrap inside their column; the shared cell keeps one line by default.
const DETAIL_CELL_CLASS = "align-top leading-normal whitespace-normal";

const AuditChangeDetailRow = ({ row }: { row: AuditChangeRow }) => (
  <TableRow>
    <TableCell className={cn(DETAIL_CELL_CLASS, "wrap-anywhere")}>
      <AuditFieldName field={row.field} />
    </TableCell>
    {row.type === "diff" ? (
      <>
        <TableCell className={DETAIL_CELL_CLASS}>
          <AuditValue value={row.before} />
        </TableCell>
        <TableCell className={DETAIL_CELL_CLASS}>
          <AuditValue value={row.after} />
        </TableCell>
      </>
    ) : (
      <TableCell className={DETAIL_CELL_CLASS} colSpan={2}>
        <AuditValue value={row.value} />
      </TableCell>
    )}
  </TableRow>
);

const AuditValue = ({ value }: { value: unknown }) => {
  const t = useTranslations();
  const text = formatAuditValue(value);
  if (text === null) {
    return (
      <span className="text-muted-foreground">
        {t("settings.organization.auditLogsEmptyValue")}
      </span>
    );
  }
  if (isStructuredAuditValue(value)) {
    return (
      <pre className="bg-muted/50 rounded-md p-2 font-mono wrap-anywhere whitespace-pre-wrap">
        <bdi>{text}</bdi>
      </pre>
    );
  }
  return (
    <span className="wrap-anywhere whitespace-pre-wrap">
      <bdi>{text}</bdi>
    </span>
  );
};
