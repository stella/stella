import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { ZipArchive } from "@stll/docx-core/zip";

import { session } from "@/api/db/auth-schema";
import {
  contacts,
  entities,
  invoiceLines,
  invoices,
  timeEntries,
  workspaceContacts,
  workspaces,
} from "@/api/db/schema";
import { createMembershipScopedDb, markRlsDatabase } from "@/api/db/scoped";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import { issueMachineApiKey } from "@/api/lib/machine-api-keys/personal-lifecycle";
import { handleMcpHttpRequest } from "@/api/mcp/server";
import {
  type BillingWorkflow,
  withClientBilling,
} from "@/api/tests/helpers/billing-workflow";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { enrolledTimeBillingSnapshot } from "@/api/tests/helpers/time-billing-enrolment";

const issueCredential = async ({
  db,
  userId,
  organizationId,
}: BillingWorkflow) => {
  const sessionId = Bun.randomUUIDv7();
  await db.insert(session).values({
    id: sessionId,
    token: Bun.randomUUIDv7(),
    userId,
    activeOrganizationId: organizationId,
    expiresAt: new Date("2099-12-01T00:00:00Z"),
    updatedAt: new Date("2026-03-01T00:00:00Z"),
  });
  const issued = await issueMachineApiKey({
    database: db,
    userId,
    organizationId,
    sessionId,
    name: "Test package worker",
    scopes: [
      "stella:read",
      "stella:matters_write",
      "stella:contacts_write",
      "stella:billing_write",
      "stella:documents_write",
    ],
    permissions: {
      workspace: ["read", "create", "update"],
      contact: ["create"],
      property: ["create"],
      entity: ["create"],
      timeEntry: ["read", "create"],
      invoice: ["create", "update"],
      billing: ["read"],
    },
    expiresInDays: 1,
    audience: "advanced",
    recordAuditEvent: createBackgroundAuditRecorder({
      organizationId,
      userId,
      workspaceId: null,
      execution: {
        performer: { type: "user", id: userId },
        trigger: { type: "system", source: "migration_fixture" },
      },
    }),
    auditEvent: (key) => ({
      action: AUDIT_ACTION.CREATE,
      resourceType: AUDIT_RESOURCE_TYPE.MACHINE_API_KEY,
      resourceId: key.id,
      metadata: { name: key.name, scopes: key.scopes },
    }),
  });
  if (Result.isError(issued)) {
    return panic("Failed to issue the test migration key");
  }
  return issued.value.key;
};

const notice = "Draft lease notice";
const migrationZip = async (date: string) => {
  const zip = new ZipArchive();
  const matterId = "m1";
  zip.set(
    "matters.json",
    JSON.stringify([
      { id: matterId, name: "Lease transfer", reference: "LEASE-91" },
    ]),
  );
  zip.set(
    "records.json",
    JSON.stringify([
      {
        kind: "contact",
        id: "person",
        matterId,
        type: "person",
        displayName: "Ada",
      },
      { kind: "task", id: "action", matterId, name: "Review lease" },
      {
        kind: "time",
        id: "review",
        matterId,
        dateWorked: date,
        timezoneId: "UTC",
        durationMinutes: 42,
        narrative: "Review lease",
        billable: false,
      },
      {
        kind: "invoice",
        id: "draft",
        matterId,
        invoiceDate: date,
        currency: "EUR",
        line: {
          description: "Contract review",
          amountMinor: 12_500,
          vatRateBps: 2100,
          vatTreatment: "domestic_vat",
        },
      },
      { kind: "document", id: "file", matterId, fileName: "notice.txt" },
    ]),
  );
  zip.set("documents/notice.txt", notice);
  return new Uint8Array(await zip.generate());
};

const command =
  ({
    directory,
    token,
    origin,
  }: {
    directory: string;
    token: string;
    origin: string;
  }) =>
  async (action: string, ...args: string[]) => {
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        path.join(import.meta.dir, "../../../web/scripts/migrations/main.ts"),
        directory,
        action,
        ...args,
      ],
      cwd: directory,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        STELLA_SERVER_URL: origin,
        STELLA_API_KEY: token,
        HOME: directory,
      },
      signal: AbortSignal.timeout(60_000),
    });
    const [code, output, error] = await Promise.all([
      child.exited,
      child.stdout.text(),
      child.stderr.text(),
    ]);
    if (code !== 0 && (action !== "work" || !output)) {
      return panic(
        `Migration command failed: ${action} ${error.replaceAll(token, "[credential]").slice(-800)}`,
      );
    }
    const parsed: unknown = JSON.parse(output);
    return { code, parsed };
  };

const job = v.object({
  id: v.string(),
  state: v.string(),
  completed: v.number(),
  pending: v.nullable(v.number()),
});
const receipt = v.object({ position: v.number(), destination: v.string() });
const fullStatus = v.object({ ...job.entries, receipts: v.array(receipt) });
type JobProgress = v.InferOutput<typeof fullStatus>;

