import { expect, test } from "bun:test";

import { ClientOperationError } from "@/lib/errors/client";

import {
  hasLinkedProgress,
  planLinkedRecords,
  runLinkedRecords,
} from "./linked-records";

const scope = {
  organizationId: "org",
  userId: "user",
  documentsLabel: "Documents",
  matters: [{ id: "matter", name: "Lease", reference: "007" }],
};
const task = { kind: "task", id: "t", name: "Read", matterId: "source" };
const document = {
  kind: "document",
  id: "d",
  fileName: "A.pdf",
  matterId: "source",
};
const input = {
  ...scope,
  report: [
    {
      sourceId: "source",
      status: "created",
      workspaceId: "matter",
      organizationId: "org",
    },
  ],
  manifest: [task, document],
  files: [new File(["first"], "A.pdf")],
};

test("a resumed import reuses the upload and never creates a completed task again", async () => {
  const plan = (await planLinkedRecords(input)).unwrap();
  const controller = new AbortController();
  const first = await runLinkedRecords(
    plan,
    async (record, _key, checkpoint) => {
      if (record.kind === "document") {
        expect(checkpoint.signal).toBe(controller.signal);
        checkpoint.onReserved("grant");
        return await Promise.reject(
          new ClientOperationError({
            action: "upload",
            message: "Reply unavailable",
          }),
        );
      }
      return "new-task";
    },
    controller.signal,
    () => {},
  );
  expect(first.failed).toBe(1);
  const receipt = { fingerprint: plan.fingerprint, entries: first.entries };
  const resumed = (await planLinkedRecords({ ...input, receipt })).unwrap();
  const calls: string[] = [];
  const last = await runLinkedRecords(
    resumed,
    async (record, key, checkpoint) => {
      calls.push(record.kind);
      expect(checkpoint.uploadId).toBe("grant");
      expect(key).toBe(plan.steps[1]?.key ?? "");
      return "new-document";
    },
    controller.signal,
    () => {},
  );
  expect(last.entries.map((entry) => entry.createdId)).toEqual([
    "new-task",
    "new-document",
  ]);
  expect(calls).toEqual(["document"]);
  for (const delta of [
    { userId: "someone" },
    { files: [new File(["changed"], "A.pdf")] },
    { manifest: [document, task] },
  ]) {
    expect(
      (await planLinkedRecords({ ...input, ...delta, receipt })).isErr(),
    ).toBe(true);
  }
});

test("incomplete inputs, duplicate identities and foreign destinations cannot reach writers", async () => {
  for (const delta of [
    { matters: [] },
    { report: [...input.report, ...input.report] },
    { organizationId: "other" },
    { files: [] },
    { manifest: [task, task] },
    { manifest: [{ ...task, workspaceId: "another" }] },
  ]) {
    expect((await planLinkedRecords({ ...input, ...delta })).isErr()).toBe(
      true,
    );
  }
});

test("contact, time and draft invoice use the report's destination and preserve minor units", async () => {
  const manifest = [
    {
      kind: "contact",
      id: "contact",
      matterId: "source",
      type: "person",
      displayName: "Example",
    },
    {
      kind: "time",
      id: "time",
      matterId: "source",
      dateWorked: "2026-03-01",
      durationMinutes: 30,
      narrative: "Review",
      timezoneId: "UTC",
    },
    {
      kind: "invoice",
      id: "invoice",
      matterId: "source",
      invoiceDate: "2026-03-01",
      currency: "EUR",
      line: {
        description: "Review",
        amountMinor: 12_345,
        vatTreatment: "not_vat_payer",
        vatRateBps: 0,
      },
    },
  ];
  const plan = (await planLinkedRecords({ ...input, manifest })).unwrap();
  expect(plan.steps.map((step) => step.record.workspaceId)).toEqual([
    "matter",
    "matter",
    "matter",
  ]);
  expect(plan.steps[2]?.record).toMatchObject({
    kind: "invoice",
    line: { amountMinor: 12_345 },
  });
  const controller = new AbortController();
  const run = await runLinkedRecords(
    plan,
    async () => {
      controller.abort();
      return "created";
    },
    controller.signal,
    () => {},
  );
  expect(run.entries.map((entry) => entry.createdId)).toEqual([
    "created",
    undefined,
    undefined,
  ]);
});

test("correcting a pending task preserves an earlier document and protects its contents", async () => {
  const data = { ...input, manifest: [document, task] };
  const plan = (await planLinkedRecords(data)).unwrap();
  const controller = new AbortController();
  const result = await runLinkedRecords(
    plan,
    async () => {
      controller.abort();
      return "doc";
    },
    controller.signal,
    () => {},
  );
  const receipt = { fingerprint: plan.fingerprint, entries: result.entries };
  const corrected = {
    ...data,
    receipt,
    manifest: [document, { ...task, name: "Corrected" }],
  };
  const resumed = (await planLinkedRecords(corrected)).unwrap();
  expect(resumed.entries[0]?.createdId).toBe("doc");
  expect(resumed.entries[1]?.createdId).toBeUndefined();
  expect(
    (
      await planLinkedRecords({
        ...corrected,
        files: [new File(["different"], "A.pdf")],
      })
    ).isErr(),
  ).toBe(true);
});

test("invoice text limits apply before the plan can create any draft", async () => {
  const line = {
    description: "Review",
    amountMinor: 100,
    vatRateBps: 0,
    vatTreatment: "not_vat_payer",
  };
  for (const extra of [
    { description: "x".repeat(10_001) },
    { exemptionReason: "x".repeat(501) },
  ]) {
    const manifest = [
      {
        id: "invoice",
        kind: "invoice",
        matterId: "source",
        invoiceDate: "2026-03-01",
        currency: "EUR",
        line: { ...line, ...extra },
      },
    ];
    expect((await planLinkedRecords({ ...input, manifest })).isErr()).toBe(
      true,
    );
  }
});

test("reopening a linked plan protects every restored checkpoint, including a partial write or reserved upload", async () => {
  const plan = (await planLinkedRecords(input)).unwrap();
  expect(hasLinkedProgress(plan)).toBe(false);
  expect(hasLinkedProgress(null)).toBe(false);
  const entries = plan.entries;
  const checkpointed = (checkpoint: {
    createdId?: string;
    uploadId?: string;
    partialId?: string;
  }) => {
    const resumed = {
      ...plan,
      entries: entries.map((entry, index) =>
        index === 1 ? { ...entry, ...checkpoint } : entry,
      ),
    };
    expect(hasLinkedProgress(resumed)).toBe(true);
  };
  checkpointed({ createdId: "created" });
  checkpointed({ uploadId: "reserved" });
  checkpointed({ partialId: "partial" });
});

test("linked IDs stay independent when multiple source matters join the same destination", async () => {
  const plan = async (inputFingerprint: string) =>
    (
      await planLinkedRecords({
        ...scope,
        files: [],
        report: ["one", "two"].map((sourceId) => ({
          sourceId,
          organizationId: "org",
          status: "created",
          reused: true,
          workspaceId: "matter",
          inputFingerprint,
        })),
        manifest: ["one", "two"].map((matterId) => ({ ...task, matterId })),
      })
    ).unwrap();
  const first = await plan("a");
  expect(first.steps).toHaveLength(2);
  expect(first.steps[0]?.key).not.toBe(first.steps[1]?.key);
  expect((await plan("a")).fingerprint).toBe(first.fingerprint);
  expect((await plan("b")).fingerprint).not.toBe(first.fingerprint);
});
