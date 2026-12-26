import { afterEach, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { INVOICE_PREFILL_PERMISSION } from "@/lib/organization/permissions/permission-grant";
import { ownerGrant } from "@/lib/organization/permissions/permission-grant.test-fixtures";

import { writeLinkedRecord } from "./linked-writers";

const originalFetch = globalThis.fetch;
const workspaceId = "workspace-17";

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const captureWrites = (responses: { body: unknown; status?: number }[]) => {
  const calls: { url: string; key: string | null; body: unknown }[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      calls.push({
        url,
        key: new Headers(init?.headers).get("Idempotency-Key"),
        body:
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      const response = responses.shift();
      return Response.json(response?.body ?? {}, {
        status: response?.status ?? 200,
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  return calls;
};

test("a contact link retry replays the original contact and its own matter link", async () => {
  const contact = { body: { id: "contact-11" } };
  const writes = captureWrites([
    contact,
    { body: {}, status: 403 },
    contact,
    { body: { id: "link-3" } },
  ]);
  const record = {
    kind: "contact",
    type: "person",
    displayName: "Elena Petrov",
    email: "elena@example.org",
    workspaceId,
  } as const;
  expect(
    await rejectionOf(writeLinkedRecord(record, "person-11")),
  ).toMatchObject({ status: 403 });
  expect(await writeLinkedRecord(record, "person-11")).toBe("contact-11");
  expect(writes[0]?.body).toMatchObject({
    emails: [{ address: record.email, isPrimary: true, type: "other" }],
  });
  expect(writes[1]?.body).toEqual({
    contactId: contact.body.id,
    role: "other",
  });
  expect(writes[1]?.url).toContain(`/workspaces/${workspaceId}/contacts`);
  expect(writes[0]?.key).toBe("person-11");
  expect(writes[1]?.key).toBeTruthy();
  expect(writes[1]?.key).not.toBe(writes[0]?.key);
  expect(writes.slice(2)).toEqual(writes.slice(0, 2));
});

test("draft retry sends the same invoice and manual line without issuing it", async () => {
  const draft = { body: { id: "invoice-42", totalAmount: 0 } };
  const writes = captureWrites([
    { body: { billingMode: "hourly" } },
    draft,
    { body: {}, status: 403 },
    { body: { billingMode: "hourly" } },
    draft,
    { body: { id: "line-17" } },
  ]);
  const invoice = {
    kind: "invoice",
    workspaceId,
    invoiceDate: "2026-04-02",
    currency: "EUR",
    timeEntryIds: [],
    line: {
      description: "Contract review",
      amountMinor: 12_500,
      vatRateBps: 2100,
      vatTreatment: "domestic_vat",
    },
  } as const;
  expect(
    await rejectionOf(
      writeLinkedRecord(
        invoice,
        "draft-42",
        undefined,
        ownerGrant(INVOICE_PREFILL_PERMISSION),
      ),
    ),
  ).toMatchObject({ status: 403 });
  expect(
    await writeLinkedRecord(
      invoice,
      "draft-42",
      undefined,
      ownerGrant(INVOICE_PREFILL_PERMISSION),
    ),
  ).toBe(draft.body.id);
  expect(writes[1]?.body).toEqual({
    invoiceDate: invoice.invoiceDate,
    currency: invoice.currency,
    timeEntryIds: [],
  });
  expect(writes[2]?.url).toContain(`/invoices/${workspaceId}/invoice-42/lines`);
  expect(writes[2]?.body).toEqual({
    source: {
      type: "manual",
      quantity: "1",
      description: invoice.line.description,
      unitPriceMinor: invoice.line.amountMinor,
    },
    vatRateBps: 2100,
    vatTreatment: invoice.line.vatTreatment,
  });
  expect(writes[2]?.key).toBeTruthy();
  expect(writes[2]?.key).not.toBe(writes[1]?.key);
  expect(writes.slice(3)).toEqual(writes.slice(0, 3));
});

test("resuming a document retries finalize without reserving or uploading another copy", async () => {
  const calls = captureWrites([
    {
      body: {
        finalizedResult: {
          type: "entity_create",
          entityId: "entity-17",
          fileId: "file-12",
          fileName: "notice.txt",
          renamed: false,
        },
      },
    },
  ]);
  const reserved: string[] = [];
  const id = await writeLinkedRecord(
    {
      kind: "document",
      file: new File(["Notice"], "notice.txt"),
      documentsLabel: "Documents",
      workspaceId,
    },
    "document-17",
    {
      uploadId: "upload-13",
      onReserved: (uploadId) => {
        reserved.push(uploadId);
      },
    },
  );
  expect(id).toBe("entity-17");
  expect(reserved).toEqual([]);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toContain(`/uploads/${workspaceId}/upload-13/finalize`);
});

test("task and time writes bind to the resolved matter and preserve nonbillable time", async () => {
  const calls = captureWrites([
    { body: { entityId: "entity-9" } },
    { body: { id: "time-entry-17" } },
  ]);
  const task = {
    name: "Review proposal",
    priority: "high",
    dueDate: "2026-03-26",
    status: "done",
  } as const;
  const time = {
    dateWorked: "2026-03-24",
    timezoneId: "Europe/Prague",
    durationMinutes: 40,
    narrative: "Proposal review",
    billable: false,
  };
  expect(
    await writeLinkedRecord({ kind: "task", workspaceId, ...task }, "task-9"),
  ).toBe("entity-9");
  expect(
    await writeLinkedRecord({ kind: "time", workspaceId, ...time }, "entry-17"),
  ).toBe("time-entry-17");
  expect(calls[0]).toMatchObject({ key: "task-9", body: task });
  expect(calls[0]?.url).toContain(`/tasks/${workspaceId}`);
  expect(calls[1]).toMatchObject({ key: "entry-17", body: time });
  expect(calls[1]?.url).toContain(`/time-entries/${workspaceId}`);
});

test("resuming a saved contact checks its matter link without creating a second contact", async () => {
  const calls = captureWrites([
    {
      body: { contacts: [{ contact: { id: "contact-11" } }], overflow: false },
    },
  ]);
  const id = await writeLinkedRecord(
    { kind: "contact", type: "person", displayName: "Example", workspaceId },
    "person-11",
    { partialId: "contact-11", onReserved: () => {} },
  );
  expect(id).toBe("contact-11");
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toContain(`/workspaces/${workspaceId}/contacts`);
});

test("resuming a draft recognizes its saved manual line", async () => {
  const terms = {
    description: "Review",
    vatRateBps: 0,
    vatTreatment: "not_vat_payer",
  } as const;
  const calls = captureWrites([
    { body: { lines: [{ ...terms, quantity: "1.0000", unitPrice: 500 }] } },
  ]);
  const result = await writeLinkedRecord(
    {
      kind: "invoice",
      workspaceId,
      invoiceDate: "2026-03-01",
      currency: "EUR",
      timeEntryIds: [],
      line: { ...terms, amountMinor: 500 },
    },
    "draft-1",
    { partialId: "invoice-1", onReserved: () => {} },
    ownerGrant(INVOICE_PREFILL_PERMISSION),
  );
  expect(result).toBe("invoice-1");
  expect(calls).toHaveLength(1);
});

test("a manual fee on a flat-fee matter stops before draft creation", async () => {
  const calls = captureWrites([{ body: { billingMode: "flat_fee" } }]);
  const result = await writeLinkedRecord(
    {
      kind: "invoice",
      workspaceId,
      invoiceDate: "2026-03-01",
      currency: "EUR",
      timeEntryIds: [],
      line: {
        description: "Review",
        amountMinor: 100,
        vatRateBps: 0,
        vatTreatment: "not_vat_payer",
      },
    },
    "fee",
    undefined,
    ownerGrant(INVOICE_PREFILL_PERMISSION),
  );
  expect(result).toBeUndefined();
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toContain("/prefill");
});
