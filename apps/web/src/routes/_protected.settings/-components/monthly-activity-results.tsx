import { useState } from "react";

import { useTranslations } from "use-intl";

import { parseDecimalToken } from "@stll/agent-input/numeric-token";
import { Button } from "@stll/ui/button";
import { CappedItems } from "@stll/ui/capped-items";
import { Collapsible, CollapsibleTrigger } from "@stll/ui/collapsible";
import { ListItem } from "@stll/ui/list";
import { MatterIcon } from "@stll/ui/matter-icon";
import { SettingsRow, SettingsSection } from "@stll/ui/settings";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { useFormatter } from "@/i18n/formatting-context";
import { downloadFile } from "@/lib/utils";

import { activityCsv } from "./monthly-activity-csv.logic";
import type { ActivityReport } from "./monthly-activity-query";

type Line = { label: string; value: string; detail?: string };
type Section = { title: string; rows: Line[] };

const readEstimate = (usd: string) =>
  parseDecimalToken(usd, { sign: "unsigned" }).unwrapOr(null);

function useEstimate() {
  const a = useTranslations("settings.organization.activity");
  const f = useFormatter();
  return (amount: number | null) => {
    if (amount === null) {
      return a("unpriced");
    }
    const currency = { style: "currency", currency: "USD" } as const;
    if (amount < 0.01) {
      return a("under", { amount: f.number(0.01, currency) });
    }
    return a("estimate", { amount: f.number(amount, currency) });
  };
}
function useSections(report: ActivityReport): Section[] {
  const t = useTranslations();
  const f = useFormatter();
  const a = useTranslations("settings.organization.activity");
  const formatEstimate = useEstimate();
  const purposes = {
    chat: t("navigation.chat"),
    case_law: t("search.kinds.caseLaw"),
    anonymise: t("settings.organization.anonymization.title"),
    doc_review: t("navigation.shortcutCategories.review"),
    background: a("background"),
    subagent: a("assistant"),
    transcription: a("transcription"),
  };
  const sections: Section[] = [
    {
      title: report.audience === "organization" ? a("firm") : a("own"),
      rows: [
        ...(report.audience === "organization"
          ? [{ label: a("people"), value: f.number(report.contributors) }]
          : []),
        { label: a("uses"), value: f.number(report.uses) },
      ],
    },
  ];
  if (report.purposes.length > 0) {
    sections.push({
      title: a("purpose"),
      rows: report.purposes.map((row) => ({
        label: purposes[row.purpose],
        value: f.number(row.uses),
      })),
    });
  }
  if (
    report.audience === "organization" &&
    (report.matters.length > 0 || report.otherUses !== undefined)
  ) {
    const rows: Line[] = report.matters.map((row) => ({
      label: row.name,
      value: f.number(row.uses),
    }));
    if (report.otherUses !== undefined) {
      rows.push({
        label: a("otherMatters"),
        value: f.number(report.otherUses),
      });
    }
    if (report.moreMatters) {
      rows.push({ label: a("limited"), value: "" });
    }
    sections.push({ title: a("matters"), rows });
  }
  const models = report.models;
  const rows: Line[] = [];
  if (models.type === "recorded") {
    for (const row of models.rows) {
      const measurement =
        row.tokens.type === "reported"
          ? a("tokens", { count: f.number(BigInt(row.tokens.total)) })
          : a("missing");
      let value: string;
      if (row.cost.type === "included") {
        value = a("included");
      } else if (row.cost.type === "no_price") {
        value = a("unpriced");
      } else {
        value = formatEstimate(readEstimate(row.cost.usd));
      }
      rows.push({
        label:
          row.provider === "desktop" && row.model === null
            ? a("desktop")
            : (row.model ?? a("custom")),
        detail: measurement,
        value,
      });
    }
  }
  if (
    models.type === "before_recording" ||
    (models.type === "recorded" && models.partial)
  ) {
    rows.push({
      label: models.type === "recorded" ? a("partial") : a("before"),
      value: "",
    });
  }
  if (models.type === "too_many_models" || models.type === "withheld") {
    rows.push({ label: a("unavailable"), value: "" });
  }
  if (rows.length > 0) {
    sections.push({ title: t("organization.aiConfig.prices.model"), rows });
  }
  return sections;
}

// Separate matters may have the same display name.
function distinctRows(rows: Line[]) {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    const occurrence = (seen.get(row.label) ?? 0) + 1;
    seen.set(row.label, occurrence);
    return { ...row, key: `${row.label}-${occurrence}` };
  });
}

