import { panic } from "better-result";

import { isRecord } from "@/api/lib/type-guards";

import { readConstraintCompletion } from "./online-constraint-completion";
import {
  ensureTenantKey,
  readTenantKeyState,
  validateOnlineConstraints,
} from "./online-ddl";
import type { OnlineConstraintValidation, TenantKey } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";
import { INVOICE_TENANT_UNIQUE_INDEX } from "./online-unique-indexes";

/** A credit note's original invoice is in its own organization. */
export const INVOICE_TENANT_KEY = {
  tableName: "invoices",
  index: INVOICE_TENANT_UNIQUE_INDEX,
  attachUnique: true,
  foreignKey: {
    name: "invoices_original_organization_fk",
    column: "original_invoice_id",
    onDelete: "no_action",
  },
  // Finalized: the booting release reads these constraints.
  whenBlocked: "refuse",
} as const satisfies TenantKey;

/** Indexes are ready before repairs; startup refuses a blocked installation. */
export const CLIENT_INVOICE_TENANT_KEY = {
  introducedBy: "20261026220000_client_invoices",
  name: "client-invoice-tenant-key",
  needsIndexes: [INVOICE_TENANT_KEY.index.name],
  readCompletion: async (connection) => {
    const state = await readTenantKeyState(connection, INVOICE_TENANT_KEY);
    switch (state.type) {
      case "installed":
        return { type: "complete" };
      case "blocked":
        return panic(state.reason);
      case "missing":
        return {
          type: "incomplete",
          reason: "Invoice tenant constraints are not installed",
        };
      default:
        state satisfies never;
        return panic("Unexpected invoice tenant key state");
    }
  },
  repair: async (connection, tables) =>
    await ensureTenantKey({
      connection,
      tables,
      key: INVOICE_TENANT_KEY,
      step: "client-invoice-tenant-key",
    }),
} satisfies OnlineRepair;

const CLIENT_BACKFILL_BATCH_SIZE = 500;
const PENDING_CLIENT_INVOICES = `SELECT i.id FROM public.invoices i JOIN public.workspaces w ON w.id=i.workspace_id AND w.organization_id=i.organization_id WHERE i.client_id IS NULL AND w.client_id IS NOT NULL`;

/** A committed row leaves the predicate, so interrupted deployments resume without replaying writes. */
export const CLIENT_INVOICE_BACKFILL = {
  introducedBy: "20261026220000_client_invoices",
  name: "client-invoice-clients",
  needsIndexes: ["invoices_client_backfill_idx"],
  readCompletion: async (connection) => {
    const pending = await connection.query(
      `${PENDING_CLIENT_INVOICES} LIMIT 1`,
      [],
    );
    return pending.length === 0
      ? { type: "complete" }
      : { type: "incomplete", reason: "Invoice client backfill is pending" };
  },
  repair: async (connection) => {
    await connection.execute("SET statement_timeout = '60s'");
    try {
      for (;;) {
        // Each statement commits separately; originals are filled before their credit notes.
        const rows = await connection.query(
          `WITH batch AS (
    ${PENDING_CLIENT_INVOICES} AND (i.original_invoice_id IS NULL OR EXISTS (SELECT 1 FROM public.invoices original WHERE original.id=i.original_invoice_id AND original.organization_id=i.organization_id AND original.client_id=w.client_id)) ORDER BY i.id LIMIT $1
   ) UPDATE public.invoices i SET client_id=w.client_id FROM public.workspaces w,batch
   WHERE i.id=batch.id AND i.workspace_id=w.id AND i.organization_id=w.organization_id AND i.client_id IS NULL
   RETURNING i.id`,
          [CLIENT_BACKFILL_BATCH_SIZE],
        );
        if (rows.length === 0) {
          return { type: "complete" } as const;
        }
        if (
          rows.some((row) => !isRecord(row) || typeof row["id"] !== "string")
        ) {
          panic("Invoice client backfill returned invalid rows");
        }
      }
    } finally {
      await connection.execute("SET statement_timeout = 0");
    }
  },
} satisfies OnlineRepair;

export const CLIENT_INVOICE_CONSTRAINTS = [
  {
    tableName: "invoices",
    constraintName: "invoices_workspace_id_workspaces_id_fkey",
  },
  {
    tableName: "invoices",
    constraintName: "invoices_workspace_organization_fk",
  },
  {
    tableName: "invoice_lines",
    constraintName: "invoice_lines_workspace_id_workspaces_id_fk",
  },
  {
    tableName: "invoice_lines",
    constraintName: "invoice_lines_workspace_organization_fk",
  },
  { tableName: "invoices", constraintName: "invoices_scope_check" },
  {
    tableName: "invoices",
    constraintName: "invoices_client_id_contacts_id_fk",
  },
  { tableName: "invoices", constraintName: "invoices_client_organization_fk" },
  {
    tableName: "invoices",
    constraintName: "invoices_original_organization_fk",
  },
  {
    tableName: "invoice_lines",
    constraintName: "invoice_lines_recorded_snapshot_check",
  },
] as const satisfies readonly OnlineConstraintValidation[];

export const CLIENT_INVOICE_CONSTRAINT_VALIDATIONS =
  CLIENT_INVOICE_CONSTRAINTS.map(
    (constraint) =>
      ({
        name: constraint.constraintName,
        introducedBy: {
          type: "code",
          owner: "src/db/client-invoice-backfill.ts",
        },
        needsIndexes: [],
        readCompletion: async (connection) =>
          await readConstraintCompletion({
            connection,
            tableName: constraint.tableName,
            constraintName: constraint.constraintName,
            repairName: constraint.constraintName,
          }),
        repair: async (connection, tables) =>
          await validateOnlineConstraints({
            connection,
            tables,
            constraints: [constraint],
          }),
      }) satisfies OnlineRepair,
  );
