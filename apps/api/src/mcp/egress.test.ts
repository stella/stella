import type { CallToolResult } from "@modelcontextprotocol/server";
import { Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { AGENT_INPUT_REFUSAL_REASON } from "@stll/agent-input";
import { rejectionOf } from "@stll/property-testing/rejection";

import { toSafeId } from "@/api/lib/branded-types";
import { runWithQueryCounter } from "@/api/lib/db-query-counter";
import {
  resetMetricLineSinkForTesting,
  setMetricLineSinkForTesting,
} from "@/api/lib/observability/request-metrics";
import { currentReadWork } from "@/api/lib/observability/request-work";
import type { anonymizeTextFields } from "@/api/mcp/anonymization";
import { anonymizeTextFieldsWithDependencies } from "@/api/mcp/anonymization-core";
import type { AnonymizeTextFieldsInput } from "@/api/mcp/anonymization-core";
import type { McpErrorCode } from "@/api/mcp/error-codes";
import { MCP_ERROR_CODES } from "@/api/mcp/error-codes";
import { REFUSAL_SENTENCES } from "@/api/mcp/refusal-sentences";
import type { McpEgressPlan } from "@/api/mcp/tool-types";
import {
  serializeToolResult,
  structuredErrorResult,
} from "@/api/mcp/tool-utils";
import { windowAnonymizationCache } from "@/api/mcp/window-anonymization-cache";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import {
  createRewritingAnonymizeDependencies,
  replaceFirstFieldDelimiterToken,
} from "@/api/tests/helpers/anonymize-pipeline-fakes";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { scopedDbDouble } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";

beforeEach(() => {
  anonymizeTextFieldsMock.mockReset();
  loadAllowlistByWorkspaceMock.mockReset();
  loadGazetteerByWorkspaceMock.mockReset();
});

const anonymizeTextFieldsMock = mock();
const loadGazetteerByWorkspaceMock = mock();
const loadAllowlistByWorkspaceMock = mock();
// SAFETY: This suite configures the anonymizer with production-shaped inputs
// and outputs; Bun's mock type cannot express that external function contract.
const anonymizeTextFieldsForTest =
  anonymizeTextFieldsMock as typeof anonymizeTextFields;
const { finalizeToolEgress } = await import("@/api/mcp/egress");

/** Deny-list term stored against `ws_2` only, never against the org tier. */
const WORKSPACE_TERM = "Aurora Holdings";

/** Empty catalogs, one entry per requested id, like the real loaders. */
const emptyCatalogsByWorkspace = async ({
  workspaceIds,
}: {
  workspaceIds: readonly string[];
}) =>
  await Promise.resolve(
    new Map(workspaceIds.map((workspaceId) => [workspaceId, []])),
  );

/**
 * Stand-in redactor holding the same catalog contract as the real one: it
 * blanks every term the gazetteer it was handed names. A payload-wide
 * gazetteer would therefore show up as a workspace-scoped term left standing.
 */
const redactGazetteerTerms = async ({
  catalogs,
  fields,
}: AnonymizeTextFieldsInput) => {
  if (catalogs.type !== "preloaded") {
    throw new Error("Expected the egress pipeline to preload both catalogs");
  }
  const canonicals = asTestRaw<{ canonical: string }[]>(
    catalogs.gazetteerEntries,
  ).map((entry) => entry.canonical);

  return await Promise.resolve(
    Result.ok({
      entityCount: canonicals.length,
      fields: fields.map((field) => {
        let redacted = field;
        for (const canonical of canonicals) {
          redacted = redacted.replaceAll(canonical, "[ORG_1]");
        }
        return redacted;
      }),
    }),
  );
};

/** The `ws_2` gazetteer carries the term; the firm-wide catalog does not. */
const givenWorkspaceScopedTerm = (): void => {
  anonymizeTextFieldsMock.mockImplementation(redactGazetteerTerms);
  loadGazetteerByWorkspaceMock.mockImplementation(
    async ({ workspaceIds }: { workspaceIds: readonly string[] }) =>
      await Promise.resolve(
        new Map(
          workspaceIds.map((workspaceId) => [
            workspaceId,
            workspaceId === "ws_2" ? [{ canonical: WORKSPACE_TERM }] : [],
          ]),
        ),
      ),
  );
};

const finalizeMcpEgress = async (
  options: Omit<Parameters<typeof finalizeToolEgress>[0], "outputSchema">,
) =>
  serializeToolResult(
    await finalizeToolEgress(
      { ...options, outputSchema: undefined },
      {
        anonymizeTextFields: anonymizeTextFieldsForTest,
        loadAnonymizationAllowlistCanonicalsByWorkspace:
          loadAllowlistByWorkspaceMock,
        loadAnonymizationGazetteerEntriesByWorkspace:
          loadGazetteerByWorkspaceMock,
      },
    ),
  );

const createContext = (): AuthorizedMcpRequestContext => {
  const scopedDb = scopedDbDouble(mock());
  return authorizedMcpContextForTest({
    accessibleWorkspaceIds: [toSafeId<"workspace">("ws_1")],
    accessibleWorkspaceIdSet: new Set(["ws_1"]),
    accessibleWorkspaceStatusById: new Map([["ws_1", "active"]]),
    accessibleWorkspaces: [],
    grantedScopes: [],
    memberRole: "owner",
    organizationId: toSafeId<"organization">("org_1"),
    recordAuditEvent: asTestRaw(mock(async () => undefined)),
    safeDb: toSafeDbMock(scopedDb),
    scopedDb,
    userId: toSafeId<"user">("user_1"),
    userEmail: "standard@example.test",
  });
};

const parseText = (result: CallToolResult): unknown => {
  const item = result.content.at(0);
  if (!item || item.type !== "text") {
    throw new Error("Expected a text MCP response");
  }
  return JSON.parse(item.text);
};

const parsePayload = (result: CallToolResult) =>
  asTestRaw<{
    text: string;
    title: string;
    nextCursor: string | null;
    metadata: { anonymized?: boolean; charCount: number };
  }>(parseText(result));

describe("finalizeMcpEgress", () => {
  test("anonymized continuation windows reuse session fields across document scales", async () => {
    windowAnonymizationCache.clear();
    givenWorkspaceScopedTerm();
    for (const scale of [1, 10]) {
      const context = createContext();
      context.request = new Request("https://example.test/mcp", {
        headers: { authorization: `Bearer synthetic-session-${scale}` },
      });
      const source = `${WORKSPACE_TERM} body. `.repeat(1000 * scale);
      const read = async (cursor?: string) =>
        await runWithQueryCounter(async () => {
          const payload = {
            text: source,
            charCount: source.length,
            truncated: false,
            nextCursor: ((): string | null => null)(),
          };
          const result = await finalizeMcpEgress({
            context,
            mode: "anonymized",
            response: {
              egress: "structured",
              payload,
              textFields: [
                {
                  workspaceId: "ws_2",
                  value: source,
                  apply: (text) => {
                    payload.text = text;
                  },
                },
              ],
              window: {
                surface: "mcp-anonymized",
                cursor,
                maxChars: 8000,
                read: () => payload.text,
                apply: (window) => {
                  Object.assign(payload, window);
                },
              },
            },
          });
          return { payload: parsePayload(result), work: currentReadWork() };
        });
      const before = anonymizeTextFieldsMock.mock.calls.length;
      const first = await read();
      expect(first.payload.nextCursor).toBeString();
      const page = await read(first.payload.nextCursor ?? undefined);
      expect(anonymizeTextFieldsMock.mock.calls.length - before).toBe(1);
      expect(page.work?.cacheHits).toBe(1);
      expect(page.payload.text).not.toContain(WORKSPACE_TERM);
      // Policy is live on every request, including cache hits.
      loadGazetteerByWorkspaceMock.mockImplementation(emptyCatalogsByWorkspace);
      await read(first.payload.nextCursor ?? undefined);
      expect(anonymizeTextFieldsMock.mock.calls.length - before).toBe(2);
      givenWorkspaceScopedTerm();
      context.request = new Request("https://example.test/mcp", {
        headers: { authorization: `Bearer different-session-${scale}` },
      });
      await read(first.payload.nextCursor ?? undefined);
      expect(anonymizeTextFieldsMock.mock.calls.length - before).toBe(3);
    }
  });

  afterAll(() => {
    mock.restore();
  });

  beforeEach(() => {
    anonymizeTextFieldsMock.mockReset();
    loadGazetteerByWorkspaceMock.mockReset();
    loadGazetteerByWorkspaceMock.mockImplementation(emptyCatalogsByWorkspace);
    loadAllowlistByWorkspaceMock.mockReset();
    loadAllowlistByWorkspaceMock.mockImplementation(emptyCatalogsByWorkspace);
  });

  const FINISHED = [
    { status: "success" as const, data: { message: "already done" } },
    {
      status: "error" as const,
      error: { type: "text", message: "no" } as const,
    },
  ];

  test.each(FINISHED)(
    "returns a finished $status of a tool served as it is untouched",
    async (finished) => {
      expect(
        await finalizeToolEgress({
          outputSchema: undefined,
          context: createContext(),
          mode: "anonymized",
          exposure: "passthrough",
          response: finished,
        }),
      ).toBe(finished);
      expect(anonymizeTextFieldsMock).not.toHaveBeenCalled();
    },
  );

  test.each([undefined, "anonymize", "excluded"] as const)(
    "takes a finished success of a tool that anonymizes for a defect (%s)",
    async (exposure) => {
      const finished = {
        outputSchema: undefined,
        context: createContext(),
        exposure,
        response: { status: "success", data: { message: "done" } },
      } as const;
      expect(
        await rejectionOf(
          finalizeToolEgress({ ...finished, mode: "anonymized" }),
        ),
      ).toMatchObject({
        message: "A tool that anonymizes must answer with an egress plan",
      });
      expect(await finalizeToolEgress({ ...finished, mode: "default" })).toBe(
        finished.response,
      );
    },
  );

  test("compatFetch windows the raw text in default mode without anonymizing", async () => {
    const rawText = `${"x".repeat(8000)}${"y".repeat(10)}`;
    const plan: McpEgressPlan = {
      egress: "compatFetch",
      cursor: undefined,
      id: "entity_1",
      maxChars: 8000,
      subject: { kind: "document", missingText: null, workspaceId: "ws_1" },
      text: rawText,
      title: "John Smith SPA",
      url: "https://example.test/doc",
    };

    const payload = parsePayload(
      await finalizeMcpEgress({
        context: createContext(),
        mode: "default",
        response: plan,
      }),
    );

    expect(payload.title).toBe("John Smith SPA");
    expect(payload.text).toBe("x".repeat(8000));
    expect(payload.metadata.anonymized).toBeUndefined();
    expect(anonymizeTextFieldsMock).not.toHaveBeenCalled();
  });

  test("compatFetch anonymizes the whole document before windowing, keeping placeholders stable across windows", async () => {
    // The anonymized document is longer than a single window and repeats the
    // same entity's placeholder in two different windows. Anonymizing the whole
    // document once (not per window) is what keeps `[PERSON_1]` intact at each
    // window edge and numbered consistently across windows.
    const person = "[PERSON_1]";
    const anonText = `${person}0123456789${person}abcdefghijTAIL`;
    anonymizeTextFieldsMock.mockResolvedValue(
      Result.ok({
        entityCount: 1,
        fields: ["[PERSON_1] SPA", anonText],
      }),
    );

    const basePlan = {
      egress: "compatFetch" as const,
      id: "entity_1",
      maxChars: 20,
      // Raw text contains the real name; it must never appear in any window.
      subject: {
        kind: "document" as const,
        missingText: null,
        workspaceId: "ws_1",
      },
      text: "John Smith met John Smith at the office to sign the SPA.",
      title: "John Smith SPA",
      url: "https://example.test/doc",
    };

    const context = createContext();
    const window1 = parsePayload(
      await finalizeMcpEgress({
        context,
        mode: "anonymized",
        response: { ...basePlan, cursor: undefined },
      }),
    );

    // Anonymization ran exactly once, on the whole raw title + text.
    expect(anonymizeTextFieldsMock).toHaveBeenCalledTimes(1);
    expect(anonymizeTextFieldsMock.mock.calls.at(0)?.[0]).toMatchObject({
      // One document, one workspace: the redactor reads the catalogs itself,
      // which is already a single pair of queries.
      catalogs: { type: "database" },
      fields: [basePlan.title, basePlan.text],
      workspaceId: "ws_1",
    });

    expect(window1.title).toBe("[PERSON_1] SPA");
    expect(window1.text).toBe("[PERSON_1]0123456789");
    expect(window1.text).toContain("[PERSON_1]");
    expect(window1.text).not.toContain("John Smith");
    expect(window1.metadata.anonymized).toBe(true);
    expect(window1.metadata.charCount).toBe(anonText.length);
    expect(window1.nextCursor).not.toBeNull();

    const window2 = parsePayload(
      await finalizeMcpEgress({
        context,
        mode: "anonymized",
        response: { ...basePlan, cursor: window1.nextCursor ?? undefined },
      }),
    );

    // Same entity, same placeholder, intact at the next window's edge.
    expect(window2.text).toBe("[PERSON_1]abcdefghij");
    expect(window2.text.startsWith("[PERSON_1]")).toBe(true);
    expect(window2.text).not.toContain("John Smith");

    const window3 = parsePayload(
      await finalizeMcpEgress({
        context,
        mode: "anonymized",
        response: { ...basePlan, cursor: window2.nextCursor ?? undefined },
      }),
    );
    expect(window3.text).toBe("TAIL");
    expect(window3.nextCursor).toBeNull();

    // The windows reconstruct exactly the anonymized document.
    expect(window1.text + window2.text + window3.text).toBe(anonText);
    // Anonymization still ran only three times total (once per call), never
    // re-anonymizing a slice.
    expect(anonymizeTextFieldsMock).toHaveBeenCalledTimes(3);
  });

  test("compatSearch strips workspaceId in default mode and anonymizes titles in anonymized mode", async () => {
    const results = [
      {
        kind: "matter" as const,
        id: "entity_1",
        title: "John Smith SPA",
        url: "https://example.test/1",
        workspaceId: "ws_1",
      },
    ];

    const defaultPayload = asTestRaw<{
      results: { workspaceId?: string; title: string }[];
    }>(
      parseText(
        await finalizeMcpEgress({
          context: createContext(),
          mode: "default",
          response: { egress: "compatSearch", nextCursor: null, results },
        }),
      ),
    );
    expect(defaultPayload.results[0]?.workspaceId).toBeUndefined();
    expect(defaultPayload.results[0]?.title).toBe("John Smith SPA");
    expect(anonymizeTextFieldsMock).not.toHaveBeenCalled();

    anonymizeTextFieldsMock.mockResolvedValue(
      Result.ok({
        entityCount: 1,
        fields: ["[PERSON_1] SPA"],
      }),
    );
    const anonPayload = asTestRaw<{
      results: { workspaceId?: string; title: string }[];
    }>(
      parseText(
        await finalizeMcpEgress({
          context: createContext(),
          mode: "anonymized",
          response: { egress: "compatSearch", nextCursor: null, results },
        }),
      ),
    );
    expect(anonPayload.results[0]?.title).toBe("[PERSON_1] SPA");
    expect(anonPayload.results[0]?.workspaceId).toBeUndefined();
  });

  test("structured plan batches anonymization per workspace and applies it back", async () => {
    // Two matters in two workspaces. Each workspace anonymizes in its own
    // batch, so placeholders reset per tenant and cannot cross-reference.
    const matters = [
      { id: "ws_1", name: "John Smith Ltd" },
      { id: "ws_2", name: "Jane Doe GmbH" },
    ];
    anonymizeTextFieldsMock
      .mockResolvedValueOnce(
        Result.ok({ entityCount: 1, fields: ["[PERSON_1] Ltd"] }),
      )
      .mockResolvedValueOnce(
        Result.ok({ entityCount: 1, fields: ["[PERSON_1] GmbH"] }),
      );

    const payload = asTestRaw<{ matters: { id: string; name: string }[] }>(
      parseText(
        await finalizeMcpEgress({
          context: createContext(),
          mode: "anonymized",
          response: {
            egress: "structured",
            payload: { matters },
            textFields: matters.map((matter) => ({
              apply: (value: string) => {
                matter.name = value;
              },
              value: matter.name,
              workspaceId: matter.id,
            })),
          },
        }),
      ),
    );

    expect(payload.matters[0]?.name).toBe("[PERSON_1] Ltd");
    expect(payload.matters[1]?.name).toBe("[PERSON_1] GmbH");
    expect(anonymizeTextFieldsMock).toHaveBeenCalledTimes(2);
    expect(anonymizeTextFieldsMock.mock.calls.at(0)?.[0]).toMatchObject({
      fields: ["John Smith Ltd"],
      workspaceId: "ws_1",
    });
    expect(anonymizeTextFieldsMock.mock.calls.at(1)?.[0]).toMatchObject({
      fields: ["Jane Doe GmbH"],
      workspaceId: "ws_2",
    });
  });

  test("structured plan anonymizes the whole field before windowing it", async () => {
    // The window field is anonymized first, so the redacted placeholder is
    // intact at the window edge and the raw name never appears in any slice.
    anonymizeTextFieldsMock.mockResolvedValue(
      Result.ok({
        entityCount: 1,
        fields: ["[PERSON_1] doc", `[PERSON_1] signed here and there`],
      }),
    );
    const payload: {
      name: string;
      text: string;
      charCount: number;
      truncated: boolean;
      nextCursor: string | null;
    } = {
      name: "John Smith doc",
      text: "John Smith signed here and there",
      charCount: 0,
      truncated: false,
      nextCursor: null,
    };

    const result = asTestRaw<typeof payload>(
      parseText(
        await finalizeMcpEgress({
          context: createContext(),
          mode: "anonymized",
          response: {
            egress: "structured",
            payload,
            textFields: [
              {
                apply: (value: string) => {
                  payload.name = value;
                },
                value: payload.name,
                workspaceId: "ws_1",
              },
              {
                apply: (value: string) => {
                  payload.text = value;
                },
                value: payload.text,
                workspaceId: "ws_1",
              },
            ],
            window: {
              surface: "mcp-anonymized",
              cursor: undefined,
              maxChars: 10,
              read: () => payload.text,
              apply: (textWindow) => {
                payload.text = textWindow.text;
                payload.charCount = textWindow.charCount;
                payload.truncated = textWindow.truncated;
                payload.nextCursor = textWindow.nextCursor;
              },
            },
          },
        }),
      ),
    );

    // First 10 chars of the ANONYMIZED text, not the raw text.
    expect(result.text).toBe("[PERSON_1]");
    expect(result.text).not.toContain("John Smith");
    expect(result.charCount).toBe("[PERSON_1] signed here and there".length);
    expect(result.truncated).toBe(true);
    expect(result.nextCursor).not.toBeNull();
    expect(result.name).toBe("[PERSON_1] doc");
  });

  test("structured plan redacts a term the deny-list holds against one workspace only", async () => {
    // The deny-list is org-wide terms plus the terms of the workspace whose
    // text is being anonymized, so each group must be measured against its own
    // workspace tier: a gazetteer resolved once for the whole payload sees the
    // firm-wide half alone and leaves `ws_2`'s term standing.
    givenWorkspaceScopedTerm();
    const matters = [
      { id: "ws_1", name: `${WORKSPACE_TERM} Ltd` },
      { id: "ws_2", name: `${WORKSPACE_TERM} GmbH` },
    ];

    const payload = asTestRaw<{ matters: { id: string; name: string }[] }>(
      parseText(
        await finalizeMcpEgress({
          context: createContext(),
          mode: "anonymized",
          response: {
            egress: "structured",
            payload: { matters },
            textFields: matters.map((matter) => ({
              apply: (value: string) => {
                matter.name = value;
              },
              value: matter.name,
              workspaceId: matter.id,
            })),
          },
        }),
      ),
    );

    expect(payload.matters[1]?.name).toBe("[ORG_1] GmbH");
    // The term is not on the firm-wide catalog, so `ws_1` keeps it.
    expect(payload.matters[0]?.name).toBe(`${WORKSPACE_TERM} Ltd`);
    // One read for the payload, naming both workspaces, and each group is
    // redacted against its own tier of the result.
    expect(loadGazetteerByWorkspaceMock).toHaveBeenCalledTimes(1);
    expect(loadGazetteerByWorkspaceMock.mock.calls.at(0)?.[0]).toMatchObject({
      workspaceIds: ["ws_1", "ws_2"],
    });
    const preloadedCanonicals = anonymizeTextFieldsMock.mock.calls.map(
      (call) => {
        const { catalogs } = asTestRaw<[AnonymizeTextFieldsInput]>(call)[0];
        if (catalogs.type !== "preloaded") {
          throw new Error("Expected the egress pipeline to preload catalogs");
        }
        return asTestRaw<{ canonical: string }[]>(
          catalogs.gazetteerEntries,
        ).map((entry) => entry.canonical);
      },
    );
    expect(preloadedCanonicals).toEqual([[], [WORKSPACE_TERM]]);
  });

  test("reads both catalogs once for the whole payload, not once per workspace", async () => {
    // Three workspaces, one anonymization call each, but a fixed two reads:
    // the query count must not scale with the number of workspaces.
    const matters = [
      { id: "ws_1", name: "John Smith Ltd" },
      { id: "ws_2", name: "Jane Doe GmbH" },
      { id: "ws_3", name: "Erika Mustermann AG" },
    ];
    anonymizeTextFieldsMock.mockResolvedValue(
      Result.ok({
        entityCount: 1,
        fields: ["[PERSON_1]"],
      }),
    );

    await finalizeMcpEgress({
      context: createContext(),
      mode: "anonymized",
      response: {
        egress: "structured",
        payload: { matters },
        textFields: matters.map((matter) => ({
          apply: (value: string) => {
            matter.name = value;
          },
          value: matter.name,
          workspaceId: matter.id,
        })),
      },
    });

    expect(anonymizeTextFieldsMock).toHaveBeenCalledTimes(3);
    expect(loadGazetteerByWorkspaceMock).toHaveBeenCalledTimes(1);
    expect(loadAllowlistByWorkspaceMock).toHaveBeenCalledTimes(1);
    for (const loader of [
      loadGazetteerByWorkspaceMock,
      loadAllowlistByWorkspaceMock,
    ]) {
      expect(loader.mock.calls.at(0)?.[0]).toMatchObject({
        organizationId: toSafeId<"organization">("org_1"),
        workspaceIds: ["ws_1", "ws_2", "ws_3"],
      });
    }
  });

  test("refuses to anonymize a workspace the catalogs do not answer for", async () => {
    // A loader that skips a requested id would otherwise hand that workspace
    // an empty deny-list and ship its terms unredacted.
    loadGazetteerByWorkspaceMock.mockResolvedValue(new Map());

    // bun-types declares `.rejects.toThrow` as void, so awaiting it trips
    // type-aware lint; capture the rejection explicitly instead.
    const rejection: unknown = await finalizeMcpEgress({
      context: createContext(),
      mode: "anonymized",
      response: {
        egress: "structured",
        payload: {},
        textFields: [
          {
            apply: () => undefined,
            value: "John Smith Ltd",
            workspaceId: "ws_1",
          },
        ],
      },
    })
      .then(() => null)
      .catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(Error);
    expect(
      rejection instanceof Error ? rejection.message : String(rejection),
    ).toMatch(/Anonymization catalog missing/u);
    expect(anonymizeTextFieldsMock).not.toHaveBeenCalled();
  });

  test("compatSearch redacts a term the deny-list holds against one workspace only", async () => {
    givenWorkspaceScopedTerm();
    const results = [
      {
        kind: "matter" as const,
        id: "entity_2",
        title: `${WORKSPACE_TERM} SPA`,
        url: "https://example.test/2",
        workspaceId: "ws_2",
      },
    ];

    const payload = asTestRaw<{ results: { title: string }[] }>(
      parseText(
        await finalizeMcpEgress({
          context: createContext(),
          mode: "anonymized",
          response: { egress: "compatSearch", nextCursor: null, results },
        }),
      ),
    );

    expect(payload.results[0]?.title).toBe("[ORG_1] SPA");
  });

  test("structured plan windows raw text and skips anonymization in default mode", async () => {
    const payload: {
      text: string;
      charCount: number;
      truncated: boolean;
      nextCursor: string | null;
    } = {
      text: "John Smith signed here",
      charCount: 0,
      truncated: false,
      nextCursor: null,
    };

    const result = asTestRaw<typeof payload>(
      parseText(
        await finalizeMcpEgress({
          context: createContext(),
          mode: "default",
          response: {
            egress: "structured",
            payload,
            textFields: [
              {
                apply: (value: string) => {
                  payload.text = value;
                },
                value: payload.text,
                workspaceId: "ws_1",
              },
            ],
            window: {
              surface: "mcp-anonymized",
              cursor: undefined,
              maxChars: 10,
              read: () => payload.text,
              apply: (textWindow) => {
                payload.text = textWindow.text;
                payload.charCount = textWindow.charCount;
                payload.truncated = textWindow.truncated;
                payload.nextCursor = textWindow.nextCursor;
              },
            },
          },
        }),
      ),
    );

    expect(result.text).toBe("John Smith");
    expect(result.charCount).toBe("John Smith signed here".length);
    expect(anonymizeTextFieldsMock).not.toHaveBeenCalled();
  });
});

describe("an anonymizer failure at egress", () => {
  beforeEach(() => {
    anonymizeTextFieldsMock.mockReset();
    anonymizeTextFieldsMock.mockRejectedValue(
      new Error("anonymizer unavailable"),
    );
    loadGazetteerByWorkspaceMock.mockReset();
    loadGazetteerByWorkspaceMock.mockImplementation(emptyCatalogsByWorkspace);
    loadAllowlistByWorkspaceMock.mockReset();
    loadAllowlistByWorkspaceMock.mockImplementation(emptyCatalogsByWorkspace);
  });

  afterEach(() => {
    resetMetricLineSinkForTesting();
  });

  /** One anonymized plan per egress variant, each carrying tenant text. */
  const ANONYMIZED_PLANS = {
    compatFetch: () => ({
      cursor: undefined,
      egress: "compatFetch",
      id: "entity_1",
      maxChars: 100,
      subject: { kind: "document", missingText: null, workspaceId: "ws_1" },
      text: "John Smith signed here",
      title: "John Smith SPA",
      url: "https://example.test/doc",
    }),
    compatSearch: () => ({
      egress: "compatSearch",
      nextCursor: null,
      results: [
        {
          id: "entity_1",
          kind: "matter",
          title: "John Smith SPA",
          url: "https://example.test/1",
          workspaceId: "ws_1",
        },
      ],
    }),
    structured: () => {
      const payload = { name: "John Smith Ltd" };
      return {
        egress: "structured",
        payload,
        textFields: [
          {
            apply: (value: string) => {
              payload.name = value;
            },
            value: payload.name,
            workspaceId: "ws_1",
          },
        ],
      };
    },
  } as const satisfies Record<McpEgressPlan["egress"], () => McpEgressPlan>;

  for (const [egress, plan] of Object.entries(ANONYMIZED_PLANS)) {
    test(`${egress} is refused without its text and counts one refusal`, async () => {
      const lines: string[] = [];
      setMetricLineSinkForTesting((line) => {
        lines.push(line);
      });

      const result = await finalizeMcpEgress({
        context: createContext(),
        mode: "anonymized",
        response: plan(),
      });
      expect(anonymizeTextFieldsMock).toHaveBeenCalledTimes(1);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain(
        "Tool output could not be anonymized",
      );
      expect(JSON.stringify(result)).not.toContain("John Smith");
      expect(lines.map((line): unknown => JSON.parse(line))).toEqual([
        expect.objectContaining({
          AnonymizationRefusals: 1,
          reason: "pipeline_error",
          site: "mcp_egress",
        }),
      ]);
    });
  }
});

describe("a refusal of a tool that anonymizes", () => {
  const STORED_NAME = "Ludmila Hlaváčová";

  const refusalOf = (code: McpErrorCode) => {
    const words = {
      message: `No single match for ${STORED_NAME}`,
      hint: `Pass the id of ${STORED_NAME}`,
      retryable: false,
    };
    return code === "validation_error"
      ? structuredErrorResult({
          ...words,
          code,
          issues: [
            {
              path: "name",
              message: `${STORED_NAME} is not a name here`,
              reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
            },
          ],
        })
      : structuredErrorResult({ ...words, code });
  };

  const FAILURES = {
    "the anonymizer fails": () => {
      anonymizeTextFieldsMock.mockRejectedValue(new TypeError("down"));
    },
    "its terms cannot be read": () => {
      loadGazetteerByWorkspaceMock.mockRejectedValue(new TypeError("down"));
    },
    "its exceptions cannot be read": () => {
      loadAllowlistByWorkspaceMock.mockRejectedValue(new TypeError("down"));
    },
  };

  beforeEach(() => {
    anonymizeTextFieldsMock.mockImplementation(redactGazetteerTerms);
    loadGazetteerByWorkspaceMock.mockImplementation(emptyCatalogsByWorkspace);
    loadAllowlistByWorkspaceMock.mockImplementation(emptyCatalogsByWorkspace);
  });

  for (const [when, fail] of Object.entries(FAILURES)) {
    test(`keeps its code and says a fixed sentence when ${when}`, async () => {
      fail();
      for (const code of MCP_ERROR_CODES) {
        const refusal = refusalOf(code);
        const finished = await finalizeToolEgress(
          {
            outputSchema: undefined,
            context: createContext(),
            mode: "anonymized",
            response: refusal,
          },
          {
            anonymizeTextFields: anonymizeTextFieldsForTest,
            loadAnonymizationAllowlistCanonicalsByWorkspace:
              loadAllowlistByWorkspaceMock,
            loadAnonymizationGazetteerEntriesByWorkspace:
              loadGazetteerByWorkspaceMock,
          },
        );
        expect(finished).toMatchObject({
          status: "error",
          error: { code, message: REFUSAL_SENTENCES[code], retryable: false },
        });
        expect(JSON.stringify(finished)).not.toContain(STORED_NAME);
        expect(JSON.stringify(refusal)).toContain(STORED_NAME);
      }
    });
  }

  const NAMED = [
    [{ matter_id: "ws_2" }, "[ORG_1]"],
    [{ ids: ["ws_2"], detail: "full" }, "[ORG_1]"],
    [{ query: "a" }, WORKSPACE_TERM],
    [{ matter_id: "ws_3" }, WORKSPACE_TERM],
  ] as const;

  test.each(NAMED)(
    "is held to the terms of the matter the call names (%j)",
    async (args, expected) => {
      givenWorkspaceScopedTerm();
      const result = await finalizeMcpEgress({
        args,
        context: {
          ...createContext(),
          accessibleWorkspaceIdSet: new Set(["ws_1", "ws_2"]),
        },
        mode: "anonymized",
        response: structuredErrorResult({
          code: "conflict",
          message: `${WORKSPACE_TERM} is closed`,
        }),
      });
      expect(JSON.stringify(result)).toContain(`${expected} is closed`);
    },
  );
});

describe("egress whose anonymization output lost its field structure", () => {
  const RAW_NAME = "John Smith";
  const damagingDependencies = createRewritingAnonymizeDependencies((text) =>
    replaceFirstFieldDelimiterToken(text, "[ORGANIZATION_1]"),
  );
  const finalizeWithDamagedOutput = async (
    response: Parameters<typeof finalizeToolEgress>[0]["response"],
  ) => {
    let anonymizeCalls = 0;
    const metricLines: string[] = [];
    setMetricLineSinkForTesting((line) => {
      metricLines.push(line);
    });
    const result = serializeToolResult(
      await finalizeToolEgress(
        {
          outputSchema: undefined,
          context: createContext(),
          mode: "anonymized",
          response,
        },
        {
          anonymizeTextFields: async (input) => {
            anonymizeCalls += 1;
            return await anonymizeTextFieldsWithDependencies({
              ...input,
              dependencies: damagingDependencies,
            });
          },
          loadAnonymizationAllowlistCanonicalsByWorkspace: asTestRaw(
            emptyCatalogsByWorkspace,
          ),
          loadAnonymizationGazetteerEntriesByWorkspace: asTestRaw(
            emptyCatalogsByWorkspace,
          ),
        },
      ),
    );
    return { anonymizeCalls, metricLines, result };
  };

  afterEach(() => {
    resetMetricLineSinkForTesting();
  });

  const expectRefusedWithoutRawText = ({
    anonymizeCalls,
    metricLines,
    result,
  }: Awaited<ReturnType<typeof finalizeWithDamagedOutput>>) => {
    // The fixture must reach the anonymizer, or the refusal proves nothing.
    expect(anonymizeCalls).toBeGreaterThan(0);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(RAW_NAME);
    // The refusal is counted once, as a damaged field structure.
    expect(metricLines.map((line): unknown => JSON.parse(line))).toEqual([
      expect.objectContaining({
        AnonymizationRefusals: 1,
        reason: "field_boundary",
        site: "mcp_egress",
      }),
    ]);
  };

  test("a fetched document is refused", async () => {
    expectRefusedWithoutRawText(
      await finalizeWithDamagedOutput({
        egress: "compatFetch",
        cursor: undefined,
        id: "entity_1",
        maxChars: 100,
        subject: { kind: "document", missingText: null, workspaceId: "ws_1" },
        text: `${RAW_NAME} signed the SPA.`,
        title: `${RAW_NAME} SPA`,
        url: "https://example.test/doc",
      }),
    );
  });

  test("search titles are refused", async () => {
    expectRefusedWithoutRawText(
      await finalizeWithDamagedOutput({
        egress: "compatSearch",
        nextCursor: null,
        results: [
          {
            kind: "matter",
            id: "entity_1",
            title: `${RAW_NAME} SPA`,
            url: "https://example.test/1",
            workspaceId: "ws_1",
          },
        ],
      }),
    );
  });

  test("a structured payload is refused", async () => {
    const payload = { name: `${RAW_NAME} Ltd` };
    expectRefusedWithoutRawText(
      await finalizeWithDamagedOutput({
        egress: "structured",
        payload,
        textFields: [
          {
            apply: (value: string) => {
              payload.name = value;
            },
            value: payload.name,
            workspaceId: "ws_1",
          },
        ],
      }),
    );
  });
});
