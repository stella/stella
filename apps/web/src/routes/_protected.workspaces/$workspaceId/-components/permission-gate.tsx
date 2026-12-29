import type { ReactElement, ReactNode } from "react";

import { panic } from "better-result";

import type { PermissionInput } from "@stll/permissions";

import { usePermissionGrant } from "@/hooks/use-permission-grant";
import type { PermissionGrant } from "@/lib/organization/permissions/permission-grant";

type PermissionGateProps<P> = {
  permissions: P;
  /** Shown while the member's role loads. */
  pending: ReactElement | null;
  /** Shown to a member without the permissions, usually a way back. */
  denied: ReactElement | null;
  children: (grant: PermissionGrant<P>) => ReactNode;
};

/**
 * Hands a page the grant its reads ask for, for as long as the member holds
 * it. A route checks the same permissions before it opens, but only once.
 */
export const PermissionGate = <const P extends PermissionInput>({
  permissions,
  pending,
  denied,
  children,
}: PermissionGateProps<P>) => {
  const access = usePermissionGrant(permissions);
  switch (access.type) {
    case "pending":
      return pending;
    case "denied":
      return denied;
    case "granted":
      return <>{children(access.grant)}</>;
    default:
      access satisfies never;
      return panic("Unhandled permission state");
  }
};
