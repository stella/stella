import { useTranslations } from "use-intl";

import type { OrganizationRoleName } from "@stll/auth-model";
import { isOrganizationManagementRole } from "@stll/permissions";
import { settingsRowIds } from "@stll/ui/settings";
import { Switch } from "@stll/ui/switch";

import type { useUpdateMemberAiClientAccess } from "@/lib/organization/ai-client-access";

type MemberAiClientAccessCellProps = {
  memberId: string;
  rowId: string;
  label: string;
  disconnects: boolean;
  mutation: ReturnType<typeof useUpdateMemberAiClientAccess>;
  role: OrganizationRoleName;
  /** The members an owner or admin allowed; read only by them. */
  allowedMemberIds: ReadonlySet<string> | undefined;
};

/**
 * Whether one member may connect AI assistants once the organization lets
 * only the members it allows connect them. Shown in both modes, so an owner
 * or admin can allow members before limiting access.
 */
export const MemberAiClientAccessCell = ({
  memberId,
  rowId,
  label,
  disconnects,
  mutation,
  role,
  allowedMemberIds,
}: MemberAiClientAccessCellProps) => {
  const t = useTranslations();

  if (allowedMemberIds === undefined) {
    return null;
  }

  if (isOrganizationManagementRole(role)) {
    return (
      <span className="text-muted-foreground text-xs">
        {t("organization.members.billingAccessIncludedInRole")}
      </span>
    );
  }

  return (
    <Switch
      aria-label={label}
      aria-describedby={
        disconnects ? settingsRowIds(rowId).description : undefined
      }
      checked={allowedMemberIds.has(memberId)}
      disabled={mutation.isPending}
      disabledReason={t("common.saving")}
      onCheckedChange={(checked) => mutation.mutate(checked)}
      size="sm"
    />
  );
};
