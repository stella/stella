import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { AGENT_INPUT_REFUSAL_REASON } from "@stll/agent-input";
import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  resetAnalyticsForTesting,
  setAnalyticsForTesting,
} from "@/api/lib/analytics/client";
import { SERVER_ANALYTICS_EVENTS } from "@/api/lib/analytics/server-analytics";
import {
  type LogRecord,
  resetLogSinkForTesting,
  setLogSinkForTesting,
} from "@/api/lib/observability/logger";
import {
  resetMetricLineSinkForTesting,
  setMetricLineSinkForTesting,
} from "@/api/lib/observability/request-metrics";
import { reportPublicReadSlotWait } from "@/api/lib/rate-limit/mcp-public-read-admission";
import { SYNTHETIC_PRINCIPAL } from "@/api/lib/synthetic-principal/constants";
import type { McpRequestContext } from "@/api/mcp/context";
import { observeMcpToolCall } from "@/api/mcp/observe-tool-call";
import {
  observeMcpRequest,
  setMcpMetricProtocolPath,
  setMcpMetricToolName,
} from "@/api/mcp/request-metrics";
import {
  ALL_MCP_TOOL_DEFINITIONS,
  getStaticMcpToolDefinition,
} from "@/api/mcp/static-tool-definitions";
import { MCP_INTERNAL_TOOL_FAILURE } from "@/api/mcp/tool-call-outcome";
import {
  MCP_TOOL_CALL_PHASE,
  timeMcpToolCallPhase,
} from "@/api/mcp/tool-call-phases";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

afterEach(() => {
  resetLogSinkForTesting();
  resetMetricLineSinkForTesting();
  resetAnalyticsForTesting();
});

const customerContext = (overrides: Record<string, unknown> = {}) =>
  asTestRaw<McpRequestContext>({
    organizationId: "org_customer",
    userId: "user_customer",
    sessionCredentialType: "oauth_client",
    ...overrides,
  });

const result = (value: Partial<CallToolResult> = {}): CallToolResult => ({
  content: [{ type: "text", text: "ok" }],
  ...value,
});

const envelope = (code: string, message = "refused"): CallToolResult => ({
  content: [
    { type: "text", text: JSON.stringify({ error: { code, message } }) },
  ],
  isError: true,
});

const toolEvents = (
  events: ReturnType<typeof installRecordingAnalytics>["events"],
) =>
  events.filter(({ event }) => event === SERVER_ANALYTICS_EVENTS.mcpToolCalled);

