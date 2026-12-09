import { useTranslations } from "use-intl";

import type { OrganizationAiClientAccessMode } from "@stll/api-contract/ai-client-access";
import type { OrganizationRoleName } from "@stll/auth-model";
import { isOrganizationManagementRole } from "@stll/permissions";
import { Switch } from "@stll/ui/switch";

import { useUpdateMemberAiClientAccess } from "@/lib/organization/ai-client-access";

type MemberAiClientAccessCellProps = {
  memberId: string;
  memberName: string;
  role: OrganizationRoleName;
  /** The organization's policy, read only by owners and admins. */
  settings:
    | { mode: OrganizationAiClientAccessMode; allowedMemberIds: string[] }
    | undefined;
};

/**
 * Whether one member may connect AI assistants. Shown only while the
 * organization lets only the members it allows connect them.
 */
export const MemberAiClientAccessCell = ({
  memberId,
  memberName,
  role,
  settings,
}: MemberAiClientAccessCellProps) => {
  const t = useTranslations();
  const mutation = useUpdateMemberAiClientAccess(memberId);

  if (settings === undefined || settings.mode !== "allowed_members") {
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
      aria-label={t("organization.members.aiClientAccess", { memberName })}
      checked={settings.allowedMemberIds.includes(memberId)}
      disabled={mutation.isPending}
      disabledReason={t("common.saving")}
      onCheckedChange={(checked) => mutation.mutate(checked)}
      size="sm"
    />
  );
};