export function ActivityResults({
  report,
  month,
}: {
  report: ActivityReport;
  month: string;
}) {
  const sections = useSections(report);
  const t = useTranslations();
  const a = useTranslations("settings.organization.activity");
  const f = useFormatter();
  const [showModels, setShowModels] = useState(false);
  const formatEstimate = useEstimate();
  const purposes = sections.find((section) => section.title === a("purpose"));
  const matters = sections.find((section) => section.title === a("matters"));
  const modelRows = sections.find(
    (section) => section.title === t("organization.aiConfig.prices.model"),
  );
  const models = report.models;
  const rows = models.type === "recorded" ? models.rows : [];
  const included = rows.filter((row) => row.cost.type === "included");
  const direct = rows.filter((row) => row.cost.type !== "included");
  const tokens = (items: typeof rows) => {
    let count = 0n;
    for (const row of items) {
      if (row.tokens.type !== "reported") {
        return a("missing");
      }
      count += BigInt(row.tokens.total);
    }
    return a("tokens", { count: f.number(count) });
  };
  let amount = 0;
  let priced = true;
  for (const row of direct) {
    const cost =
      row.cost.type === "estimated" ? readEstimate(row.cost.usd) : null;
    if (cost === null) {
      priced = false;
      break;
    }
    amount += cost;
  }
  const estimate = priced ? formatEstimate(amount) : a("unpriced");
  const personalScope = report.protectIndividuals
    ? a("protectedScope")
    : a("visible");
  const scope = report.scope === "all_matters" ? a("shared") : personalScope;
  const save = () => {
    const exportRows = sections.flatMap((section) =>
      section.rows.map((row) => [
        month,
        scope,
        section.title,
        row.label,
        row.detail ?? "",
        row.value,
      ]),
    );
    downloadFile(
      new Blob([activityCsv(exportRows)], { type: "text/csv;charset=utf-8" }),
      `ai-${report.audience}-${month}.csv`,
      "non-word",
    );
  };
  return (
    <>
      {purposes || matters ? (
        <div
          className={cn(
            purposes && matters
              ? "grid grid-cols-1 items-start gap-8 lg:grid-cols-2 lg:gap-6 [&>*]:min-w-0"
              : "min-w-0",
          )}
        >
          {purposes ? (
            <SettingsSection title={purposes.title}>
              {distinctRows(purposes.rows).map((row) => (
                <SettingsRow key={row.key} title={row.label}>
                  <bdi className="text-sm tabular-nums">{row.value}</bdi>
                </SettingsRow>
              ))}
            </SettingsSection>
          ) : null}
          {matters ? (
            <SettingsSection title={matters.title}>
              <CappedItems
                items={distinctRows(matters.rows)}
                limit={5}
                placement="list"
                labels={{
                  showLess: t("common.showLess"),
                  showMore: () => t("common.showMore"),
                }}
              >
                {(row) => (
                  <ListItem key={row.key}>
                    {row.value ? (
                      <MatterIcon
                        className="size-5 shrink-0"
                        matter={{ id: row.key, name: row.label, color: null }}
                      />
                    ) : null}
                    <TruncatedText className="min-w-0 flex-1 text-sm">
                      <bdi>{row.label}</bdi>
                    </TruncatedText>
                    <bdi className="text-sm tabular-nums">{row.value}</bdi>
                  </ListItem>
                )}
              </CappedItems>
            </SettingsSection>
          ) : null}
        </div>
      ) : null}
      {models.type === "before_recording" ? (
        <p className="text-muted-foreground text-sm">{a("before")}</p>
      ) : null}
      {models.type === "recorded" && modelRows ? (
        <Collapsible open={showModels} onOpenChange={setShowModels}>
          <SettingsSection
            title={a("costs")}
            description={models.partial ? a("partial") : undefined}
          >
            {included.length > 0 ? (
              <SettingsRow title={a("included")}>
                <bdi className="text-sm">{tokens(included)}</bdi>
              </SettingsRow>
            ) : null}
            {direct.length > 0 ? (
              <SettingsRow title={a("direct")} description={tokens(direct)}>
                <bdi className="text-sm tabular-nums">{estimate}</bdi>
              </SettingsRow>
            ) : null}
            <ListItem render={<CollapsibleTrigger />}>
              <span className="text-muted-foreground text-sm">
                {showModels ? t("common.hideDetails") : a("byModel")}
              </span>
            </ListItem>
            {showModels
              ? distinctRows(modelRows.rows)
                  .filter((row) => row.value !== "")
                  .map((row) => (
                    <SettingsRow
                      key={row.key}
                      title={<bdi>{row.label}</bdi>}
                      description={row.detail}
                    >
                      <bdi className="text-sm tabular-nums">{row.value}</bdi>
                    </SettingsRow>
                  ))
              : null}
          </SettingsSection>
        </Collapsible>
      ) : null}
      {models.type === "withheld" || models.type === "too_many_models" ? (
        <p className="text-muted-foreground text-sm">{a("unavailable")}</p>
      ) : null}
      <div className="flex justify-end">
        <Button variant="outline" size="sm" onClick={save}>
          {t("workspaces.views.exportCsv")}
        </Button>
      </div>
    </>
  );
}
