import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Temporal } from "@stll/time";
import { LinkRow } from "@stll/ui/rows";
import { RowsSection } from "@stll/ui/rows-shell";

import { env } from "@/env";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { useDayReading } from "@/lib/organization/day-reading";
import { organizationSettingsOptions } from "@/queries/organization-settings";

import {
  hasCurrentActivity,
  monthlyActivityOptions,
} from "./monthly-activity-query";

type Props = { audience: "organization" | "self" };
function ActivityTotal({
  audience,
  zone,
  protectedMode,
}: Props & { zone: string; protectedMode: boolean }) {
  const user = useAuthenticatedUser();
  const a = useTranslations("settings.organization.activity");
  const f = useFormatter();
  const firm = audience === "organization";
  const monthZone = firm && protectedMode ? "UTC" : zone;
  const month = Temporal.PlainDate.from(useDayReading(monthZone).today)
    .toPlainYearMonth()
    .subtract({ months: firm ? 1 : 0 });
  const label = f.dateTime(
    month.toPlainDate({ day: 1 }).toZonedDateTime(monthZone).epochMilliseconds,
    { month: "long", year: "numeric", timeZone: monthZone },
  );
  const report = useQuery(
    monthlyActivityOptions({
      audience,
      summary: true,
      protectedMode,
      month: month.toString(),
      userId: user.id,
      organizationId: user.activeOrganizationId,
    }),
  );
  let value: string | undefined;
  if (hasCurrentActivity(report)) {
    value =
      report.data?.type === "summary"
        ? a("times", { count: report.data.uses })
        : a("hidden");
  }
  return (
    <RowsSection>
      <LinkRow
        link={
          <Link
            to={
              firm
                ? "/settings/organization/activity"
                : "/settings/account/activity"
            }
          />
        }
        title={a("link")}
        description={label}
        value={value}
      />
    </RowsSection>
  );
}
export function ActivityLink({ audience }: Props) {
  const allowed = usePermissions(
    audience === "organization"
      ? { organizationSettings: ["update"] }
      : { chat: ["create"] },
  );
  const user = useAuthenticatedUser();
  const enabled = allowed && env.VITE_FEATURE_USAGE;
  const settings = useQuery({
    ...organizationSettingsOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }),
    enabled,
  });
  return enabled && settings.isSuccess ? (
    <ActivityTotal
      protectedMode={settings.data.protectAiActivity}
      zone={settings.data.timeZone}
      audience={audience}
    />
  ) : null;
}
