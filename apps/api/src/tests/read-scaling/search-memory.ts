import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { sha256Hex } from "@stll/sha256/node";

import { member } from "@/api/db/auth-schema";
import { aiMemories } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import { MEMORY_TOOL_SET } from "@/api/mcp/memory-tools";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { mintAuthProviderIdValue } from "@/api/tests/helpers/auth-provider-id";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import type { seedEntityReadScaling } from "@/api/tests/read-scaling/entity-fixture";

type ReadFixture = Awaited<ReturnType<typeof seedEntityReadScaling>>;

/**
 * `search_memory` answers one matching memory beside `size` others of the
 * member's that do not match.
 */
export const measureSearchMemoryTool = async ({
  db,
  organizationId,
  safeDb,
  size,
  userId,
}: ReadFixture) => {
  const memory = (content: string) => {
    const id = createSafeId<"aiMemory">();
    return {
      id,
      organizationId,
      scope: "user" as const,
      userId,
      kind: "preference" as const,
      content,
      dedupKey: sha256Hex(id),
      source: "user" as const,
      createdBy: userId,
    };
  };
  await db.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId,
    role: "member",
    createdAt: new Date(),
  });
  await db
    .insert(aiMemories)
    .values([
      memory("Prefers zebrawood headings in every memo."),
      ...Array.from({ length: size }, (_, index) =>
        memory(`Prefers paper size ${String(index)}.`),
      ),
    ]);
  try {
    return await runWithMeasuredQueryCounter(async (counter) => {
      const response: unknown = await mcpToolHandler(
        MEMORY_TOOL_SET,
        "search_memory",
      )({
        args: { query: "zebrawood" },
        context: asTestRaw<AuthorizedMcpRequestContext>({
          accessibleWorkspaceIdSet: new Set(),
          organizationId,
          safeDb,
          userId,
        }),
      });
      const payload: unknown =
        isRecord(response) && response["status"] === "success"
          ? response["data"]
          : undefined;
      if (!isRecord(payload) || !isUnknownArray(payload["results"])) {
        return panic("search_memory scaling requires a successful response");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(payload)),
        rows: payload["results"].length,
      };
    });
  } finally {
    await db
      .delete(aiMemories)
      .where(eq(aiMemories.organizationId, organizationId));
    await db.delete(member).where(eq(member.organizationId, organizationId));
  }
};
