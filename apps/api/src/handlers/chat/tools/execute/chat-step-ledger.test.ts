import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  CHAT_STEP_LEDGER_LIMITS,
  chatStepLedgerSchema,
} from "@stll/api-contract/chat-step-ledger";
import { rejectionOf } from "@stll/property-testing/rejection";

import { READ_TOOL_REF_FIELD_MAP } from "@/api/handlers/chat/tools/registry-adapter/ref-field-map";
import type { RegistryReadAnswer } from "@/api/handlers/chat/tools/registry-adapter/run-registry-tool";
import { DECISION_READ_STATUS } from "@/api/lib/case-law/decision-read-vocabulary";
import {
  getProjectionBranchSource,
  getSelectedProjectionBranch,
} from "@/api/lib/chat/projection-fields";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import {
  PROVISION_STATUS,
  PROVISION_UNCOVERED_DATE_REASONS,
} from "@/api/lib/legal-search/legislation-provision-vocabulary";
import { isRecord } from "@/api/lib/type-guards";
import { DEFAULT_MCP_TOOL_DEFINITIONS } from "@/api/mcp/static-tool-definitions";

import {
  caseLawHit,
  caseLawSearchPage,
  DECISION_ID,
  DOCUMENT_ID,
  MATTER_ID,
  type RecordedReadName,
  runningCaseLawSearch,
  STEP_ANSWER_SHAPES,
  type StepAnswerShape,
} from "./chat-step-answers.test-helper";
import {
  type ChatStepLedgerRecorder,
  chatStepRefScope,
  createChatStepLedgerRecorder,
  runRecordedStepCall,
  STEP_RECORD_READERS,
  stepCallSink,
} from "./chat-step-ledger";

/** Whether the provision read's handler accepts `item` as an entry. */
const acceptsProvisionEntry = (item: unknown): boolean => {
  const definition = DEFAULT_MCP_TOOL_DEFINITIONS.find(
    ({ name }) => name === "read_statute_provisions",
  );
  if (definition === undefined || !("inputSchemaSource" in definition)) {
    throw new Error("read_statute_provisions has no input schema");
  }
  return v.safeParse(definition.inputSchemaSource, { items: [item] }).success;
};

const FOREIGN_MATTER_ID = "7a1f0f7e-2c3b-5d4e-8f90-112233445566";
const FOREIGN_DOCUMENT_ID = "22222222-2222-5222-8222-222222222222";

const searchArgs = {
  queries: ["dovolání podané neoprávněnou osobou", "  "],
  country: "CZE",
  courts: ["Ústavní soud"],
  date_from: "2020-01-01",
  limit: 15,
};

/** One read of a step, answering `answer`, then resolving. */
const recordAnswer = async (
  recorder: ChatStepLedgerRecorder,
  tool: string,
  answer: RegistryReadAnswer,
) =>
  await runRecordedStepCall({
    recorder,
    tool,
    callArgs: answer.args,
    run: async () => {
      stepCallSink().answered(answer);
      return await Promise.resolve(null);
    },
  });

const recordedTools = (): string[] =>
  Object.entries(STEP_RECORD_READERS)
    .filter(([, reader]) => reader !== null)
    .map(([tool]) => tool)
    .toSorted();

const shapesOf = (
  tool: RecordedReadName,
): readonly StepAnswerShape<RecordedReadName>[] => STEP_ANSWER_SHAPES[tool];

const isRecordedReadName = (tool: string): tool is RecordedReadName =>
  Object.hasOwn(STEP_ANSWER_SHAPES, tool);

