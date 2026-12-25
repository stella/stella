import { panic, TaggedError } from "better-result";

import type { SnapshotSafeDb } from "@/api/db/scoped";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import { interceptSafeDb } from "@/api/tests/helpers/intercept-safe-db";

class RolledBackForChange extends TaggedError("RolledBackForChange")<{
  message: string;
}> {}

/**
 * A handle and a recorder on which `change` commits between everything a
 * handler read and the write it audits with an event `isAudited` picks out.
 * That write's transaction is found by running it once: it is rolled back,
 * `change` commits, and it runs again, as a retried transaction does.
 * `recorded` answers the events of the transactions that committed.
 */
export const changeBeforeAuditedWrite = <TTransaction>({
  base,
  change,
  isAudited,
}: {
  base: SnapshotSafeDb<TTransaction>;
  change: () => Promise<unknown>;
  isAudited: (event: AuditEvent) => boolean;
}) => {
  const eventsByTransaction = new Map<unknown, AuditEvent[]>();
  const committed: AuditEvent[] = [];
  let changed = false;

  const safeDb = interceptSafeDb(base, (run) => async (operation, retry) => {
    let events: AuditEvent[] = [];
    const found = { theWrite: false };
    const attempt = async () =>
      await run(async (tx) => {
        events = [];
        eventsByTransaction.set(tx, events);
        const value = await operation(tx);
        found.theWrite = !changed && events.some(isAudited);
        if (found.theWrite) {
          throw new RolledBackForChange({
            message: "Runs again on the change",
          });
        }
        return value;
      }, retry);

    let result = await attempt();
    if (found.theWrite) {
      changed = true;
      await change();
      result = await attempt();
    }
    if (result.isOk()) {
      committed.push(...events);
    }
    return result;
  });

  const recordAuditEvent: AuditRecorder = (tx, event) => {
    const events =
      eventsByTransaction.get(tx) ??
      panic("An audit event was recorded outside this handle's transactions");
    events.push(...(Array.isArray(event) ? event : [event]));
  };

  return {
    recordAuditEvent,
    recorded: () => committed.filter(isAudited),
    /** Whether the write was reached, so `change` came before it. */
    reached: () => changed,
    safeDb,
  };
};
