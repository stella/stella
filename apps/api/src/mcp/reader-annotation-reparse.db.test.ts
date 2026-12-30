import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import {
  buildFulltextParagraphBlocks,
  readerAnchorPiecesOf,
} from "@stll/legal-ast/case-law-reader";
import type { Block } from "@stll/legal-ast/document-ast";
import { OBJECT_SIGN } from "@stll/legal-ast/inline";
import {
  placeReaderMarks,
  type ReaderTextPiece,
  readerTextQuoteContext,
} from "@stll/legal-ast/reader-text-quote";
import { textGapInline } from "@stll/legal-ast/text-gap";

import { member, organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import { legalReaderAnnotations } from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
} from "@/api/db/scoped";
import { formatAnnotationsForPrompt } from "@/api/handlers/chat/chat-prompt";
import type { SafeId } from "@/api/lib/branded-types";
import { WithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-projection";
import { createReaderAnnotationHandler } from "@/api/lib/legal-search/reader-annotations/create";
import { listReaderAnnotationsHandler } from "@/api/lib/legal-search/reader-annotations/list";
import { createAnnotationBodySchema } from "@/api/lib/legal-search/reader-annotations/schema";
import { PUBLIC_LAW_ANNOTATION_PLACEMENT } from "@/api/lib/legal-search/reader-annotations/target";
import { MCP_ALL_RESOURCE_SCOPES } from "@/api/mcp/constants";
import { TOOL_CONFIRMATION } from "@/api/mcp/tool-confirmation";
import { handleMcpToolCall } from "@/api/mcp/tools";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { ecfrAuthority } from "@/api/tests/helpers/ecfr-authority";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { uohsCaption } from "@/api/tests/helpers/uohs-caption";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/**
 * A mark is stored against a block anchor and offsets, and a parser change
 * that re-parses the corpus renumbers both. These calls run the real tools
 * against a real database: a mark is placed on one parse of a decision, the
 * decision is re-parsed, and the listing must name where the marked words are
 * now, or report the mark orphaned, and never hand back an anchor that names
 * other words.
 */

const paragraph = (anchorId: string, text: string): Block => ({
  anchorId,
  id: `id-${anchorId}`,
  inlines: [{ text, type: "text" }],
  plainText: text,
  type: "paragraph",
});

// The publisher's hard-wrapped reasons, read as separate paragraphs.
const FIRST_PARSE = [
  paragraph("p-reasons-1", "Sąd rozważył"),
  paragraph("p-reasons-2", "przepisy ustawy."),
  paragraph("p-reasons-3", "Skarga została oddalona."),
  paragraph(
    "p-reasons-4",
    "Na podstawie art. 5 ustawy sąd oddalił skargę w całości.",
  ),
  paragraph(
    "p-reasons-5",
    "Na podstawie art. 5 ustawy organ umorzył postępowanie.",
  ),
  paragraph("p-reasons-6", "Wyrok jest prawomocny."),
];

// Re-parsed: the wrapped first two lines join into one paragraph, which
// renumbers every anchor after it, and a closing sentence is no longer
// part of the decision's text.
const SECOND_PARSE = [
  paragraph("p-reasons-1", "Sąd rozważył przepisy ustawy."),
  paragraph("p-reasons-2", "Skarga została oddalona."),
  paragraph(
    "p-reasons-3",
    "Na podstawie art. 5 ustawy sąd oddalił skargę w całości.",
  ),
  paragraph(
    "p-reasons-4",
    "Na podstawie art. 5 ustawy organ umorzył postępowanie.",
  ),
];

let testDb: TestDatabase;

beforeAll(async () => {
  testDb = await getTestDb();
});

afterAll(async () => {
  await releaseTestDb();
});

type Caller = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

const createCaller = async (): Promise<Caller> => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  await testDb
    .insert(user)
    .values({ id: userId, name: "Reader", email: `${userId}@example.test` });
  await testDb.insert(organization).values({
    id: organizationId,
    name: "Firm",
    slug: `firm-${organizationId}`,
    createdAt: new Date(),
  });
  await testDb.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId,
    role: "owner",
    createdAt: new Date(),
  });
  return { organizationId, userId };
};