describe("every answer a recorded read can give", () => {
  test("each read a step records has its answer shapes, and only those reads", () => {
    expect(Object.keys(STEP_ANSWER_SHAPES).toSorted()).toEqual(recordedTools());
  });

  test("the shapes reach every branch of each read's own output contract", () => {
    for (const tool of recordedTools()) {
      if (!isRecordedReadName(tool)) {
        throw new Error(`${tool} has no answer shapes`);
      }
      const projection: v.GenericSchema =
        READ_TOOL_REF_FIELD_MAP[tool].projection;
      const branches =
        "options" in projection && Array.isArray(projection.options)
          ? projection.options.map((option: v.GenericSchema) =>
              getProjectionBranchSource(option),
            )
          : [undefined];
      const reached = shapesOf(tool).map((shape) => {
        const output: unknown = v.parse(projection, shape.data);
        return isRecord(output)
          ? getSelectedProjectionBranch(output)
          : undefined;
      });
      expect({ tool, reached: new Set(reached) }).toEqual({
        tool,
        reached: new Set(branches),
      });
    }
  });

  test("the shapes reach every entry a batch read answers and every kind of page", () => {
    const answerOf = ({ data }: StepAnswerShape<RecordedReadName>) => {
      const answer: unknown = data;
      return isRecord(answer) ? answer : {};
    };
    const entryStatuses = (tool: RecordedReadName): Set<unknown> =>
      new Set(
        shapesOf(tool).flatMap((shape) => {
          const { items } = answerOf(shape);
          return Array.isArray(items)
            ? items.map((item: unknown) =>
                isRecord(item) ? item["status"] : undefined,
              )
            : [];
        }),
      );
    expect(entryStatuses("read_case_law_decision")).toEqual(
      new Set(Object.values(DECISION_READ_STATUS)),
    );
    expect(entryStatuses("read_statute_provisions")).toEqual(
      new Set(Object.values(PROVISION_STATUS)),
    );
    const uncoveredReasons = new Set(
      shapesOf("read_statute_provisions").flatMap((shape) => {
        const { items } = answerOf(shape);
        return Array.isArray(items)
          ? items.flatMap((item: unknown) =>
              isRecord(item) &&
              item["status"] === PROVISION_STATUS.uncoveredDate
                ? [item["reason"]]
                : [],
            )
          : [];
      }),
    );
    expect(uncoveredReasons).toEqual(new Set(PROVISION_UNCOVERED_DATE_REASONS));
    // A read with `query` answers passages, one without it the decision.
    const searchedInside = shapesOf("read_case_law_decision").map(
      ({ args }) => "query" in args,
    );
    expect(new Set(searchedInside)).toEqual(new Set([true, false]));
    // A first page read to the end, one cut short, a later page and one
    // collected by a continuation token, which may be either.
    const pageKind = (shape: StepAnswerShape<RecordedReadName>) => {
      if ("cursor" in shape.args) {
        return "later";
      }
      if ("continuation_token" in shape.args) {
        return "collected";
      }
      return answerOf(shape)["paginationOutcome"] === undefined
        ? "whole"
        : "cut";
    };
    const pages = shapesOf("search_case_law")
      .filter((shape) => !("status" in answerOf(shape)))
      .map(pageKind);
    expect(new Set(pages)).toEqual(
      new Set<(typeof pages)[number]>(["whole", "cut", "later", "collected"]),
    );
  });

  test("a batch shape answers one entry per requested item, in input order", () => {
    for (const shape of STEP_ANSWER_SHAPES.read_statute_provisions) {
      const requested = shape.args.items;
      if (!Array.isArray(requested)) {
        throw new TypeError(`${shape.shape} requests no items`);
      }
      expect({ shape: shape.shape, count: shape.data.items.length }).toEqual({
        shape: shape.shape,
        count: requested.length,
      });
      for (const [index, item] of shape.data.items.entries()) {
        const request: unknown = requested[index];
        // The handler answers an entry its parser refuses with `invalid`,
        // at that entry's position, and looks up every entry it accepts.
        expect({
          shape: shape.shape,
          index,
          refused: item.status === PROVISION_STATUS.invalid,
        }).toEqual({
          shape: shape.shape,
          index,
          refused: !acceptsProvisionEntry(request),
        });
        if (item.status === PROVISION_STATUS.invalid) {
          expect(item.index).toBe(index);
          continue;
        }
        expect(request).toMatchObject({ eli: item.eli, anchor: item.anchor });
      }
    }
    for (const shape of STEP_ANSWER_SHAPES.read_case_law_decision) {
      expect({
        shape: shape.shape,
        ids: shape.data.items.map(({ decisionId }) => decisionId),
      }).toEqual({ shape: shape.shape, ids: shape.args.decision_ids });
    }
  });

  test("a step names everything each answer names, and says nothing matched only where the answer says so", async () => {
    // Every shape's record, then one comparison, so a fault shows each
    // shape it reaches rather than the first.
    const recorded: unknown[] = [];
    const expected: unknown[] = [];
    for (const tool of recordedTools()) {
      if (!isRecordedReadName(tool)) {
        throw new Error(`${tool} has no answer shapes`);
      }
      for (const shape of shapesOf(tool)) {
        const recorder = createChatStepLedgerRecorder(
          chatStepRefScope({
            refRegistry: createChatRefRegistry(),
            workspaceIds: [MATTER_ID],
          }),
        );
        // db-await-in-loop: no I/O, each shape settles on its own ledger
        await recordAnswer(recorder, tool, shape);
        const ledger = recorder.ledger();
        const [call] = ledger.calls;
        recorded.push({
          tool,
          shape: shape.shape,
          named: (call?.found.length ?? 0) + (call?.foundOmitted ?? 0),
          outcome: call?.outcome,
          valid: v.safeParse(chatStepLedgerSchema, ledger).success,
        });
        expected.push({
          tool,
          shape: shape.shape,
          named: shape.names,
          outcome: shape.outcome,
          valid: true,
        });
      }
    }
    expect(recorded).toEqual(expected);
  });
});

