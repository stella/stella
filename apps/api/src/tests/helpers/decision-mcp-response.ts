import { panic } from "better-result";
import * as v from "valibot";

import type { projectDecisionReader } from "@/api/handlers/case-law/decisions/read-response";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";

import { BODY_RESOLUTION_MCP_FIELDS } from "./body-resolution-review-cases";
import { mcpToolHandler } from "./mcp-tool-args";
import { asTestRaw } from "./test-tool-set";

/** Real tool text and the passage positions it actually offers to callers. */
export const mcpPageOf = async (
  read: Parameters<typeof projectDecisionReader>[0],
  includeFields: boolean,
) => {
  // Environment-bound owners load only after the matrix configures its corpus.
  const { READ_CASE_LAW_DECISION_PROJECTION } =
    await import("@/api/lib/chat/projections");
  const { STELLA_TOOL_SET } = await import("@/api/mcp/stella-tools");
  const { readsSharedPublicLawCorpus } =
    await import("@/api/handlers/case-law/decisions/get-deferred-document");
  const context = asTestRaw<AuthorizedMcpRequestContext>({
    testDependencies: {
      readGatedDecisionWithDocument: async () => await Promise.resolve(read),
      readsSharedPublicLawCorpus,
    },
  });
  const full = await mcpToolHandler(
    STELLA_TOOL_SET,
    "read_case_law_decision",
  )({
    args: { decision_ids: [read.id], include: [], full: true },
    context,
  });
  const raw: unknown = await Response.json(full).json();
  const withFields: unknown = includeFields
    ? await Response.json(
        await mcpToolHandler(
          STELLA_TOOL_SET,
          "read_case_law_decision",
        )({
          args: {
            decision_ids: [read.id],
            include: [...BODY_RESOLUTION_MCP_FIELDS],
            full: true,
          },
          context,
        }),
      ).json()
    : null;
  if (!("status" in full) || full.status !== "success") {
    return { status: "error", text: null, owners: [], raw, withFields };
  }
  const item = v.parse(READ_CASE_LAW_DECISION_PROJECTION, full.data).items[0];
  if (item === undefined) {
    panic("Missing MCP decision result");
  }
  const text = "decision" in item ? (item.decision.text ?? null) : null;
  if (text === null) {
    return { status: item.status, text, owners: [], raw, withFields };
  }
  const queries = [
    ...new Set(
      text.split(/\n[\t ]*\n/u).flatMap((paragraph) => {
        const word = paragraph
          .split(/\s+/u)
          .find((token) => /\p{L}/u.test(token));
        return word === undefined ? [] : [word];
      }),
    ),
  ];
  const owners = new Map<number, { position: number; text: string }>();
  for (const query of queries) {
    const matched = await mcpToolHandler(
      STELLA_TOOL_SET,
      "read_case_law_decision",
    )({
      args: { decision_ids: [read.id], include: [], query },
      context,
    });
    if (!("status" in matched) || matched.status !== "success") {
      panic("Expected the real MCP passage projection");
    }
    const found = v.parse(READ_CASE_LAW_DECISION_PROJECTION, matched.data)
      .items[0];
    if (found === undefined || !("decision" in found)) {
      panic("Missing MCP passage result");
    }
    const paragraphs = found.decision.matches?.paragraphs ?? [];
    if (paragraphs.length === 0) {
      panic("MCP query lost every owner of a rendered passage");
    }
    const positions = new Set<number>();
    for (const { position, text: paragraphText } of paragraphs) {
      if (positions.has(position)) {
        panic("MCP query returned multiple owners for one passage position");
      }
      positions.add(position);
      const previous = owners.get(position);
      if (previous !== undefined && previous.text !== paragraphText) {
        panic("MCP passage position changed between queries");
      }
      owners.set(position, { position, text: paragraphText });
    }
  }
  const absent = await mcpToolHandler(
    STELLA_TOOL_SET,
    "read_case_law_decision",
  )({
    args: {
      decision_ids: [read.id],
      include: [],
      query: "NeverPresentInSyntheticBodyZZQ",
    },
    context,
  });
  if (!("status" in absent) || absent.status !== "success") {
    panic("Expected the real MCP negative passage projection");
  }
  const excluded = v.parse(READ_CASE_LAW_DECISION_PROJECTION, absent.data)
    .items[0];
  if (
    excluded === undefined ||
    !("decision" in excluded) ||
    (excluded.decision.matches?.paragraphs.length ?? 0) !== 0
  ) {
    panic("MCP assigned an owner to an absent passage");
  }
  return {
    raw,
    withFields,
    status: item.status,
    text,
    owners: [...owners.values()].toSorted(
      (left, right) => left.position - right.position,
    ),
  };
};