describe("MCP tool product analytics", () => {
  test("does not copy hostile call data or a tenant-defined tool name", async () => {
    const marker = "HOSTILE_PRIVATE_MARKER_7f02";
    const recording = installRecordingAnalytics();
    const hostileArguments = { query: marker };

    await observeMcpToolCall({
      context: customerContext(),
      mode: "default",
      toolName: `tenant_${marker}`,
      run: async () => {
        expect(hostileArguments.query).toBe(marker);
        return {
          content: [{ type: "text", text: marker }],
          structuredContent: { document: marker },
          isError: true,
        };
      },
    });

    const captured = toolEvents(recording.events);
    expect(captured).toHaveLength(1);
    expect(JSON.stringify(captured.at(0))).not.toContain(marker);
    expect(captured.at(0)?.properties).toMatchObject({ tool: "unknown" });
  });

  test("does not copy a hostile refusal code or message", async () => {
    const marker = "HOSTILE_PRIVATE_MARKER_c41d";
    const recording = installRecordingAnalytics();

    await observeMcpToolCall({
      context: customerContext(),
      mode: "default",
      toolName: "list_matters",
      run: async () => envelope(`code_${marker}`, `message ${marker}`),
    });

    const captured = toolEvents(recording.events);
    expect(captured).toHaveLength(1);
    expect(JSON.stringify(captured.at(0))).not.toContain(marker);
    expect(captured.at(0)?.properties).toMatchObject({
      outcome: "refused",
      error_code: "unknown",
    });
  });

  test("does not copy a thrown error's message", async () => {
    const marker = "HOSTILE_PRIVATE_MARKER_9b3e";
    const failure = new Error(`failed on ${marker}`);
    const recording = installRecordingAnalytics();

    const rejection = await rejectionOf(
      observeMcpToolCall({
        context: customerContext(),
        mode: "default",
        toolName: "list_matters",
        run: async () => {
          throw failure;
        },
      }),
    );
    expect(rejection).toBe(failure);
    expect(String(rejection)).toContain(marker);

    const captured = toolEvents(recording.events);
    expect(captured).toHaveLength(1);
    expect(JSON.stringify(captured.at(0))).not.toContain(marker);
    expect(captured.at(0)?.properties).toMatchObject({
      outcome: "internal_error",
      error_class: "unknown",
    });
  });

  test.each([
    ["ok", result(), {}],
    ["refused", envelope("not_found"), { error_code: "not_found" }],
    ["refused", envelope("tenant_private_code"), { error_code: "unknown" }],
    ["tool_error", result({ isError: true }), {}],
    [
      "internal_error",
      { ...envelope("internal_error"), [MCP_INTERNAL_TOOL_FAILURE]: true },
      { error_class: "unknown" },
    ],
  ] as const)(
    "reports %s without payload data",
    async (outcome, callResult, extra) => {
      const recording = installRecordingAnalytics();
      await observeMcpToolCall({
        context: customerContext(),
        mode: "default",
        toolName: "list_matters",
        run: async () => callResult,
      });

      expect(toolEvents(recording.events).at(0)?.properties).toMatchObject({
        outcome,
        ...extra,
      });
    },
  );

  test("does not report service principals", async () => {
    const recording = installRecordingAnalytics();
    await observeMcpToolCall({
      context: customerContext({
        organizationId: SYNTHETIC_PRINCIPAL.org.id,
        userId: SYNTHETIC_PRINCIPAL.user.id,
      }),
      mode: "default",
      toolName: "list_matters",
      run: async () => result(),
    });
    expect(toolEvents(recording.events)).toHaveLength(0);
  });

  test("a throwing analytics client cannot alter the tool result", async () => {
    setAnalyticsForTesting({
      capture: () => {
        throw new Error("analytics unavailable");
      },
      identifyOrganizationGroup: () => undefined,
      flush: async () => await Promise.resolve(),
    });
    const expected = result({ structuredContent: { safe: true } });
    const actual = await observeMcpToolCall({
      context: customerContext(),
      mode: "default",
      toolName: "list_matters",
      run: async () => expected,
    });
    expect(actual).toBe(expected);
  });

  test("nested admission and execution emit one modern-transport event", async () => {
    const recording = installRecordingAnalytics();
    const context = customerContext();
    await observeMcpRequest({
      method: "tools/call",
      mode: "default",
      run: async () => {
        setMcpMetricProtocolPath("modern");
        return await observeMcpToolCall({
          context,
          mode: "default",
          toolName: "list_matters",
          run: async () =>
            await observeMcpToolCall({
              context,
              mode: "default",
              toolName: "list_matters",
              run: async () => result(),
            }),
        });
      },
    });
    const captured = toolEvents(recording.events);
    expect(captured).toHaveLength(1);
    expect(captured.at(0)?.properties).toMatchObject({ transport: "modern" });
  });
});

test.each([
  "list_matters",
  "mcp__tenant_connector__lookup",
  "skill__tenant_research",
  "tenant_supplied_unknown",
])(
  "phase and tool-call observations classify %s identically",
  async (toolName) => {
    const logRecords: LogRecord[] = [];
    const metricLines: string[] = [];
    setLogSinkForTesting((record) => {
      logRecords.push(record);
    });
    setMetricLineSinkForTesting((line) => {
      metricLines.push(line);
    });
    const context = asTestRaw<AuthorizedMcpRequestContext>({});
    const callResult: CallToolResult = {
      content: [{ type: "text", text: "ok" }],
    };

    await observeMcpRequest({
      method: "tools/call",
      mode: "default",
      run: async () => {
        setMcpMetricToolName(toolName, { mode: "default", session: {} });
        return await observeMcpToolCall({
          context,
          mode: "default",
          toolName,
          run: async () => callResult,
        });
      },
    });

    const toolCallRecord = logRecords.find(
      ({ message }) => message === "mcp.tool_call.completed",
    );
    const phaseRecord = metricLines
      .map((line) =>
        asTestRaw<{ event?: unknown; toolName?: unknown }>(JSON.parse(line)),
      )
      .find((record) => record.event === "mcp.request.phases");
    expect(phaseRecord?.toolName).toBe(toolCallRecord?.attributes?.["tool"]);
  },
);