/** One MCP request against the given parse of the decision. */
const requestContext = (
  { organizationId, userId }: Caller,
  blocks: readonly Block[],
  /** Anchors of an earlier parse the decision's redirects move. */
  moved: ReadonlyMap<string, string> = new Map(),
): AuthorizedMcpRequestContext => {
  const identity = { organizationId, serverValidatedWorkspaceIds: [], userId };
  return asTestRaw<AuthorizedMcpRequestContext>({
    accessibleWorkspaceIds: [],
    accessibleWorkspaceIdSet: new Set(),
    accessibleWorkspaceStatusById: new Map(),
    accessibleWorkspaces: [],
    grantedScopes: MCP_ALL_RESOURCE_SCOPES,
    memberRole: "owner",
    organizationId,
    recordAuditEvent: async () => undefined,
    safeDb: asTestRaw<SafeDb>(createMembershipSafeDb(testDb, identity)),
    scopedDb: driverScopedDb(createMembershipScopedDb(testDb, identity)),
    toolConfirmation: TOOL_CONFIRMATION.caller,
    userId,
    userEmail: "reader@example.test",
    testDependencies: {
      readWithdrawnCopies: async () =>
        new WithdrawnCopyProjection([], "Withdrawn by publisher"),
      // The corpus gate has its own tests; here the decision is open to the
      // agent, in whichever parse the step reads.
      resolveAnnotationTarget: async () =>
        await Promise.resolve({
          status: "available" as const,
          readBlocks: async () =>
            await Promise.resolve(
              blocks.length === 0
                ? { type: "no-blocks" as const }
                : { type: "blocks" as const, blocks },
            ),
          readTextPieces: async () =>
            await Promise.resolve({
              type: "pieces" as const,
              pieces: blocks.flatMap(readerAnchorPiecesOf),
            }),
          resolveHeldAnchors: async () => await Promise.resolve(moved),
        }),
    },
  });
};

type ListedPayload = {
  annotations: { passages: Record<string, unknown>[] }[];
};

const payloadOf = (
  result: Awaited<ReturnType<typeof handleMcpToolCall>>,
): ListedPayload => {
  const item = result.content.at(0);
  // The response text names a failing call.
  expect({
    isError: result.isError === true,
    response: item?.type === "text" ? item.text : null,
  }).toMatchObject({ isError: false });
  return asTestRaw<ListedPayload>(result.structuredContent);
};

const DECISION_ID = "00000000-0000-4000-8000-0000000d0001";
const STATUTE_ID = "00000000-0000-4000-8000-0000000e0001";

const mark = async (
  caller: Caller,
  passage: { anchor: string; quote: string },
) =>
  payloadOf(
    await handleMcpToolCall({
      mode: "advanced",
      toolName: "create_reader_annotation",
      context: requestContext(caller, FIRST_PARSE),
      args: {
        target_type: "decision",
        target_id: DECISION_ID,
        mark: { kind: "highlight" },
        passages: [passage],
      },
    }),
  );

const listAfterReparse = async (caller: Caller, blocks: readonly Block[]) =>
  payloadOf(
    await handleMcpToolCall({
      mode: "advanced",
      toolName: "list_reader_annotations",
      context: requestContext(caller, blocks),
      args: { target_type: "decision", target_id: DECISION_ID },
    }),
  );

/**
 * A highlight saved through the reader route's own body schema with spans
 * that carry no context: what a reader page loaded before the context was
 * kept sends.
 */
const createWithoutContext = async (
  { organizationId, userId }: Caller,
  span: {
    blockAnchorId: string;
    startOffset: number;
    endOffset: number;
    quote: string;
  },
) => {
  const body = v.parse(createAnnotationBodySchema, {
    targetType: "decision",
    targetId: DECISION_ID,
    kind: "highlight",
    color: "yellow",
    style: "highlight",
    spans: [span],
  });
  const created = await Result.gen(() =>
    createReaderAnnotationHandler({
      body,
      organizationId,
      recordAuditEvent: async () => await Promise.resolve(),
      replayIdentity: "spans",
      placement: PUBLIC_LAW_ANNOTATION_PLACEMENT,
      safeDb: asTestRaw<SafeDb>(
        createMembershipSafeDb(testDb, {
          organizationId,
          serverValidatedWorkspaceIds: [],
          userId,
        }),
      ),
      userId,
    }),
  );
  if (Result.isError(created)) {
    throw created.error;
  }
  return created.value;
};

