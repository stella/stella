import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import type { SourceItem } from "../../src/features/matter-import/migration-package";
import { MigrationError } from "./queue";
import { migrationWriters, runAdmitted, unpackResponse } from "./writes";

const sample = { id: "record-17", matterId: "source-2" };
const recordOptions = (item: SourceItem) => ({
  item,
  workspaceId: "matter-42",
  key: "job-step-9",
  file: undefined,
  partialId: undefined,
  checkpoint: (id: string) => {
    throw new MigrationError({ message: `Unexpected checkpoint ${id}` });
  },
});

test("matter, task and time writes target the public capability shapes and return their distinct ids", async () => {
  const writes: unknown[] = [];
  const writer = migrationWriters(async (capability, input, key) => {
    writes.push({ capability, input, key });
    if (capability === "tasks.create") {
      return { entityId: "entity-21" };
    }
    if (capability === "time-entries.create") {
      return { id: "time-2" };
    }
    return { id: "matter-42" };
  });
  const matter = { name: "Lease", clientId: "client-7", reference: "LM-7" };
  expect(await writer.createMatter(matter, "matter-key")).toBe("matter-42");
  const task = { name: "Review", dueDate: "2026-03-16" };
  const time = {
    dateWorked: "2026-03-15",
    timezoneId: "Europe/Prague",
    durationMinutes: 45,
    narrative: "Lease review",
    billable: false,
  };
  expect(
    await writer.writeLinked(
      recordOptions({ ...sample, kind: "task", ...task }),
    ),
  ).toBe("entity-21");
  expect(
    await writer.writeLinked({
      ...recordOptions({ ...sample, kind: "time", ...time }),
      key: "time-key",
    }),
  ).toBe("time-2");
  const params = { matterId: "matter-42" };
  expect(writes).toEqual([
    {
      capability: "matters.create",
      input: { body: matter },
      key: "matter-key",
    },
    {
      capability: "tasks.create",
      input: { params, body: task },
      key: "job-step-9",
    },
    {
      capability: "time-entries.create",
      input: { params, body: time },
      key: "time-key",
    },
  ]);
});

test("a contact checkpoint precedes the matter link and a confirmed link skips both writes", async () => {
  const steps: string[] = [];
  const { writeLinked } = migrationWriters(async (capability) => {
    steps.push(capability);
    if (capability === "contacts.create") {
      return { id: "contact-42" };
    }
    if (capability === "matters.contacts.list") {
      return { contacts: [{ contact: { id: "contact-42" } }], overflow: false };
    }
    throw new MigrationError({ message: "Link response lost" });
  });
  const options = recordOptions({
    ...sample,
    kind: "contact",
    displayName: "Ada",
    type: "person",
  });
  const checkpoint = (id: string) => {
    steps.push(id);
  };
  expect(
    await rejectionOf(writeLinked({ ...options, checkpoint })),
  ).toMatchObject({ message: "Link response lost" });
  expect(await writeLinked({ ...options, partialId: "contact-42" })).toBe(
    "contact-42",
  );
  expect(steps).toEqual([
    "contacts.create",
    "contact-42",
    "matters.contacts.create",
    "matters.contacts.list",
  ]);
});

test("a staged document resumes at finalize without another upload", async () => {
  const calls: unknown[] = [];
  const { writeLinked } = migrationWriters(async (capability, input) => {
    calls.push({ capability, input });
    return {
      finalizedResult: { type: "entity_create", entityId: "document-7" },
    };
  });
  const options = recordOptions({
    ...sample,
    kind: "document",
    fileName: "notice.txt",
  });
  expect(await writeLinked({ ...options, partialId: "upload-7" })).toBe(
    "document-7",
  );
  expect(calls).toEqual([
    {
      capability: "uploads.update",
      input: { params: { matterId: "matter-42", uploadId: "upload-7" } },
    },
  ]);
});

test("resuming an invoice with an existing manual line checks the saved amount before acknowledging it", async () => {
  const line = {
    description: "Review",
    amountMinor: 8500,
    vatRateBps: 0,
    vatTreatment: "not_vat_payer",
  } as const;
  const options = recordOptions({
    ...sample,
    kind: "invoice",
    invoiceDate: "2026-01-05",
    currency: "EUR",
    line,
    timeEntryIds: [],
  });
  const steps: string[] = [];
  let amount: number = line.amountMinor;
  const { writeLinked } = migrationWriters(async (capability) => {
    steps.push(capability);
    switch (capability) {
      case "invoices.prefill":
        return { billingMode: "hourly" };
      case "invoices.create":
        return { id: "draft-13" };
      case "invoices.get":
        return { lines: [{ ...line, quantity: "1.00", unitPrice: amount }] };
      default:
        throw new MigrationError({ message: "Line response lost" });
    }
  });
  expect(
    await rejectionOf(
      writeLinked({
        ...options,
        checkpoint: (id) => {
          steps.push(id);
        },
      }),
    ),
  ).toMatchObject({ message: "Line response lost" });
  const resume = { ...options, partialId: "draft-13" };
  expect(await writeLinked(resume)).toBe("draft-13");
  amount++;
  expect(await rejectionOf(writeLinked(resume))).toBeInstanceOf(MigrationError);
  expect(steps).toEqual([
    "invoices.prefill",
    "invoices.create",
    "draft-13",
    "invoices.lines.create",
    "invoices.get",
    "invoices.get",
  ]);
});

test("explicit rate limits wait for the requested delay and stop after five retries", async () => {
  const waits: number[] = [];
  const limited = {
    status: "retry_later",
    code: "rate_limited",
    retryAfter: "2.5",
  } as const;
  const result = await runAdmitted(
    async () => limited,
    async (ms) => {
      waits.push(ms);
    },
  );
  expect(result).toEqual(limited);
  expect(waits).toEqual([2500, 2500, 2500, 2500, 2500]);
});

test("an uncertain upload finalize keeps its checkpoint, confirmed missing bytes stage a replacement once", async () => {
  const calls: string[] = [];
  let expired = false;
  const writer = migrationWriters(
    async (capability) => {
      calls.push(capability);
      if (calls.length === 1) {
        return unpackResponse(
          { status: "unknown", reason: "Timeout" },
          capability,
        );
      }
      if (expired) {
        expired = false;
        return unpackResponse(
          {
            status: "error",
            error: { code: "validation_error", message: "tmp-missing" },
          },
          capability,
        );
      }
      return {
        finalizedResult: { type: "entity_create", entityId: "entity-3" },
      };
    },
    async () => {
      calls.push("restage");
      return "upload-8";
    },
  );
  const options = {
    ...recordOptions({ ...sample, kind: "document", fileName: "notice.txt" }),
    partialId: "upload-7",
    checkpoint: (id: string) => calls.push(id),
  };
  expect(await rejectionOf(writer.writeLinked(options))).toBeInstanceOf(
    MigrationError,
  );
  expect(calls).toEqual(["uploads.update"]);
  expired = true;
  expect(await writer.writeLinked(options)).toBe("entity-3");
  expect(calls).toEqual([
    "uploads.update",
    "uploads.update",
    "restage",
    "upload-8",
    "uploads.update",
  ]);
});