test.each([
  { waits: [], logged: undefined, recorded: undefined },
  { waits: [0], logged: 0, recorded: 0 },
  { waits: [300.4, 250.4], logged: 551, recorded: 550 },
])(
  "a call's log line and metric carry its wait for a slot: $waits",
  async ({ waits, logged, recorded }) => {
    const logRecords: LogRecord[] = [];
    const metricLines: string[] = [];
    setLogSinkForTesting((record) => {
      logRecords.push(record);
    });
    setMetricLineSinkForTesting((line) => {
      metricLines.push(line);
    });
    const recording = installRecordingAnalytics();
    await observeMcpRequest({
      method: "tools/call",
      mode: "default",
      run: async () =>
        await observeMcpToolCall({
          context: customerContext(),
          mode: "default",
          toolName: "read_statute",
          run: async () => {
            for (const waitedMs of waits) {
              reportPublicReadSlotWait(waitedMs);
            }
            return await Promise.resolve(result());
          },
        }),
    });
    const attributes = logRecords.find(
      ({ message }) => message === "mcp.tool_call.completed",
    )?.attributes;
    expect(attributes).toBeDefined();
    expect(attributes?.["slot_wait_ms"]).toBe(logged);
    if (logged !== undefined) {
      expect(toolEvents(recording.events).at(0)?.properties).toMatchObject({
        slot_wait_ms: logged,
      });
    }
    if (logged !== undefined && logged > 0) {
      // The injected wait exceeds all elapsed time, so work clamps at zero.
      expect(attributes?.["duration_ms"]).toBe(0);
    }
    const phases = metricLines
      .map((line) =>
        asTestRaw<{ event?: unknown; slotWait?: unknown }>(JSON.parse(line)),
      )
      .find((record) => record.event === "mcp.request.phases");
    expect(phases).toBeDefined();
    expect(phases?.slotWait).toBe(recorded);
  },
);

test("a call's log line carries the phases its tool timed, whole, added up, failed ones included", async () => {
  const logRecords: LogRecord[] = [];
  setLogSinkForTesting((record) => {
    logRecords.push(record);
  });
  const clock = { now: 0 };
  const realNow = performance.now.bind(performance);
  performance.now = () => clock.now;
  const advance = (ms: number) => async () => {
    clock.now += ms;
    await Promise.resolve();
  };
  try {
    await observeMcpToolCall({
      context: customerContext(),
      mode: "default",
      toolName: "search",
      run: async () => {
        await timeMcpToolCallPhase(MCP_TOOL_CALL_PHASE.matter, advance(120.4));
        await timeMcpToolCallPhase(MCP_TOOL_CALL_PHASE.decisions, advance(10));
        await rejectionOf(
          timeMcpToolCallPhase(MCP_TOOL_CALL_PHASE.decisions, async () => {
            clock.now += 5.3;
            await Promise.reject(new Error("The country read failed"));
          }),
        );
        return await Promise.resolve(result());
      },
    });
  } finally {
    performance.now = realNow;
  }
  // Outside a call the time goes nowhere, and nothing throws.
  await timeMcpToolCallPhase(MCP_TOOL_CALL_PHASE.corpus, advance(1));
  const attributes = logRecords.find(
    ({ message }) => message === "mcp.tool_call.completed",
  )?.attributes;
  expect(attributes?.["matter_ms"]).toBe(120);
  expect(attributes?.["decisions_ms"]).toBe(15);
  expect(attributes).not.toHaveProperty("corpus_ms");
  expect(attributes).not.toHaveProperty("statutes_ms");
});

