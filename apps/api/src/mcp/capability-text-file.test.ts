import { Result } from "better-result";
import { expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { toSafeId } from "@/api/lib/branded-types";
import {
  FileDeliveryCapacityError,
  type StoreFileDeliveryOptions,
  type TemporaryDeliveryFailure,
} from "@/api/lib/file-delivery/store";
import type { TextFile } from "@/api/lib/file-delivery/text-file";
import {
  TOOL_RESULT_TEXT_MAX_BYTES,
  toolResultTextFile,
} from "@/api/mcp/capability-text-file";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const FILE: Omit<TextFile, "text"> = {
  fileName: "time-entries.csv",
  contentType: "text/csv",
  rights: {
    permissions: { timeEntry: ["approve"] },
    featureId: null,
    scopes: ["stella:read"],
  },
  workspaceId: toSafeId<"workspace">("ws_1"),
};

const carrier = (failure?: TemporaryDeliveryFailure) => {
  const stored: StoreFileDeliveryOptions[] = [];
  const carry = toolResultTextFile({
    context: {
      organizationId: toSafeId<"organization">("org_1"),
      userId: toSafeId<"user">("user_1"),
      testDependencies: {
        storeFileDelivery: async (options) => {
          stored.push(options);
          return await Promise.resolve(
            failure === undefined
              ? Result.ok({
                  uploadId: toSafeId<"fileComparisonUpload">("upload_1"),
                  delivery: {
                    fileName: options.fileName,
                    contentType: options.contentType,
                    sizeBytes: options.bytes.byteLength,
                    sha256: "a".repeat(64),
                    downloadUrl: "https://files.example.test/file",
                    expiresAt: "2099-01-01T00:00:00.000Z",
                  },
                })
              : Result.err(failure),
          );
        },
      },
    },
    scopedDb: createScopedDbMock({}).scopedDb,
    signal: AbortSignal.any([]),
  });
  return { carry, stored };
};

const resultBytes = (text: string) =>
  Buffer.byteLength(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: JSON.stringify(text) }] },
    }),
    "utf-8",
  );

test("a text is answered whole: in the result when it fits, as a file when it does not", async () => {
  // One character takes from one to seven bytes inside the result.
  await assertProperty(
    "a text file is answered whole within the size of a tool result",
    fc.asyncProperty(
      fc.constantFrom("a", "ř", '"', "\n", "\u0001", "漢"),
      fc.integer({ min: 0, max: TOOL_RESULT_TEXT_MAX_BYTES + 10 }),
      async (character, length) => {
        const text = character.repeat(length);
        const { carry, stored } = carrier();
        const answer = (await carry({ ...FILE, text })).unwrap();
        if (typeof answer === "string") {
          expect(answer === text).toBe(true);
          expect(resultBytes(answer)).toBeLessThanOrEqual(
            TOOL_RESULT_TEXT_MAX_BYTES,
          );
          expect(stored).toEqual([]);
          return;
        }
        expect(stored).toHaveLength(1);
        expect(new TextDecoder().decode(stored.at(0)?.bytes) === text).toBe(
          true,
        );
        expect(stored.at(0)).toMatchObject({
          fileName: FILE.fileName,
          contentType: FILE.contentType,
          rights: FILE.rights,
          sourceWorkspaceId: FILE.workspaceId,
        });
      },
    ),
    { numRuns: 40 },
  );
});

test("a text that cannot be stored is refused, never shortened", async () => {
  const text = "a".repeat(TOOL_RESULT_TEXT_MAX_BYTES);
  const full = await carrier({
    cause: new FileDeliveryCapacityError({ message: "full" }),
    step: "store",
  }).carry({ ...FILE, text });
  expect(full.isErr() && full.error).toMatchObject({
    status: 429,
    code: "rate_limited",
  });
  const failed = await carrier({
    cause: new TypeError("connection refused"),
    step: "store",
  }).carry({ ...FILE, text });
  expect(failed.isErr() && failed.error).toMatchObject({
    status: 502,
    code: "upstream_unavailable",
  });
});
