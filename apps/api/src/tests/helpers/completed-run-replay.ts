import { deepStrictEqual, ok } from "node:assert";

import { verifyStoredResponse } from "@/api/tests/helpers/write-workflow";

type RunEffects = {
  rows: readonly unknown[];
  audits: readonly unknown[];
  jobs: readonly { runId: string }[];
  receipts: readonly unknown[];
};

type CompletedRunReplay = {
  runId: string;
  key: string;
  committedAtEnqueue: readonly boolean[];
  submit: (intent: string) => Promise<unknown>;
  response: (id: string) => unknown;
  read: () => Promise<RunEffects>;
  saved: (
    id: string,
    status: "queued" | "completed",
    intent: string,
  ) => RunEffects;
};

/** Once the active-run constraint is released, only the receipt distinguishes a retry from a new request. */
export const verifyCompletedRunReplay = async ({
  runId,
  key,
  committedAtEnqueue,
  submit,
  response,
  read,
  saved,
}: CompletedRunReplay) => {
  deepStrictEqual(
    committedAtEnqueue,
    [true],
    "queued before the receipt committed",
  );
  const original = structuredClone(saved(runId, "completed", key));
  deepStrictEqual(await read(), original);
  await verifyStoredResponse(await submit(key), { value: response(runId) });
  deepStrictEqual(await read(), original);

  const newKey = `new-${key}`;
  const fresh = await submit(newKey);
  const latest = await read();
  const next = latest.jobs.at(1);
  ok(next && next.runId !== runId);
  deepStrictEqual(fresh, response(next.runId));
  deepStrictEqual(committedAtEnqueue, [true, true]);
  const submitted = saved(next.runId, "queued", newKey);
  deepStrictEqual(latest.jobs, [...original.jobs, ...submitted.jobs]);
  for (const field of ["rows", "audits", "receipts"] as const) {
    deepStrictEqual(
      new Set(latest[field]),
      new Set([...original[field], ...submitted[field]]),
      field,
    );
  }
};