describe("MCP tool refusal logs", () => {
  const completedRecord = async (
    callResult: CallToolResult,
    toolName = "search_case_law",
  ) => {
    const logRecords: LogRecord[] = [];
    setLogSinkForTesting((record) => {
      logRecords.push(record);
    });
    await observeMcpToolCall({
      context: customerContext(),
      mode: "default",
      toolName,
      run: async () => callResult,
    });
    return logRecords.find(
      ({ message }) => message === "mcp.tool_call.completed",
    )?.attributes;
  };

  test("a refusal names its code and the declared arguments it refused, never a value", async () => {
    const marker = "PRIVATE_QUERY_MARKER_51c3";
    const attributes = await completedRecord({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error: {
              code: "validation_error",
              message: `Invalid query ${marker}`,
              issues: [
                { path: "queries.0", message: marker },
                { path: "queries.1", message: marker },
                { path: "courts.2", message: marker },
                { path: marker, message: "Unknown key" },
                { path: "", message: marker },
              ],
            },
          }),
        },
      ],
      isError: true,
    });
    expect(attributes).toMatchObject({
      outcome: "tool_error",
      "error.code": "validation_error",
      refused_fields: "queries,courts",
    });
    expect(JSON.stringify(attributes)).not.toContain(marker);
  });

  test("a refusal names each refused field's closed reason, and a key the caller made up only as undeclared", async () => {
    const marker = "PRIVATE_KEY_MARKER_9d2e";
    const attributes = await completedRecord({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error: {
              code: "validation_error",
              message: marker,
              issues: [
                { path: "queries.0", message: marker, reason: "too_long" },
                { path: "courts", message: marker, reason: marker },
                { path: marker, message: marker, reason: "unknown_parameter" },
                { path: "", message: marker, reason: "conflict" },
              ],
            },
          }),
        },
      ],
      isError: true,
    });
    expect(attributes).toMatchObject({
      refused_fields: "queries,courts",
      refused_reasons:
        "queries/too_long,courts/unclassified,(undeclared)/unknown_parameter,(root)/conflict",
    });
    expect(JSON.stringify(attributes)).not.toContain(marker);
  });

  const validationRefusal = (issues: unknown[]): CallToolResult => ({
    content: [
      {
        type: "text",
        text: JSON.stringify({
          error: { code: "validation_error", message: "Refused", issues },
        }),
      },
    ],
    isError: true,
  });

  test("an unknown parameter is logged by name when some tool declares it, under its parent", async () => {
    const marker = "PRIVATE_KEY_MARKER_4b1a";
    const unknown = "unknown_parameter";
    const attributes = await completedRecord(
      validationRefusal([
        { path: "matter_id", message: marker, reason: unknown },
        { path: marker, message: marker, reason: unknown },
        { path: "source.query", message: marker, reason: unknown },
        { path: `source.${marker}.query`, message: marker, reason: unknown },
      ]),
      "lookup_court_proceeding",
    );
    expect(attributes).toMatchObject({
      refused_fields: "source",
      refused_reasons:
        "matter_id/unknown_parameter,(undeclared)/unknown_parameter,source.query/unknown_parameter,source.(undeclared)/unknown_parameter",
    });
    expect(JSON.stringify(attributes)).not.toContain(marker);
  });

  test("a refusal of any argument any tool declares reaches the log line as written", async () => {
    // The log sanitizer drops whole values that read as query text; an
    // argument such as `query` must not take its tool's reasons with it.
    const mangled: string[] = [];
    for (const { name, inputSchema } of ALL_MCP_TOOL_DEFINITIONS) {
      for (const argument of Object.keys(inputSchema.properties ?? {})) {
        const expected = `${argument}/${AGENT_INPUT_REFUSAL_REASON.notAdmitted}`;
        const attributes = await completedRecord(
          validationRefusal([
            {
              path: argument,
              message: "Refused",
              reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
            },
          ]),
          name,
        );
        if (attributes?.["refused_reasons"] !== expected) {
          mangled.push(`${name}.${argument}`);
        }
      }
    }
    expect(mangled).toEqual([]);
  });

  test("a validation refusal without a readable issue still logs a reason", async () => {
    for (const issues of [[], [{ path: 7, message: "Refused" }]]) {
      expect(await completedRecord(validationRefusal(issues))).toMatchObject({
        "error.code": "validation_error",
        refused_reasons: "(root)/unclassified",
      });
    }
  });

  test("no caller value reaches a refusal log line", async () => {
    const marker = "Q7zvCALLER";
    const callerText = fc.string({ maxLength: 12 }).map((s) => `${marker}${s}`);
    const declaredNames = (tool: string) =>
      Object.keys(
        getStaticMcpToolDefinition(tool, "default")?.inputSchema.properties ??
          {},
      );
    const declared = {
      search_case_law: declaredNames("search_case_law"),
      read_statute_provisions: declaredNames("read_statute_provisions"),
    };
    const tools = Object.keys(declared).filter(
      (tool): tool is keyof typeof declared => Object.hasOwn(declared, tool),
    );
    const reasons = Object.values(AGENT_INPUT_REFUSAL_REASON);
    await assertProperty(
      "no caller value reaches a refusal log line",
      fc.asyncProperty(
        fc.constantFrom(...tools).chain((tool) => {
          const names = declared[tool];
          const path = fc.oneof(
            fc.constantFrom("", "eli", "anchor", ...names),
            fc
              .tuple(fc.constantFrom(...names), callerText)
              .map(([name, rest]) => `${name}.${rest}`),
            callerText,
          );
          const issue = fc.record(
            {
              path,
              message: callerText,
              hint: callerText,
              reason: fc.oneof(fc.constantFrom(...reasons), callerText),
            },
            { requiredKeys: ["path", "message"] },
          );
          return fc.tuple(
            fc.constant(tool),
            fc.array(issue, { maxLength: 6 }),
            callerText,
          );
        }),
        async ([tool, issues, message]) => {
          const logRecords: LogRecord[] = [];
          setLogSinkForTesting((record) => {
            logRecords.push(record);
          });
          await observeMcpToolCall({
            context: customerContext(),
            mode: "default",
            toolName: tool,
            run: async () => ({
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    error: { code: "validation_error", message, issues },
                  }),
                },
              ],
              isError: true,
            }),
          });
          const line = JSON.stringify(logRecords);
          expect(line).not.toContain(marker);
          const attributes = logRecords.find(
            (record) => record.message === "mcp.tool_call.completed",
          )?.attributes;
          const pairs = attributes?.["refused_reasons"];
          const fieldTokens = new Set([
            "(root)",
            "(undeclared)",
            "eli",
            "anchor",
            ...declared[tool],
          ]);
          const reasonTokens = new Set<string>([...reasons, "unclassified"]);
          for (const pair of typeof pairs === "string"
            ? pairs.split(",")
            : []) {
            const [field = "", reason = ""] = pair.split("/");
            for (const token of field.split(".")) {
              expect(fieldTokens.has(token)).toBe(true);
            }
            expect(reasonTokens.has(reason)).toBe(true);
          }
        },
      ),
    );
  });

  test("a refusal without input issues names only its code", async () => {
    const attributes = await completedRecord(envelope("not_found"));
    expect(attributes).toMatchObject({ "error.code": "not_found" });
    expect(attributes).not.toHaveProperty("refused_fields");
  });

  test("a failure in plain text is logged as having no known code", async () => {
    const attributes = await completedRecord({
      content: [{ type: "text", text: "Forbidden" }],
      isError: true,
    });
    expect(attributes).toMatchObject({
      outcome: "tool_error",
      "error.code": "unknown",
    });
    expect(JSON.stringify(attributes)).not.toContain("Forbidden");
  });

  test("a successful call carries no refusal", async () => {
    const attributes = await completedRecord(result());
    expect(attributes).toMatchObject({ outcome: "ok" });
    expect(attributes).not.toHaveProperty(["error.code"]);
  });
});
