import { panic } from "better-result";

import { sha256Hex } from "@stll/sha256/bun";

import downloadDraft from "@/api/handlers/entities/recovery-drafts/download";
import listDrafts from "@/api/handlers/entities/recovery-drafts/list";
import downloadMatterDraft from "@/api/handlers/entities/recovery-drafts/matter/download";
import listMatterDrafts from "@/api/handlers/entities/recovery-drafts/matter/list";
import { HttpStatusResponse } from "@/api/http/status";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";

const measureList = async (read: () => ReturnType<typeof listDrafts.handler>) =>
  await runWithMeasuredQueryCounter(async (counter) => {
    const result = await read();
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
  });

const measureDownload = async (
  read: () => ReturnType<typeof downloadDraft.handler>,
) =>
  await runWithMeasuredQueryCounter(async (counter) => {
    const response = await read();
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
  });

export const recoveryDraftListScalingScenario = {
  name: "recovery draft list",
  definition: listDrafts,
  measure: async (input: Parameters<typeof listDrafts.handler>[0]) =>
    await measureList(async () => await listDrafts.handler(input)),
};

export const matterRecoveryDraftListScalingScenario = {
  name: "matter recovery draft list",
  definition: listMatterDrafts,
  measure: async (input: Parameters<typeof listMatterDrafts.handler>[0]) =>
    await measureList(async () => await listMatterDrafts.handler(input)),
};

export const recoveryDraftDownloadScalingScenario = {
  name: "audited recovery draft download",
  definition: downloadDraft,
  measure: async (input: Parameters<typeof downloadDraft.handler>[0]) =>
    await measureDownload(async () => await downloadDraft.handler(input)),
};

export const matterRecoveryDraftDownloadScalingScenario = {
  name: "audited matter recovery draft download",
  definition: downloadMatterDraft,
  measure: async (input: Parameters<typeof downloadMatterDraft.handler>[0]) =>
    await measureDownload(async () => await downloadMatterDraft.handler(input)),
};
