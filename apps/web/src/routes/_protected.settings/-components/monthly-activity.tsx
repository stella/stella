import { useState } from "react";
import type { ReactNode } from "react";

import { useQueries, useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { Heading } from "@stll/ui/heading";
import { Popover, PopoverPanel, PopoverTrigger } from "@stll/ui/popover";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { SettingsPanel, SettingsSection } from "@stll/ui/settings";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { env } from "@/env";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { useDayReading } from "@/lib/organization/day-reading";
import { queryView } from "@/lib/query-view.logic";
import { organizationSettingsOptions } from "@/queries/organization-settings";

import { ActivityProtection } from "./monthly-activity-protection";
import {
  hasCurrentActivity,
  monthlyActivityOptions,
} from "./monthly-activity-query";
import type { ActivityReport } from "./monthly-activity-query";
import { ActivityResults } from "./monthly-activity-results";

type Audience = ActivityReport["audience"];
type Period = { value: string; label: string; short: string; name: string };
type Point = { period: Period; value: number | null };
function Withheld() {
  const [open, setOpen] = useState(false);
  const a = useTranslations("settings.organization.activity");
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-description={a("reason")}
        openOnHover
        onFocus={(event) => {
          if (event.currentTarget.matches(":focus-visible")) {
            setOpen(true);
          }
        }}
        render={
          <Button
            variant="plain"
            className="mb-2 w-max max-w-[calc(100%+0.5rem)]"
          />
        }
      >
        <span className="text-muted-foreground text-xs wrap-anywhere whitespace-normal">
          {a("hidden")}
        </span>
      </PopoverTrigger>
      <PopoverPanel initialFocus={false} className="max-w-60">
        {a("reason")}
      </PopoverPanel>
    </Popover>
  );
}
function History({ points }: { points: Point[] }) {
  const a = useTranslations("settings.organization.activity");
  const f = useFormatter();
  let max = 1;
  for (const point of points) {
    max = Math.max(max, point.value ?? 0);
  }
  return (
    <SettingsSection title={a("people")}>
      <SettingsPanel>
        <div className="flex h-32 items-end gap-2 border-b">
          {points.map(({ period, value }, index) => (
            <div
              key={period.value}
              className="flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1"
              role="group"
              aria-label={period.label}
            >
              {value === null ? (
                <Withheld />
              ) : (
                <>
                  <span className="max-w-full text-xs font-medium wrap-anywhere tabular-nums">
                    {f.number(value)}
                  </span>
                  <span
                    className="w-full max-w-10 rounded-t-sm"
                    style={{
                      height: `${(value / max) * 80}%`,
                      background:
                        index === points.length - 1
                          ? "var(--chart-1)"
                          : "var(--input)",
                    }}
                  />
                </>
              )}
            </div>
          ))}
        </div>
        <div className="mt-2 flex gap-2">
          {points.map(({ period }) => (
            <span
              className="text-muted-foreground min-w-0 flex-1 text-center text-xs"
              key={period.value}
            >
              {period.short}
            </span>
          ))}
        </div>
      </SettingsPanel>
    </SettingsSection>
  );
}

