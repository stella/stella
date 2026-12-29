import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import { useMissingRateFieldMessage } from "@/components/billing/use-time-entry-rate";
import { usePermissions } from "@/hooks/use-permissions";
import { detached } from "@/lib/detached";

type MissingRateNoticeProps = {
  id: string;
  matterId: string;
  size: "default" | "sm";
  /** Null where nothing is left to try again. */
  onRetry: (() => Promise<void>) | null;
};

export const MissingRateNotice = ({
  id,
  matterId,
  size,
  onRetry,
}: MissingRateNoticeProps) => {
  const t = useTranslations();
  const message = useMissingRateFieldMessage();
  const canManageRates = usePermissions({ rate: ["create"] });
  return (
    <div className="flex flex-col gap-2" role="alert" id={id}>
      <p className="text-destructive text-sm">{message}</p>
      <div className="flex flex-wrap gap-2 empty:hidden">
        {onRetry !== null && (
          <Button
            onClick={() => detached(onRetry(), "missing-rate-notice.retry")}
            size={size}
            type="button"
            variant="ghost"
          >
            {t("common.retry")}
          </Button>
        )}
        {canManageRates && (
          <Button
            render={
              <Link
                params={{ workspaceId: matterId }}
                search={{ rates: "manage" }}
                to="/workspaces/$workspaceId/timesheets"
              />
            }
            size={size}
            variant="outline"
          >
            {t("billing.rates.addRate")}
          </Button>
        )}
      </div>
    </div>
  );
};
