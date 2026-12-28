import { Result } from "better-result";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { authorizeOrganizationPermissionReplayWith } from "@/api/lib/idempotency/organization-replay-authorization";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { selectVisibleSignalInTransaction } from "@/api/lib/signals/read";

type SignalReplayAuthorizationOptions = {
  scopedDb: ScopedDb;
  session: { activeOrganizationId: SafeId<"organization"> };
  user: { id: SafeId<"user"> };
  memberRole: AuthorizedMemberRole;
  params: { signalId: SafeId<"signal"> };
};

/** The signal, for a member who may resolve it as their role stands now. */
export const loadResolvableSignal = async ({
  params: { signalId },
  ...context
}: SignalReplayAuthorizationOptions) =>
  await authorizeOrganizationPermissionReplayWith(
    context,
    { signal: ["resolve"] },
    async ({ tx, memberRole }) => {
      const rows = await selectVisibleSignalInTransaction({
        tx,
        organizationId: context.session.activeOrganizationId,
        memberRole,
        signalId,
      });
      const signal = rows.at(0);
      return signal === undefined
        ? Result.err(
            new HandlerError({
              status: 404,
              code: "not_found",
              message: "Signal not found",
            }),
          )
        : Result.ok(signal);
    },
  );

/** A stored answer holds the signal, so a replay needs what the write needs. */
export const authorizeSignalReplay = async (
  context: SignalReplayAuthorizationOptions,
) => (await loadResolvableSignal(context)).map(() => undefined);
