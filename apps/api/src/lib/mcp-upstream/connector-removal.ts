import { and, eq } from "drizzle-orm";

import { rootDb } from "@/api/db/root";
import { mcpConnectors } from "@/api/db/schema";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  withAggregateLock,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { removeMcpConnections } from "@/api/lib/mcp-upstream/connection-removal";

type RemoveMcpConnectorOptions = {
  organizationId: SafeId<"organization">;
  slug: string;
  recordAuditEvent: AuditRecorder;
};

/**
 * Removes an organization's own connector and every member's connection to it.
 * An administrator's own database access ends at their own connections, so this
 * runs on the owner connection, bound to the organization's one connector.
 * Returns null when the organization has no such connector.
 */
export const removeMcpConnector = async (
  { organizationId, slug, recordAuditEvent }: RemoveMcpConnectorOptions,
  database: Pick<typeof rootDb, "transaction"> = rootDb,
): Promise<{ slug: string } | null> =>
  await withAggregateTransaction(database, async (tx) => {
    const [connector] = await tx
      .select({ id: mcpConnectors.id })
      .from(mcpConnectors)
      .where(
        and(
          eq(mcpConnectors.slug, slug),
          eq(mcpConnectors.organizationId, organizationId),
        ),
      )
      .limit(1);
    if (connector === undefined) {
      return null;
    }
    // The lock holds off a member who is connecting until the connector is gone.
    const lock = await withAggregateLock({
      aggregate: "mcpConnector",
      id: { id: connector.id, organizationId },
      mode: "update",
      tx,
    });
    if (lock.status !== "locked") {
      return null;
    }
    await removeMcpConnections(tx, {
      scope: "connector",
      connectorId: connector.id,
      organizationId,
    });
    await tx.delete(mcpConnectors).where(eq(mcpConnectors.id, connector.id));
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.DELETE,
      resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
      resourceId: organizationId,
      metadata: { field: "mcpConnector", slug },
    });
    return { slug };
  });