describe("the step ledger", () => {
  test("names each found decision the way a citation does, with what was searched", async () => {
    const recorder = createChatStepLedgerRecorder();
    const hit = caseLawHit(DECISION_ID, "III.ÚS 2429/24");
    await recordAnswer(recorder, "search_case_law", {
      args: searchArgs,
      // The same decision twice on one page is one row.
      data: caseLawSearchPage([hit, hit]),
      inputMatterIds: {},
    });

    expect(recorder.ledger()).toEqual({
      calls: [
        {
          tool: "search_case_law",
          queries: ["dovolání podané neoprávněnou osobou"],
          filters: [
            { kind: "country", value: "CZE" },
            { kind: "court", value: "Ústavní soud" },
            { kind: "dateFrom", value: "2020-01-01" },
          ],
          outcome: "ok",
          found: [
            {
              type: "decision",
              decisionId: DECISION_ID,
              caseNumber: "III.ÚS 2429/24",
              court: "Ústavní soud",
              courtAbbreviation: "ÚS",
              country: "CZE",
              decisionDate: "2024-11-12",
              ecli: "ECLI:CZ:US:2024:3.US.2429.24.1",
              summary:
                "O dovolání proti rozhodnutí odvolacího soudu rozhoduje senát.",
              url: hit.url,
              sourceUrl: hit.source_url,
            },
          ],
          foundOmitted: 0,
        },
      ],
      callsOmitted: 0,
    });
  });

  test("a decision read without its details is the decision it read, by what the answer names", async () => {
    const recorder = createChatStepLedgerRecorder();
    const shape = STEP_ANSWER_SHAPES.read_case_law_decision.find(
      ({ shape: name }) => name === "a read without the decision's details",
    );
    if (shape === undefined) {
      throw new Error("The read without details has no shape");
    }
    // The answer names neither court nor country.
    expect(JSON.stringify(shape.data)).not.toContain("court");
    await recordAnswer(recorder, "read_case_law_decision", shape);

    expect(recorder.ledger().calls[0]).toMatchObject({
      outcome: "ok",
      found: [
        {
          type: "decision",
          decisionId: DECISION_ID,
          caseNumber: "III.ÚS 2429/24",
          court: null,
          country: null,
          url: null,
        },
      ],
    });
  });

  test("a search inside a decision names the decision with how many passages matched", async () => {
    const recorder = createChatStepLedgerRecorder();
    const shape = STEP_ANSWER_SHAPES.read_case_law_decision.find(
      ({ shape: name }) =>
        name === "a search inside a decision that matched passages",
    );
    if (shape === undefined) {
      throw new Error("The search inside a decision has no shape");
    }
    await recordAnswer(recorder, "read_case_law_decision", shape);

    expect(recorder.ledger().calls[0]).toMatchObject({
      queries: ["zákonný soudce"],
      outcome: "ok",
      found: [
        {
          type: "decisionPassages",
          decisionId: DECISION_ID,
          caseNumber: "III.ÚS 2429/24",
          hitCount: 3,
        },
      ],
    });
  });

  test("a search still running says so, with what had finished, never that nothing matched", async () => {
    const recorder = createChatStepLedgerRecorder();
    await recordAnswer(recorder, "search_case_law", {
      args: { queries: ["dovolání podané neoprávněnou osobou"] },
      data: runningCaseLawSearch,
      inputMatterIds: {},
    });

    expect(recorder.ledger().calls[0]).toMatchObject({
      outcome: "running",
      found: [
        {
          type: "decision",
          decisionId: DECISION_ID,
          caseNumber: "III.ÚS 2429/24",
          decisionDate: "2024-11-12",
          court: null,
        },
      ],
    });
  });

  test("records a failed read with what it asked and nothing found, and lets the failure through", async () => {
    const recorder = createChatStepLedgerRecorder();
    const failure = new Error("The court filter matched no court.");
    const run = runRecordedStepCall({
      recorder,
      tool: "search_case_law",
      callArgs: searchArgs,
      run: async () => {
        // An answer left before the read failed is not what it found.
        stepCallSink().answered({
          args: searchArgs,
          data: caseLawSearchPage([caseLawHit(DECISION_ID, "I.ÚS 1/26")]),
          inputMatterIds: {},
        });
        return await Promise.reject(failure);
      },
    });

    expect(await rejectionOf(run)).toBe(failure);
    expect(recorder.ledger().calls).toMatchObject([
      {
        tool: "search_case_law",
        queries: ["dovolání podané neoprávněnou osobou"],
        outcome: "error",
        found: [],
      },
    ]);
  });

  test("reads a provision with its printed citation and the version it was read in", async () => {
    const recorder = createChatStepLedgerRecorder();
    const [shape] = STEP_ANSWER_SHAPES.read_statute_provisions;
    if (shape === undefined) {
      throw new Error("The provisions read has no shape");
    }
    await recordAnswer(recorder, "read_statute_provisions", shape);

    expect(recorder.ledger().calls[0]?.found).toEqual([
      {
        type: "statute",
        eli: "https://www.e-sbirka.cz/eli/cz/sb/1963/99",
        anchor: "par_243f",
        label: "§ 243f o. s. ř.",
        validFrom: "2026-01-01",
        validTo: null,
        url: "https://app.example.test/law/cze/statutes/99-1963#par_243f",
        sourceUrl: null,
      },
    ]);
  });

  test("names a matter document and a matter by the turn's chat refs, and only from the turn's own matters", async () => {
    const refRegistry = createChatRefRegistry();
    const recorder = createChatStepLedgerRecorder(
      chatStepRefScope({ refRegistry, workspaceIds: [MATTER_ID] }),
    );
    const hit = (documentId: string, matterId: string, name: string) => ({
      documentId,
      matterId,
      workspaceName: "Harbrook acquisition",
      name,
      kind: "document" as const,
      headline: null,
    });
    await recordAnswer(recorder, "search_across_matters", {
      args: { query: "indemnity cap" },
      data: {
        totalCount: 2,
        nextCursor: null,
        hits: [
          hit(DOCUMENT_ID, MATTER_ID, "Share purchase agreement.docx"),
          hit(FOREIGN_DOCUMENT_ID, FOREIGN_MATTER_ID, "Board minutes.docx"),
        ],
      },
      inputMatterIds: {},
    });
    const matter = (id: string, name: string) => ({
      id,
      name,
      reference: "2026/114",
      status: "open",
      lastActivityAt: "2026-12-01T08:00:00.000Z",
      createdAt: "2026-09-14T10:30:00.000Z",
    });
    await recordAnswer(recorder, "list_matters", {
      args: {},
      data: {
        matters: [
          matter(MATTER_ID, "Harbrook acquisition"),
          matter(FOREIGN_MATTER_ID, "Another client"),
        ],
        nextCursor: null,
      },
      inputMatterIds: {},
    });

    const ledger = recorder.ledger();
    expect(ledger.calls.map((call) => call.found)).toEqual([
      [
        {
          type: "document",
          ref: "ent_1",
          title: "Share purchase agreement.docx",
          kind: "document",
        },
      ],
      [{ type: "matter", ref: "mat_1", title: "Harbrook acquisition" }],
    ]);
    // Each ref is the turn's own spelling of what the read found.
    expect(refRegistry.resolveEntityRefTargets(["ent_1"])).toEqual(
      Result.ok([{ entityId: DOCUMENT_ID, workspaceId: MATTER_ID }]),
    );
    expect(refRegistry.resolveMatterRefs(["mat_1"])).toEqual(
      Result.ok([MATTER_ID]),
    );
    // An item from outside the turn's matters is never named, nor minted a
    // ref the stored message could bind.
    expect(refRegistry.getRegisteredWorkspaceIds()).toEqual([MATTER_ID]);
    // No tenant id rides on the step's result.
    const serialized = JSON.stringify(ledger);
    for (const id of [
      MATTER_ID,
      DOCUMENT_ID,
      FOREIGN_MATTER_ID,
      FOREIGN_DOCUMENT_ID,
    ]) {
      expect(serialized).not.toContain(id);
    }
    expect(v.safeParse(chatStepLedgerSchema, ledger).success).toBe(true);
  });

  test("a document read by its ref is named in the matter that ref resolved to", async () => {
    const refRegistry = createChatRefRegistry();
    const recorder = createChatStepLedgerRecorder(
      chatStepRefScope({ refRegistry, workspaceIds: [MATTER_ID] }),
    );
    const [shape] = STEP_ANSWER_SHAPES.read_document;
    if (shape === undefined) {
      throw new Error("The document read has no shape");
    }
    await recordAnswer(recorder, "read_document", shape);

    expect(recorder.ledger().calls[0]?.found).toEqual([
      {
        type: "document",
        ref: "ent_1",
        title: "Share purchase agreement.docx",
        kind: "document",
      },
    ]);
    expect(refRegistry.resolveEntityRefTargets(["ent_1"])).toEqual(
      Result.ok([{ entityId: DOCUMENT_ID, workspaceId: MATTER_ID }]),
    );
  });

  test("names no matter item at all without the turn's matters", async () => {
    const recorder = createChatStepLedgerRecorder();
    const [shape] = STEP_ANSWER_SHAPES.list_documents;
    if (shape === undefined) {
      throw new Error("The document list has no shape");
    }
    await recordAnswer(recorder, "list_documents", shape);
    // The answer named a document; this turn may name none of it.
    expect(recorder.ledger().calls[0]).toMatchObject({
      outcome: "ok",
      found: [],
    });
  });

  test("keeps at most its limits and counts the rest", async () => {
    const recorder = createChatStepLedgerRecorder();
    const hits = Array.from(
      { length: CHAT_STEP_LEDGER_LIMITS.refsPerCall + 7 },
      (_, index) =>
        caseLawHit(
          `${String(index).padStart(8, "0")}-ab9f-5a53-8172-80d000959426`,
          `I.ÚS ${String(index)}/26`,
        ),
    );
    const totalCalls = CHAT_STEP_LEDGER_LIMITS.calls + 3;
    for (let call = 0; call < totalCalls; call += 1) {
      // db-await-in-loop: no I/O, the reads settle in order as a script's would
      await recordAnswer(recorder, "search_case_law", {
        args: {
          queries: Array.from({ length: 9 }, (_, i) => `q${String(i)}`),
        },
        data: caseLawSearchPage(hits),
        inputMatterIds: {},
      });
    }

    const ledger = recorder.ledger();
    expect(ledger.calls).toHaveLength(CHAT_STEP_LEDGER_LIMITS.calls);
    expect(ledger.callsOmitted).toBe(3);
    expect(ledger.calls[0]?.found).toHaveLength(
      CHAT_STEP_LEDGER_LIMITS.refsPerCall,
    );
    expect(ledger.calls[0]?.foundOmitted).toBe(7);
    // Whatever was recorded is a ledger the page can read.
    expect(v.safeParse(chatStepLedgerSchema, ledger).success).toBe(true);
  });
});