describe("reader marks across a re-parse of their decision", () => {
  test("each mark names where its words are now, or is orphaned", async () => {
    const caller = await createCaller();
    await mark(caller, { anchor: "p-reasons-2", quote: "przepisy ustawy." });
    await mark(caller, { anchor: "p-reasons-3", quote: "oddalona" });
    // The same words in two paragraphs: the text around them decides.
    await mark(caller, { anchor: "p-reasons-5", quote: "art. 5 ustawy" });
    await mark(caller, { anchor: "p-reasons-6", quote: "prawomocny" });

    // Unchanged text: every mark is where it was made.
    expect(
      (await listAfterReparse(caller, FIRST_PARSE)).annotations.map(
        (listed) => listed.passages,
      ),
    ).toEqual([
      [
        {
          placement: "placed",
          anchor: "p-reasons-2",
          quote: "przepisy ustawy.",
        },
      ],
      [{ placement: "placed", anchor: "p-reasons-3", quote: "oddalona" }],
      [{ placement: "placed", anchor: "p-reasons-5", quote: "art. 5 ustawy" }],
      [{ placement: "placed", anchor: "p-reasons-6", quote: "prawomocny" }],
    ]);

    const listed = await listAfterReparse(caller, SECOND_PARSE);
    expect(listed.annotations.map((entry) => entry.passages)).toEqual([
      // The stored `p-reasons-2` now names "Skarga została oddalona.".
      [
        {
          placement: "orphaned",
          reason: "quote_not_found",
          quote: "przepisy ustawy.",
        },
      ],
      [{ placement: "placed", anchor: "p-reasons-2", quote: "oddalona" }],
      // The stored `p-reasons-5` is gone; the twin in `p-reasons-3` is
      // followed by other words, so the mark goes to `p-reasons-4`.
      [{ placement: "placed", anchor: "p-reasons-4", quote: "art. 5 ustawy" }],
      [
        {
          placement: "orphaned",
          reason: "quote_not_found",
          quote: "prawomocny",
        },
      ],
    ]);
  });

  test("a mark on text that could not be read is refused, not orphaned", async () => {
    const caller = await createCaller();
    await mark(caller, { anchor: "p-reasons-2", quote: "przepisy ustawy." });
    const context = requestContext(caller, FIRST_PARSE);
    const unreadable = {
      ...context,
      testDependencies: {
        ...context.testDependencies,
        resolveAnnotationTarget: async () =>
          await Promise.resolve({
            status: "available" as const,
            readBlocks: async () =>
              await Promise.resolve({ type: "unreadable" as const }),
            readTextPieces: async () =>
              await Promise.resolve({ type: "unreadable" as const }),
            resolveHeldAnchors: async () => await Promise.resolve(new Map()),
          }),
      },
    };
    const results = [
      await handleMcpToolCall({
        mode: "advanced",
        context: unreadable,
        toolName: "list_reader_annotations",
        args: { target_type: "decision", target_id: DECISION_ID },
      }),
      await handleMcpToolCall({
        mode: "advanced",
        context: unreadable,
        toolName: "create_reader_annotation",
        args: {
          target_type: "decision",
          target_id: DECISION_ID,
          mark: { kind: "highlight" },
          passages: [{ anchor: "p-reasons-2", quote: "przepisy ustawy." }],
        },
      }),
    ];
    for (const result of results) {
      const item = result.content.at(0);
      expect(result.isError).toBe(true);
      expect(item?.type === "text" ? item.text : null).toContain(
        "The stored text could not be read",
      );
    }
  });

  test("a quote the new text repeats with nothing to tell it apart is orphaned", async () => {
    const caller = await createCaller();
    await mark(caller, { anchor: "p-reasons-2", quote: "przepisy ustawy." });

    const listed = await listAfterReparse(caller, [
      paragraph("p-1", "przepisy ustawy."),
      paragraph("p-2", "Wstęp"),
      paragraph("p-3", "przepisy ustawy."),
    ]);

    expect(listed.annotations.at(0)?.passages).toEqual([
      {
        placement: "orphaned",
        reason: "quote_ambiguous",
        quote: "przepisy ustawy.",
      },
    ]);
  });

  test("an anchor read before a re-parse places the mark on the block its redirect names", async () => {
    const caller = await createCaller();
    // Re-parsed onto stable anchors: the agent still holds the old one.
    const stableParse = [
      paragraph("x0a1b2c3d4e", "Sąd rozważył przepisy ustawy."),
      paragraph(
        "x5f6a7b8c9d",
        "Na podstawie art. 5 ustawy sąd oddalił skargę w całości.",
      ),
    ];
    const call = async (moved: ReadonlyMap<string, string>) =>
      await handleMcpToolCall({
        mode: "advanced",
        toolName: "create_reader_annotation",
        context: requestContext(caller, stableParse, moved),
        args: {
          target_type: "decision",
          target_id: DECISION_ID,
          mark: { kind: "highlight" },
          passages: [{ anchor: "p-reasons-4", quote: "sąd oddalił skargę" }],
        },
      });

    // Without a redirect the old anchor names no block, and the call says so.
    expect((await call(new Map())).isError).toBe(true);

    const placed = payloadOf(
      await call(new Map([["p-reasons-4", "x5f6a7b8c9d"]])),
    );
    expect(placed).toMatchObject({
      passages: [{ anchor: "x5f6a7b8c9d", quote: "sąd oddalił skargę" }],
    });
  });

  test("an agent quotes across words a statute lacks as it read them", async () => {
    const caller = await createCaller();
    const text = `The rate is ${OBJECT_SIGN} of the fee.`;
    const blocks: Block[] = [
      {
        anchorId: "par_1",
        id: "id-par_1",
        plainText: text,
        type: "paragraph",
        inlines: [
          { type: "text", text: "The rate is " },
          textGapInline({ kind: "formula" }),
          { type: "text", text: " of the fee." },
        ],
      },
    ];
    const target = { target_type: "statute", target_id: STATUTE_ID } as const;
    const created = payloadOf(
      await handleMcpToolCall({
        mode: "advanced",
        toolName: "create_reader_annotation",
        context: requestContext(caller, blocks),
        args: {
          ...target,
          mark: { kind: "highlight" },
          passages: [
            {
              anchor: "par_1",
              quote:
                "rate is [stella: text missing here (formula), see source_url] of the fee",
            },
          ],
        },
      }),
    );
    const listed = payloadOf(
      await handleMcpToolCall({
        mode: "advanced",
        toolName: "list_reader_annotations",
        context: requestContext(caller, blocks),
        args: target,
      }),
    );

    const quote = `rate is ${OBJECT_SIGN} of the fee`;
    expect(created).toMatchObject({ passages: [{ anchor: "par_1", quote }] });
    expect(listed.annotations.map(({ passages }) => passages)).toEqual([
      [{ placement: "placed", anchor: "par_1", quote }],
    ]);
  });

  test("does not rewrite a marker quote on a decision or gapless block, and returns stored signs verbatim", async () => {
    const caller = await createCaller();
    const text = `The court noted ${OBJECT_SIGN} below.`;
    const blocks: readonly Block[] = [
      {
        anchorId: "p-1",
        id: "p-1",
        plainText: text,
        type: "paragraph",
        inlines: [{ type: "text", text }],
      },
    ];
    const target = {
      target_type: "decision",
      target_id: DECISION_ID,
    } as const;

    const rejected = await handleMcpToolCall({
      mode: "advanced",
      toolName: "create_reader_annotation",
      context: requestContext(caller, blocks),
      args: {
        ...target,
        mark: { kind: "highlight" },
        passages: [
          {
            anchor: "p-1",
            quote: "noted [stella: text missing here, see source_url] below",
          },
        ],
      },
    });
    expect(rejected.isError).toBe(true);

    const verbatim = `noted ${OBJECT_SIGN} below`;
    const created = payloadOf(
      await handleMcpToolCall({
        mode: "advanced",
        toolName: "create_reader_annotation",
        context: requestContext(caller, blocks),
        args: {
          ...target,
          mark: { kind: "highlight" },
          passages: [{ anchor: "p-1", quote: verbatim }],
        },
      }),
    );
    const listed = payloadOf(
      await handleMcpToolCall({
        mode: "advanced",
        toolName: "list_reader_annotations",
        context: requestContext(caller, blocks),
        args: target,
      }),
    );

    expect(created).toMatchObject({
      passages: [{ anchor: "p-1", quote: verbatim }],
    });
    expect(listed.annotations.map(({ passages }) => passages)).toEqual([
      [{ placement: "placed", anchor: "p-1", quote: verbatim }],
    ]);
  });

  test("an agent's retry after a whitespace-only re-parse replays its mark", async () => {
    const caller = await createCaller();
    const call = async (blocks: readonly Block[]) =>
      handleMcpToolCall({
        mode: "advanced",
        toolName: "create_reader_annotation",
        context: requestContext(caller, blocks),
        args: {
          target_type: "decision",
          target_id: DECISION_ID,
          mark: { kind: "highlight" },
          passages: [{ anchor: "p-reasons-3", quote: "oddalona" }],
        },
      });
    const first = asTestRaw<{ annotationId: string }>(
      (await call(FIRST_PARSE)).structuredContent,
    );
    // The response was lost; meanwhile the text was re-parsed with other
    // spacing, which moves the passage's offsets and its stored context.
    const respaced = FIRST_PARSE.map((block) =>
      block.anchorId === "p-reasons-3"
        ? paragraph("p-reasons-3", "Skarga  została\noddalona.")
        : block,
    );
    const retried = await call(respaced);

    expect(retried.isError === true).toBe(false);
    expect(
      asTestRaw<{ annotationId: string }>(retried.structuredContent)
        .annotationId,
    ).toBe(first.annotationId);
    expect((await listAfterReparse(caller, respaced)).annotations).toHaveLength(
      1,
    );
  });

  test("a mark saved without context is stored with none and placed like an older mark", async () => {
    const caller = await createCaller();
    const created = await createWithoutContext(caller, {
      blockAnchorId: "p-reasons-3",
      startOffset: 15,
      endOffset: 23,
      quote: "oddalona",
    });
    // A repeated quote, sent without context too: only its stored position
    // tells its occurrences apart.
    await createWithoutContext(caller, {
      blockAnchorId: "p-reasons-5",
      startOffset: 13,
      endOffset: 26,
      quote: "art. 5 ustawy",
    });

    const [stored] = await testDb
      .select({
        quotePrefix: legalReaderAnnotations.quotePrefix,
        quoteSuffix: legalReaderAnnotations.quoteSuffix,
      })
      .from(legalReaderAnnotations)
      .where(eq(legalReaderAnnotations.id, created.id));
    expect(stored).toEqual({ quotePrefix: "", quoteSuffix: "" });

    // In the text it was made on, each stays where it was put, the repeated
    // quote included.
    expect(
      (await listAfterReparse(caller, FIRST_PARSE)).annotations.map(
        (listed) => listed.passages,
      ),
    ).toEqual([
      [{ placement: "placed", anchor: "p-reasons-3", quote: "oddalona" }],
      [{ placement: "placed", anchor: "p-reasons-5", quote: "art. 5 ustawy" }],
    ]);
    // The short mark now lacks evidence for its edges. A repeat whose stored
    // position is gone has nothing to tell its occurrences apart.
    expect(
      (await listAfterReparse(caller, SECOND_PARSE)).annotations.map(
        (listed) => listed.passages,
      ),
    ).toEqual([
      [{ placement: "orphaned", reason: "quote_not_found", quote: "oddalona" }],
      [
        {
          placement: "orphaned",
          reason: "quote_ambiguous",
          quote: "art. 5 ustawy",
        },
      ],
    ]);
  });
});

