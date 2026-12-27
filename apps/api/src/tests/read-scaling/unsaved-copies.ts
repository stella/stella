import { panic } from "better-result";

import deleteCopy from "@/api/handlers/entities/unsaved-copies/delete";
import downloadCopy from "@/api/handlers/entities/unsaved-copies/download";
import keepCopy from "@/api/handlers/entities/unsaved-copies/keep";
import listCopies from "@/api/handlers/entities/unsaved-copies/list";
import { HttpStatusResponse } from "@/api/http/status";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";

export const unsavedCopyListScalingScenario = {
  name: "unsaved copy list",
  definition: listCopies,
  measure: async (input: Parameters<typeof listCopies.handler>[0]) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const result = await listCopies.handler(input);
      if (result instanceof HttpStatusResponse) {
        return panic("Expected a list of unsaved copies");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(result)),
        rows: result.copies.length,
      };
    }),
};

export const unsavedCopyDownloadScalingScenario = {
  name: "audited unsaved copy download",
  definition: downloadCopy,
  measure: async (input: Parameters<typeof downloadCopy.handler>[0]) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const response = await downloadCopy.handler(input);
      if (!(response instanceof Response) || response.status !== 200) {
        return panic("Expected an unsaved copy");
      }
      const bytes = await response.arrayBuffer();
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: bytes.byteLength,
      };
    }),
};

export const unsavedCopyKeepScalingScenario = {
  name: "unsaved copy keep",
  definition: keepCopy,
  measure: async (input: Parameters<typeof keepCopy.handler>[0]) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const result = await keepCopy.handler(input);
      if (result instanceof HttpStatusResponse) {
        return panic("Expected the write to succeed");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(result)),
      };
    }),
};

export const unsavedCopyDeleteScalingScenario = {
  name: "unsaved copy delete",
  definition: deleteCopy,
  measure: async (input: Parameters<typeof deleteCopy.handler>[0]) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const result = await deleteCopy.handler(input);
      if (result instanceof HttpStatusResponse) {
        return panic("Expected the write to succeed");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(result)),
      };
    }),
};
