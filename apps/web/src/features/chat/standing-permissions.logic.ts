import type { StandingPermission } from "@/features/chat/chat-agent-permissions";
import type { StandingToolGrant } from "@/features/chat/chat-tool-grants";
import type { QueryView } from "@/lib/query-view.logic";

/** One of the two reads the list is made of. */
export type StandingRead<Row> =
  | { type: "loaded"; rows: readonly Row[] }
  | {
      type: "failed";
      /** What an earlier read held; still true enough to show and remove. */
      rows: readonly Row[];
      retry: () => Promise<unknown>;
      retrying: boolean;
    };

export type ProgramPermission = {
  permission: StandingPermission;
  /** The organization keeps programs from using their permissions. */
  offByOrganization: boolean;
};

/** Everything the member lets AI do without asking, in every chat. */
export type StandingPermissions =
  /** A first read has not ended, so what stands where is not known yet. */
  | { type: "unknown" }
  | {
      type: "read";
      steps: StandingRead<StandingToolGrant>;
      programs: StandingRead<ProgramPermission>;
    };

/** A read as its query stands, and whether an earlier try already failed. */
type StandingQuery<TData> = {
  view: QueryView<TData, Error>;
  fetching: boolean;
  failedBefore: boolean;
  retry: () => Promise<unknown>;
};

const standingRead = <TData, Row>(
  { failedBefore, fetching, retry, view }: StandingQuery<TData>,
  rowsOf: (data: TData) => readonly Row[],
): StandingRead<Row> | undefined => {
  if (view.type === "items" && view.refetchError === undefined) {
    return { type: "loaded", rows: rowsOf(view.items) };
  }
  // Trying again leaves the failure standing, so that the rows beside it and
  // the button that was pressed stay where they are.
  if (view.type === "pending" && !failedBefore) {
    return undefined;
  }
  return {
    type: "failed",
    rows: view.type === "items" ? rowsOf(view.items) : [],
    retry,
    retrying: fetching,
  };
};

type ProgramPermissions = {
  permissions: readonly StandingPermission[];
  organizationLimit: string;
};

export const standingPermissions = (reads: {
  programs: StandingQuery<ProgramPermissions>;
  steps: StandingQuery<{ grants: readonly StandingToolGrant[] }>;
}): StandingPermissions => {
  const programs = standingRead(
    reads.programs,
    ({ organizationLimit, permissions }) =>
      permissions.map((permission) => ({
        permission,
        offByOrganization: organizationLimit !== "none",
      })),
  );
  const steps = standingRead(reads.steps, ({ grants }) => grants);
  return programs === undefined || steps === undefined
    ? { type: "unknown" }
    : { type: "read", programs, steps };
};

/** Tries again what failed, and only that; undefined when nothing did. */
export const failedStandingReads = (
  list: StandingPermissions,
): { retry: () => Promise<unknown>; retrying: boolean } | undefined => {
  if (list.type === "unknown") {
    return undefined;
  }
  const failed = [list.steps, list.programs].flatMap((read) =>
    read.type === "failed" ? [read] : [],
  );
  return failed.length === 0
    ? undefined
    : {
        retry: async () =>
          await Promise.all(failed.map(async ({ retry }) => await retry())),
        retrying: failed.some(({ retrying }) => retrying),
      };
};

/**
 * Whether Settings shows the list, so whether anything may lead there: it
 * holds something, or says that some of it could not be read.
 */
export const showsStandingPermissions = (list: StandingPermissions): boolean =>
  list.type === "read" &&
  (failedStandingReads(list) !== undefined ||
    list.steps.rows.length + list.programs.rows.length > 0);
