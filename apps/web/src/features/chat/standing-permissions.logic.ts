import type { StandingPermission } from "@/features/chat/chat-agent-permissions";
import type { StandingToolGrant } from "@/features/chat/chat-tool-grants";
import type { QueryView } from "@/lib/query-view.logic";

type ProgramPermissions = {
  permissions: readonly StandingPermission[];
  organizationLimit: string;
};
type StepPermissions = { grants: readonly StandingToolGrant[] };

/** Everything the member lets AI do without asking, in every chat. */
export type StandingPermissions =
  | { type: "unknown" }
  /** At least one of the two lists could not be read. */
  | { type: "failed"; retry: () => Promise<unknown> }
  | {
      type: "known";
      grants: readonly StandingToolGrant[];
      permissions: readonly StandingPermission[];
      /** The organization keeps programs from using their permissions. */
      programsLimited: boolean;
    };

/** A list that could not be read, also when older rows are still held. */
const failedRead = <TData>(view: QueryView<TData, Error>) =>
  view.type === "error" ||
  (view.type === "items" && view.refetchError !== undefined)
    ? view.retry
    : undefined;

export const standingPermissions = ({
  programs,
  steps,
}: {
  programs: QueryView<ProgramPermissions, Error>;
  steps: QueryView<StepPermissions, Error>;
}): StandingPermissions => {
  const retryPrograms = failedRead(programs);
  const retrySteps = failedRead(steps);
  if (retryPrograms !== undefined || retrySteps !== undefined) {
    return {
      type: "failed",
      retry: async () => await Promise.all([retryPrograms?.(), retrySteps?.()]),
    };
  }
  if (programs.type !== "items" || steps.type !== "items") {
    return { type: "unknown" };
  }
  return {
    type: "known",
    grants: steps.items.grants,
    permissions: programs.items.permissions,
    programsLimited: programs.items.organizationLimit !== "none",
  };
};

/**
 * Whether Settings shows the list, so whether anything may lead there: it
 * holds something, or says that it could not be read.
 */
export const showsStandingPermissions = (list: StandingPermissions): boolean =>
  list.type === "failed" ||
  (list.type === "known" && list.grants.length + list.permissions.length > 0);