function MonthReport({
  audience,
  zone,
  protectedMode,
  people,
}: {
  audience: Audience;
  zone: string;
  protectedMode: boolean;
  people?: ReactNode;
}) {
  const t = useTranslations();
  const a = useTranslations("settings.organization.activity");
  const f = useFormatter();
  const user = useAuthenticatedUser();
  const [choice, setChoice] = useState<string | null>(null);
  const personalScope = protectedMode ? a("protectedScope") : a("visible");
  const firm = audience === "organization";
  const monthZone = firm && protectedMode ? "UTC" : zone;
  const latest = Temporal.PlainDate.from(useDayReading(monthZone).today)
    .toPlainYearMonth()
    .subtract({ months: firm ? 1 : 0 });
  const periodAt = (index: number) => {
    const month = latest.subtract({ months: index });
    const instant = month
      .toPlainDate({ day: 1 })
      .toZonedDateTime(monthZone).epochMilliseconds;
    return {
      value: month.toString(),
      label: f.dateTime(instant, {
        month: "long",
        year: "numeric",
        timeZone: monthZone,
      }),
      short: f.dateTime(instant, { month: "short", timeZone: monthZone }),
      name: f.dateTime(instant, { month: "long", timeZone: monthZone }),
    };
  };
  const options = Array.from({ length: 24 }, (_, index) => periodAt(index));
  const offset = Math.max(
    0,
    options.findIndex((option) => option.value === choice),
  );
  const selected = periodAt(offset);
  const periods = Array.from({ length: firm ? 6 : 1 }, (_, index) =>
    periodAt(offset + index),
  );
  const queries = useQueries({
    queries: periods.map(({ value }) =>
      monthlyActivityOptions({
        userId: user.id,
        organizationId: user.activeOrganizationId,
        audience,
        month: value,
        protectedMode,
      }),
    ),
  });
  const [current] = queries;
  if (!current) {
    return null;
  }
  const view = queryView(current);
  const report =
    view.type === "items" && hasCurrentActivity(current) ? view.items : null;
  let lead = firm ? a("firm") : a("own");
  if (report?.type === "activity") {
    lead =
      report.audience === "organization"
        ? a("lead", {
            people: report.contributors,
            month: selected.name,
          })
        : a("personalLead", {
            uses: a("times", { count: report.uses }),
            month: selected.name,
          });
  }
  const points = periods
    .flatMap((period, index) => {
      const result = queries[index];
      if (!result || !hasCurrentActivity(result) || !result.data) {
        return [];
      }
      const row = result.data;
      return [
        {
          period,
          value:
            row.type === "activity" && row.audience === "organization"
              ? row.contributors
              : null,
        },
      ];
    })
    .toReversed();
  const failed = queries.slice(1).find((result) => result.isError);
  return (
    <>
      <header className="flex flex-col items-start gap-4">
        <Heading level={1} variant="display" className="max-w-2xl">
          {lead}
        </Heading>
        <div className="flex flex-wrap items-center gap-3">
          <Select
            items={options}
            value={selected.value}
            onValueChange={(value) => {
              if (value !== null) {
                setChoice(value);
              }
            }}
          >
            <SelectTrigger
              aria-label={t("billing.timeReport.period")}
              className="w-auto min-w-40"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {options.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          {firm && protectedMode ? (
            <span className="text-muted-foreground text-sm">
              {a("protectedLabel")}
            </span>
          ) : null}
          <p className="text-muted-foreground text-sm">
            {firm ? a("shared") : personalScope}
          </p>
        </div>
      </header>
      <QueryViewFeedback view={view} />
      {failed ? <QueryViewFeedback view={queryView(failed)} /> : null}
      {firm && points.length === 6 ? <History points={points} /> : null}
      {firm && !protectedMode ? people : null}
      {report?.type === "withheld" ? (
        <p className="text-muted-foreground text-sm">{a("withheld")}</p>
      ) : null}
      {report?.type === "activity" ? (
        <ActivityResults
          key={selected.value}
          report={report}
          month={selected.value}
        />
      ) : null}
      {firm ? (
        <SettingsSection>
          <ActivityProtection enabled={protectedMode} />
        </SettingsSection>
      ) : null}
    </>
  );
}

function ActivityPanel({
  audience,
  people,
}: {
  audience: Audience;
  people?: ReactNode;
}) {
  const user = useAuthenticatedUser();
  const settings = queryView(
    useQuery(
      organizationSettingsOptions({
        organizationId: user.activeOrganizationId,
        userId: user.id,
      }),
    ),
  );
  return (
    <>
      <QueryViewFeedback view={settings} />
      {settings.type === "items" ? (
        <MonthReport
          audience={audience}
          zone={settings.items.timeZone}
          protectedMode={settings.items.protectAiActivity}
          people={people}
        />
      ) : null}
    </>
  );
}
export function MonthlyActivity({
  audience,
  people,
}: {
  audience: Audience;
  people?: ReactNode;
}) {
  const allowed = usePermissions(
    audience === "organization"
      ? { organizationSettings: ["update"] }
      : { chat: ["create"] },
  );
  if (!env.VITE_FEATURE_USAGE || !allowed) {
    return null;
  }
  return <ActivityPanel audience={audience} people={people} />;
}