const selected = ({ anchorId, text }: ReaderTextPiece, quote: string) => {
  const startOffset = text.indexOf(quote);
  expect(startOffset).toBeGreaterThanOrEqual(0);
  const endOffset = startOffset + quote.length;
  return {
    blockAnchorId: anchorId,
    quote,
    startOffset,
    endOffset,
    ...readerTextQuoteContext(text, { startOffset, endOffset }),
  };
};

test.each(["decision", "statute"] as const)(
  "a %s comment follows the printed passage through listing and chat",
  async (targetType) => {
    const caller = await createCaller();
    const decision = targetType === "decision";
    const targetId = decision ? DECISION_ID : STATUTE_ID;
    const { blocks } = decision ? uohsCaption() : ecfrAuthority;
    const pieces = blocks.flatMap(readerAnchorPiecesOf);
    const context = requestContext(caller, blocks);
    const args = { target_type: targetType, target_id: targetId };
    const list = async (current: readonly Block[]) =>
      payloadOf(
        await handleMcpToolCall({
          mode: "advanced",
          toolName: "list_reader_annotations",
          context: requestContext(caller, current),
          args,
        }),
      ).annotations;
    const note = "Check the citation against the printed wording.";
    const comment = { kind: "comment", body: note, targetId, targetType };
    for (const spans of [
      [],
      [
        {
          blockAnchorId: "fulltext:0",
          startOffset: 0,
          endOffset: 1,
          quote: "",
        },
      ],
    ]) {
      expect(v.is(createAnnotationBodySchema, { ...comment, spans })).toBe(
        false,
      );
    }
    const flat = buildFulltextParagraphBlocks(
      pieces.map((piece) => piece.text).join("\n\n"),
    ).flatMap(readerAnchorPiecesOf);
    const unique = decision ? "UOHSX001MSSZ" : "48 Stat. 891";
    const at = pieces.findIndex((piece) => piece.text.includes(unique));
    expect(at).toBeGreaterThan(0);
    const before = flat.at(at - 1) ?? panic("Missing preceding line");
    const printed = pieces.at(at) ?? panic("Missing printed paragraph");
    const passage = [
      selected(before, before.text.slice(-8)),
      selected(flat.at(at) ?? panic("Missing flat line"), unique),
    ];
    const repeated = decision
      ? flat.filter((piece) => piece.text.includes("hospodářské soutěže"))
      : [];
    expect(repeated).toHaveLength(decision ? 2 : 0);
    const split = `${before.text.slice(-8)} ${printed.text}`;
    const cases = [
      passage,
      [selected(printed, unique)],
      [selected({ anchorId: "fulltext:0", text: split }, split)],
      ...repeated.map((piece) => [selected(piece, "hospodářské soutěže")]),
      ...(decision
        ? [
            [
              selected(
                { anchorId: "supplement-summary:0", text: printed.text },
                unique,
              ),
            ],
          ]
        : []),
    ];
    if (!decision) {
      const refused = await handleMcpToolCall({
        mode: "advanced",
        toolName: "create_reader_annotation",
        context: requestContext(caller, []),
        args: {
          ...args,
          mark: { kind: "comment", body: note },
          passages: [{ quote: unique }],
        },
      });
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toContain(
        "flat text without anchored blocks",
      );
      expect(await list([])).toEqual([]);
    }
    for (const spans of cases) {
      const body = v.parse(createAnnotationBodySchema, { ...comment, spans });
      // db-await-in-loop: preserve the creation order across independently saved selections.
      const saved = await Result.gen(() =>
        createReaderAnnotationHandler({
          ...caller,
          body,
          safeDb: context.safeDb,
          recordAuditEvent: async () => await Promise.resolve(),
          replayIdentity: "spans",
          placement: PUBLIC_LAW_ANNOTATION_PLACEMENT,
        }),
      );
      if (Result.isError(saved)) {
        throw saved.error;
      }
    }
    const page = await Result.gen(() =>
      listReaderAnnotationsHandler({
        ...caller,
        query: { targetType, targetId },
        safeDb: context.safeDb,
        readCopies: context.testDependencies?.readWithdrawnCopies,
      }),
    );
    if (Result.isError(page)) {
      throw page.error;
    }
    const rows = page.value.items;
    expect(rows).toMatchObject(cases.flat());
    const { placed, orphaned } = placeReaderMarks(rows, pieces);
    expect(
      orphaned.map(({ mark: item, reason }) => [item.quote, reason]),
    ).toEqual([[split, "quote_not_found"]]);
    const expected = [
      pieces.at(at - 1) ?? panic("Missing preceding paragraph"),
      printed,
      printed,
      ...pieces.filter((piece) => piece.text.includes("hospodářské soutěže")),
      ...(decision ? [printed] : []),
    ];
    expect(placed.map((row) => row.blockAnchorId)).toEqual(
      expected.map((piece) => piece.anchorId),
    );
    for (const [index, row] of placed.entries()) {
      expect(
        expected.at(index)?.text.slice(row.startOffset, row.endOffset),
      ).toBe(row.quote.trim());
    }
    const listed = await list(blocks);
    expect(listed).toHaveLength(cases.length);
    expect(
      listed.every((entry) => "body" in entry && entry.body === note),
    ).toBe(true);
    expect(listed.flatMap((entry) => entry.passages)).toEqual(
      rows.map((row) => {
        const location = placed.find((item) => item.id === row.id);
        return location === undefined
          ? {
              placement: "orphaned",
              quote: row.quote,
              reason: "quote_not_found",
            }
          : {
              placement: "placed",
              quote: row.quote,
              anchor: location.blockAnchorId,
            };
      }),
    );
    const prompt = formatAnnotationsForPrompt(
      { rows: rows.map((row) => ({ ...row, mine: true })), total: rows.length },
      blocks,
    );
    expect(prompt).toContain(note);
    expect(prompt).toContain("with no place");
    for (const piece of expected) {
      expect(prompt).toContain(`[${piece.anchorId}]`);
    }
    if (!decision) {
      const flatListing = await list([]);
      expect(flatListing).toHaveLength(cases.length);
      expect(
        flatListing
          .flatMap((entry) => entry.passages)
          .every((item) => item["placement"] === "orphaned"),
      ).toBe(true);
    }
  },
);