type NamedRecord = { id: string; name: string };
const checkRows = async (
  { db: root, organizationId, userId }: BillingWorkflow,
  { receipts }: JobProgress,
) => {
  const scoped = createMembershipScopedDb(markRlsDatabase(root), {
    organizationId,
    userId,
    serverValidatedWorkspaceIds: [],
    featureAccessSnapshot: enrolledTimeBillingSnapshot({
      organizationId,
      userId,
    }),
  });
  await scoped(async (db) => {
    const [matter, person, task, time, invoice, document] = receipts;
    if (!matter || !person || !task || !time || !invoice || !document) {
      panic("Expected six migration receipts");
    }
    const rows = await db
      .select({ id: workspaces.id, name: workspaces.name })
      .from(workspaces)
      .where(
        and(
          eq(workspaces.organizationId, organizationId),
          eq(workspaces.reference, "LEASE-91"),
        ),
      );
    expect(rows).toEqual<NamedRecord[]>([
      { id: matter.destination, name: "Lease transfer" },
    ]);
    const [created] = rows;
    if (!created) {
      panic("Expected a migrated matter");
    }
    const workspaceId = created.id;
    const parties = await db
      .select({ id: contacts.id, name: contacts.displayName })
      .from(workspaceContacts)
      .innerJoin(contacts, eq(workspaceContacts.contactId, contacts.id))
      .where(eq(workspaceContacts.workspaceId, workspaceId));
    expect(parties).toEqual<NamedRecord[]>([
      { id: person.destination, name: "Ada" },
    ]);
    const records = await db
      .select({ id: entities.id, name: entities.name })
      .from(entities)
      .where(eq(entities.workspaceId, workspaceId));
    expect(records.filter((row) => row.name === "Review lease")).toEqual<
      NamedRecord[]
    >([{ id: task.destination, name: "Review lease" }]);
    expect(records.filter((row) => row.name === "notice.txt")).toEqual<
      NamedRecord[]
    >([{ id: document.destination, name: "notice.txt" }]);
    expect(
      await db
        .select({
          id: timeEntries.id,
          minutes: timeEntries.durationMinutes,
          billable: timeEntries.billable,
        })
        .from(timeEntries)
        .where(eq(timeEntries.workspaceId, workspaceId)),
    ).toEqual<{ id: string; minutes: number; billable: boolean }[]>([
      { id: time.destination, minutes: 42, billable: false },
    ]);
    expect(
      await db
        .select({
          id: invoices.id,
          status: invoices.status,
          description: invoiceLines.description,
        })
        .from(invoices)
        .innerJoin(invoiceLines, eq(invoiceLines.invoiceId, invoices.id))
        .where(eq(invoices.workspaceId, workspaceId)),
    ).toEqual<{ id: string; status: string; description: string }[]>([
      {
        id: invoice.destination,
        status: "draft",
        description: "Contract review",
      },
    ]);
  });
};

const exercise = async (fixture: BillingWorkflow) => {
  const directory = await mkdtemp(path.join(tmpdir(), "migration-test-"));
  const objects = startFakeS3();

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) =>
      await handleMcpHttpRequest(req, {
        mode: "advanced",
        clientIp: "127.0.0.1",
      }),
  });
  try {
    const token = await issueCredential(fixture);
    const run = command({ directory, origin: server.url.origin, token });
    const archivePath = path.join(directory, "transfer.zip");
    // Billing checks the date against the organization's rolling edit window.
    const [clock] = await fixture.db
      .select({
        date: sql<string>`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date::text`,
      })
      .from(workspaces)
      .where(eq(workspaces.id, fixture.workspaceId));
    const date = clock?.date ?? panic("Missing migration fixture");
    await Bun.write(archivePath, await migrationZip(date));
    const { id } = v.parse(
      job,
      (await run("submit", fixture.organizationId, archivePath)).parsed,
    );
    const interruption = objects.failNext({
      method: "PUT",
      code: "AccessDenied",
      status: 403,
    });
    expect((await run("work")).code).toBe(1);
    const stopped = v.parse(fullStatus, (await run("status", id)).parsed);

    expect(stopped).toMatchObject({
      state: "review",
      pending: 5,
      completed: 5,
    });
    expect(interruption.triggered).toBe(true);
    await run("retry", id, "5");
    expect((await run("work")).code).toBe(0);
    const completed = v.parse(fullStatus, (await run("status", id)).parsed);
    expect(completed).toMatchObject({
      state: "complete",
      pending: null,
      completed: 6,
    });
    expect(completed.receipts.slice(0, 5)).toEqual(stopped.receipts);
    await checkRows(fixture, completed);
    expect(
      [...objects.objects.values()].some(
        (object) => new TextDecoder().decode(object.bytes) === notice,
      ),
    ).toBe(true);
  } finally {
    await server.stop(true);
    objects.stop();
    await rm(directory, { force: true, recursive: true });
  }
};

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "migration worker over the CLI transport",
  () => {
    // timeout: six independent worker processes negotiate the live catalog over HTTP and commit through PostgreSQL.
    test("a restarted six-kind migration continues at a rejected document without duplicating matter or billing records", async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
      await withClientBilling(databaseUrl, exercise);
      // timeout: includes package submission, interrupted import and restart in separate processes.
    }, 120_000);
  },
);
