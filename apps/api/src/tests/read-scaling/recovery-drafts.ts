import { panic } from "better-result";

import { sha256Hex } from "@stll/sha256/bun";

import downloadDraft from "@/api/handlers/entities/recovery-drafts/download";
import listDrafts from "@/api/handlers/entities/recovery-drafts/list";
import { HttpStatusResponse } from "@/api/http/status";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";

export const recoveryDraftListScalingScenario = {
  name: "recovery draft list",
  definition: listDrafts,
  measure: async (input: Parameters<typeof listDrafts.handler>[0]) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const result = await listDrafts.handler(input);
      if (result instanceof HttpStatusResponse) {
        return panic("Expected a recovery draft list");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(result)),
        rows: result.drafts.length,
        newest: result.drafts.at(0)?.id,
      };
    }),
};

export const recoveryDraftDownloadScalingScenario = {
  name: "audited recovery draft download",
  definition: downloadDraft,
  measure: async (input: Parameters<typeof downloadDraft.handler>[0]) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const response = await downloadDraft.handler(input);
      if (!(response instanceof Response) || response.status !== 200) {
        return panic("Expected a recovery draft attachment");
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: bytes.byteLength,
        hash: sha256Hex(bytes),
      };
    }),
};
