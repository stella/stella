import { Link, useMatch } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { BanknoteIcon, FilePlus2Icon, TagsIcon } from "@stll/ui/icons";
import { MenuItem, MenuSeparator } from "@stll/ui/menu";

import { usePermissionGrant } from "@/hooks/use-permission-grant";
import { usePermissions } from "@/hooks/use-permissions";
import { INVOICE_PREFILL_PERMISSION } from "@/lib/organization/permissions/permission-grant";

/**
 * What the open billing page can do beside its main action, first in the
 * matter's one menu. Each is an address of the page, which opens the dialog.
 */
export const MatterBillingMenuItems = () => {
  const timesheets = useMatch({
    from: "/_protected/workspaces/$workspaceId/timesheets",
    shouldThrow: false,
  });
  const invoices = useMatch({
    from: "/_protected/workspaces/$workspaceId/invoices",
    shouldThrow: false,
  });
  if (timesheets !== undefined) {
    return <TimesheetItems workspaceId={timesheets.params.workspaceId} />;
  }
  if (invoices !== undefined) {
    return <InvoicesItems workspaceId={invoices.params.workspaceId} />;
  }
  return null;
};

const TimesheetItems = ({ workspaceId }: { workspaceId: string }) => {
  const t = useTranslations("billing");
  const canManageRates = usePermissions({ rate: ["create"] });
  const canManageCodes = usePermissions({ billingCode: ["create"] });
  if (!canManageRates && !canManageCodes) {
    return null;
  }
  return (
    <>
      {canManageRates && (
        <MenuItem
          render={
            <Link
              params={{ workspaceId }}
              from="/workspaces/$workspaceId/timesheets"
              search={(previous) => ({ view: previous.view, rates: "manage" })}
              to="/workspaces/$workspaceId/timesheets"
            />
          }
        >
          <BanknoteIcon />
          {t("rates.rates")}
        </MenuItem>
      )}
      {canManageCodes && (
        <MenuItem
          render={
            <Link
              params={{ workspaceId }}
              from="/workspaces/$workspaceId/timesheets"
              search={(previous) => ({ view: previous.view, codes: "manage" })}
              to="/workspaces/$workspaceId/timesheets"
            />
          }
        >
          <TagsIcon />
          {t("codes.manageCodes")}
        </MenuItem>
      )}
      <MenuSeparator />
    </>
  );
};

const InvoicesItems = ({ workspaceId }: { workspaceId: string }) => {
  const t = useTranslations("billing.invoices");
  const canCreate = usePermissionGrant(INVOICE_PREFILL_PERMISSION);
  if (canCreate.type !== "granted") {
    return null;
  }
  return (
    <>
      <MenuItem
        render={
          <Link
            params={{ workspaceId }}
            search={(previous) => ({
              documentType: previous.documentType,
              advance: "new",
            })}
            to="/workspaces/$workspaceId/invoices"
          />
        }
      >
        <FilePlus2Icon />
        {t("newAdvance")}
      </MenuItem>
      <MenuSeparator />
    </>
  );
};
