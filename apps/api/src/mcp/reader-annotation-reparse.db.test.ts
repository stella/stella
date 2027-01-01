import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import type { ReaderDocumentTargetType } from "@stll/api-contract/legal-reader-annotations";
import {
  buildFulltextParagraphBlocks,
  readerAnchorPiecesOf,
  visibleDecisionBlocks,
} from "@stll/legal-ast/case-law-reader";
import type { Block, ParagraphBlock } from "@stll/legal-ast/document-ast";
import { OBJECT_SIGN } from "@stll/legal-ast/inline";
import {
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
import { decisionAnnotationTextPieces } from "@/api/handlers/legal-reader/annotations/decision-text-pieces";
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

const paragraph = (anchorId: string, text: string): ParagraphBlock => ({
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
  source: readonly Block[] | Parameters<typeof decisionAnnotationTextPieces>[0],
  /** Anchors of an earlier parse the decision's redirects move. */
  moved: ReadonlyMap<string, string> = new Map(),
): AuthorizedMcpRequestContext => {
  const blocks = "ast" in source ? visibleDecisionBlocks(source.ast) : source;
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
          statute: null,
          readBlocks: async () =>
            await Promise.resolve(
              blocks.length === 0
                ? { type: "no-blocks" as const }
                : { type: "blocks" as const, blocks },
            ),
          readTextPieces: async () =>
            "ast" in source
              ? await decisionAnnotationTextPieces(source)
              : await Promise.resolve({
                  type: "pieces" as const,
                  pieces: blocks.flatMap(readerAnchorPiecesOf),
                  blocks,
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
  targetType: ReaderDocumentTargetType = "decision",
) => {
  const body = v.parse(createAnnotationBodySchema, {
    targetType,
    targetId: targetType === "decision" ? DECISION_ID : STATUTE_ID,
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
            statute: null,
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

  test("a marked power is handed out as the text reads, and stored on its letters", async () => {
    const caller = await createCaller();
    const power: Block = {
      anchorId: "par_1",
      id: "id-par_1",
      plainText: "Under 1025 Bq per item.",
      type: "paragraph",
      inlines: [
        { type: "text", text: "Under 10" },
        { type: "superscript", children: [{ type: "text", text: "25" }] },
        { type: "text", text: " Bq per item." },
      ],
    };
    const target = { target_type: "statute", target_id: STATUTE_ID } as const;
    const letters = { startOffset: 6, endOffset: 13, quote: "1025 Bq" };
    // A highlight the reader saved: its quote and offsets are the letters.
    await createWithoutContext(
      caller,
      { blockAnchorId: "par_1", ...letters },
      "statute",
    );
    // An agent quotes the power as it read it, or as the page copies it.
    for (const quote of ["10^25 Bq", "1025 Bq"]) {
      // db-await-in-loop: marks are saved in reading order.
      const created = payloadOf(
        await handleMcpToolCall({
          mode: "advanced",
          toolName: "create_reader_annotation",
          context: requestContext(caller, [power]),
          args: {
            ...target,
            mark: { kind: "highlight" },
            passages: [{ anchor: "par_1", quote }],
          },
        }),
      );
      expect(created).toMatchObject({
        passages: [{ anchor: "par_1", quote: "10^25 Bq" }],
      });
    }

    const list = async (blocks: readonly Block[]) =>
      payloadOf(
        await handleMcpToolCall({
          mode: "advanced",
          toolName: "list_reader_annotations",
          context: requestContext(caller, blocks),
          args: target,
        }),
      ).annotations.map(({ passages }) => passages);
    const placed = [
      { placement: "placed", anchor: "par_1", quote: "10^25 Bq" },
    ];
    expect(await list([power])).toEqual([placed, placed, placed]);

    // Without its block a passage has no text to be read in.
    const orphaned = [
      { placement: "orphaned", reason: "quote_not_found", quote: "1025 Bq" },
    ];
    expect(await list([paragraph("par_1", "Repealed.")])).toEqual([
      orphaned,
      orphaned,
      orphaned,
    ]);

    const stored = await testDb
      .select({
        endOffset: legalReaderAnnotations.endOffset,
        quote: legalReaderAnnotations.quote,
        startOffset: legalReaderAnnotations.startOffset,
      })
      .from(legalReaderAnnotations)
      .where(eq(legalReaderAnnotations.userId, caller.userId));
    expect(stored).toEqual([letters, letters, letters]);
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

type SavedComment = {
  body: string;
  span: ReturnType<typeof selected>;
} & (
  | { anchor: string; promptAnchor: string | null }
  | { reason: "quote_not_found" | "quote_ambiguous" }
);

type CheckCommentsOptions = {
  comments: SavedComment[];
} & (
  | {
      targetType: "decision";
      source: Parameters<typeof decisionAnnotationTextPieces>[0];
    }
  | { targetType: "statute"; source: readonly Block[] }
);

const checkComments = async ({
  comments,
  source,
  targetType,
}: CheckCommentsOptions) => {
  const caller = await createCaller();
  const targetId = targetType === "decision" ? DECISION_ID : STATUTE_ID;
  const context = requestContext(caller, source);
  for (const { body, span } of comments) {
    const input = v.parse(createAnnotationBodySchema, {
      body,
      kind: "comment",
      targetId,
      targetType,
      spans: [span],
    });
    // db-await-in-loop: save independent selections in reading order.
    const saved = await Result.gen(() =>
      createReaderAnnotationHandler({
        ...caller,
        body: input,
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
  expect(rows).toHaveLength(comments.length);
  const listed = payloadOf(
    await handleMcpToolCall({
      mode: "advanced",
      toolName: "list_reader_annotations",
      context,
      args: { target_type: targetType, target_id: targetId },
    }),
  ).annotations;
  expect(listed).toHaveLength(comments.length);
  const prompt = formatAnnotationsForPrompt(
    { rows: rows.map((row) => ({ ...row, mine: true })), total: rows.length },
    "ast" in source ? visibleDecisionBlocks(source.ast) : source,
  );
  const entries = prompt.split(/\n- /u);
  expect(entries).toHaveLength(comments.length);
  for (const comment of comments) {
    const { body, span } = comment;
    const row =
      rows.find((item) => item.body === body) ?? panic("Missing saved note");
    expect(row).toMatchObject(span);
    const passage =
      "anchor" in comment
        ? { placement: "placed", anchor: comment.anchor, quote: span.quote }
        : { placement: "orphaned", reason: comment.reason, quote: span.quote };
    expect(
      listed.find((entry) => "body" in entry && entry.body === body)?.passages,
    ).toEqual([passage]);
    const location =
      "promptAnchor" in comment && comment.promptAnchor !== null
        ? `at [${comment.promptAnchor}]`
        : "with no place in the anchored document text above";
    const entry = entries.find((text) => text.includes(`(mark id ${row.id})`));
    expect(entry).toContain(`${location} (mark id ${row.id})`);
    expect(entry).toContain(`\n${span.quote}\n`);
    expect(entry).toContain(`\n${body}\n`);
  }
};

test("a whole-line mark without context follows the matching publisher paragraph", async () => {
  const old = await decisionAnnotationTextPieces({
    ast: null,
    bodyOwner: "host",
    metadata: { summary: "Zastaveno\n\nZastaveno pro zpětvzetí návrhu." },
    readFulltext: async () =>
      await Promise.resolve(
        "Usnesení o návrhu.\n\n  \n\nUOHSX001MSSZ\n\n21 Co 4/2018",
      ),
  });
  const oldPieces =
    old.type === "pieces" ? old.pieces : panic("Missing earlier decision text");
  const on = (anchor: string, quote: string) =>
    selected(
      oldPieces.find((piece) => piece.anchorId === anchor) ??
        panic(`Missing ${anchor}`),
      quote,
    );
  const summary =
    oldPieces.find((piece) => piece.text.includes("zpětvzetí")) ??
    panic("Missing earlier summary");
  const caption = uohsCaption();
  const printed =
    caption.blocks
      .flatMap(readerAnchorPiecesOf)
      .find((piece) => piece.text.includes("UOHSX001MSSZ")) ??
    panic("Missing caption");
  const hidden = "21 Co 4/2018";
  await checkComments({
    targetType: "decision",
    source: {
      ast: {
        ...caption,
        blocks: [
          {
            type: "table",
            id: "related",
            anchorId: "related",
            role: "related-proceedings",
            plainText: hidden,
            rows: [
              [
                {
                  inlines: [{ type: "text", text: hidden }],
                  plainText: hidden,
                },
              ],
            ],
          },
          ...caption.blocks,
          { ...paragraph("order", "Zastaveno"), role: "headnotes" },
        ],
      },
      bodyOwner: "host",
      metadata: { abstract: "Usnesení o návrhu." },
      readFulltext: async () => await Promise.resolve(null),
    },
    comments: [
      {
        body: "Check the disposition.",
        span: on("supplement-summary:0", "Zastaveno"),
        anchor: "order",
        promptAnchor: "order",
      },
      {
        body: "Check the reason for withdrawal.",
        span: selected(summary, "Zastaveno"),
        reason: "quote_not_found",
      },
      {
        body: "Verify the file identifier.",
        span: on("fulltext:2", "UOHSX001MSSZ"),
        anchor: printed.anchorId,
        promptAnchor: printed.anchorId,
      },
      {
        body: "Check the related appeal.",
        span: on("fulltext:3", hidden),
        reason: "quote_not_found",
      },
      // The prompt contains only the anchored blocks, not the publisher field.
      {
        body: "Read the publisher's summary.",
        span: on("fulltext:0", "o návrhu"),
        anchor: "supplement-abstract:0",
        promptAnchor: null,
      },
    ],
  });
});

test("saved statute comments distinguish a moved authority from an ambiguous citation", async () => {
  const old = buildFulltextParagraphBlocks(
    "(Sec. 10;  48 Stat. 891; 15 U.S.C. 78j)\n\n  \n\n48 Stat. 891\n\nin connection with the purchase or sale of any security.",
  ).flatMap(readerAnchorPiecesOf);
  const citation = "48 Stat. 891";
  await checkComments({
    targetType: "statute",
    source: [
      ...ecfrAuthority.blocks,
      paragraph("history", "Amended by 48 Stat. 891."),
    ],
    comments: [
      {
        body: "Verify the section authority.",
        span: selected(old.at(0) ?? panic("Missing old paragraph 0"), citation),
        anchor: "authority",
        promptAnchor: "authority",
      },
      {
        body: "Identify the citation without a section.",
        span: selected(old.at(2) ?? panic("Missing old paragraph 2"), citation),
        reason: "quote_ambiguous",
      },
      {
        body: "Compare the scope of the rule.",
        span: selected(
          old.at(3) ?? panic("Missing old paragraph 3"),
          "purchase or sale",
        ),
        anchor: "rule",
        promptAnchor: "rule",
      },
    ],
  });
});
