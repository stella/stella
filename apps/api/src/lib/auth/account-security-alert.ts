import type { SecurityAlertEvent } from "@stll/transactional/emails/account-security-alert";

import { isManagementRole } from "@/api/lib/permission-authorization";

export const twoFactorCompletionAlertEvent = (
  path: string | undefined,
): SecurityAlertEvent | null => {
  switch (path) {
    case "/two-factor/enable":
      return { type: "two-factor-enabled" };
    case "/two-factor/disable":
      return { type: "two-factor-disabled" };
    case "/two-factor/generate-backup-codes":
      return { type: "two-factor-backup-codes-regenerated" };
    default:
      return null;
  }
};

export const organizationRoleElevationAlertEvent = ({
  organizationName,
  previousRole,
  newRole,
}: {
  organizationName: string;
  previousRole: string;
  newRole: string;
}): SecurityAlertEvent | null => {
  if (newRole === previousRole) {
    return null;
  }
  if (isManagementRole(newRole)) {
    return {
      type: "organization-role-elevated",
      organizationName,
      role: newRole,
    };
  }
  return null;
};

type SendAccountSecurityAlertDependencies = {
  isLocalDev: () => boolean;
  isTransactionalEmailConfigured: () => boolean;
  sendAlert: (email: string, event: SecurityAlertEvent) => void;
};

type DispatchAccountSecurityAlertOptions = {
  email: string | null | undefined;
  event: SecurityAlertEvent | null;
  dependencies: SendAccountSecurityAlertDependencies;
};

export const dispatchAccountSecurityAlert = ({
  email,
  event,
  dependencies,
}: DispatchAccountSecurityAlertOptions): void => {
  if (
    event === null ||
    typeof email !== "string" ||
    email === "" ||
    dependencies.isLocalDev() ||
    !dependencies.isTransactionalEmailConfigured()
  ) {
    return;
  }
  dependencies.sendAlert(email, event);
};
