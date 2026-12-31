import { useState } from "react";

import { getRouteApi } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";

import { monthOf } from "@/components/billing/month.logic";
import { MonthNavigator } from "@/components/billing/period-navigator";
import { useTimeEntryDates } from "@/components/billing/use-time-entry-dates";
import { CollectionCreateContent } from "@/components/collection-toolbar.pending";
import { controlledDialog, frameDialog } from "@/components/frame-dialog";
import { usePermissions } from "@/hooks/use-permissions";
import { detached } from "@/lib/detached";
import { useDayReading } from "@/lib/organization/day-reading";
import { RATE_OWNER_SCOPE } from "@/lib/workspaces/queries/rate-owner";
import { MatterApprovalView } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/matter-approval-view";
import { PersonalTimesheet } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/personal-timesheet";

import { LogTimeDialog } from "./-components/billing/log-time";
import {
  MatterTimeTabs,
  useApprovesInMatter,
} from "./-components/billing/matter-time-tabs";
import { usePersonalTimesheet } from "./-components/billing/use-personal-timesheet";
import { MatterTimesheetsShell } from "./-timesheets.pending";

const route = getRouteApi("/_protected/workspaces/$workspaceId/timesheets");

const RateManagementDialog = frameDialog(async () => {
  const module = await import("@/components/billing/rate-management-dialog");
  return { default: module.RateManagementDialog };
}, controlledDialog("billing.rates.rateTables"));

const BillingCodesDialog = frameDialog(
  async () => {
    const module = await import("@/components/billing/billing-codes-dialog");
    return { default: module.BillingCodesDialog };
  },
  ({ onOpenChange }) => ({ close: () => onOpenChange(false) }),
);

export function TimesheetsPage() {
  const t = useTranslations();
  const canManageRates = usePermissions({ rate: ["create"] });
  const canManageBillingCodes = usePermissions({ billingCode: ["create"] });
  const canCreate = usePermissions({ timeEntry: ["create"] });
  const workspaceId = route.useParams({
    select: (params) => params.workspaceId,
  });
  const canApprove = useApprovesInMatter(workspaceId);
  const navigate = route.useNavigate();
  const requestedView = route.useSearch({ select: (search) => search.view });
  const view =
    canApprove && requestedView === "approvals" ? "approvals" : "personal";
  const requestedRates = route.useSearch({ select: (search) => search.rates });
  const rateDialogOpen = requestedRates === "manage" && canManageRates;
  const setRateDialogOpen = (open: boolean) => {
    detached(
      navigate({
        search: (previous) => ({
          ...previous,
          rates: open ? "manage" : undefined,
        }),
      }),
      "timesheets.manage-rates",
    );
  };
  const codesDialogOpen =
    route.useSearch({ select: (search) => search.codes }) === "manage" &&
    canManageBillingCodes;
  const setCodesDialogOpen = (open: boolean) => {
    detached(
      navigate({
        search: (previous) => ({
          ...previous,
          codes: open ? "manage" : undefined,
        }),
      }),
      "timesheets.manage-codes",
    );
  };
  const timezoneId = Temporal.Now.timeZoneId();
  const day = useDayReading(timezoneId);
  const { today } = day;
  const [date, setDate] = useState(today);
  const [logTime, setLogTime] = useState({ open: false, date: today });
  const openLogTime = (on: string) => setLogTime({ open: true, date: on });
  const { refusalOf } = useTimeEntryDates({ timezoneId, recordedDay: null });
  const logTimeRefusal = refusalOf(today);
  const timesheet = usePersonalTimesheet({
    canLog: canCreate,
    enabled: view === "personal",
    month: monthOf(date),
    today,
    workspaceId,
  });
  // The first entry is asked for on the page itself, and there is no month to
  // move to before it.
  const isInUse = view === "personal" && !timesheet.isUnused;

  return (
    <MatterTimesheetsShell
      create={
        isInUse &&
        canCreate && (
          <Button
            aria-label={t("common.logTime")}
            disabled={logTimeRefusal !== null}
            disabledReason={logTimeRefusal}
            onClick={() => openLogTime(today)}
            size="sm"
          >
            <CollectionCreateContent label={t("common.logTime")} />
          </Button>
        )
      }
      period={
        isInUse ? (
          <MonthNavigator date={date} day={day} onSelectDate={setDate} />
        ) : undefined
      }
      viewSwitch={<MatterTimeTabs active={view} workspaceId={workspaceId} />}
    >
      {view === "personal" ? (
        <PersonalTimesheet
          onLogTime={canCreate ? openLogTime : null}
          onShowDate={setDate}
          refusalOf={refusalOf}
          timesheet={timesheet}
          day={day}
          workspaceId={workspaceId}
        />
      ) : (
        <MatterApprovalView workspaceId={workspaceId} />
      )}
      <LogTimeDialog
        date={logTime.date}
        onLogged={setDate}
        onOpenChange={(open) => setLogTime((current) => ({ ...current, open }))}
        open={logTime.open}
        workspaceId={workspaceId}
      />
      {rateDialogOpen && (
        <RateManagementDialog
          onOpenChange={setRateDialogOpen}
          open
          owner={{ scope: RATE_OWNER_SCOPE.MATTER, workspaceId }}
        />
      )}
      {codesDialogOpen && (
        <BillingCodesDialog
          onOpenChange={setCodesDialogOpen}
          open
          owner={{ scope: RATE_OWNER_SCOPE.MATTER, workspaceId }}
        />
      )}
    </MatterTimesheetsShell>
  );
}
