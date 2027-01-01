import { Result } from "better-result";
/**
 * Read-only memory retrieval for the chat system prompt.
 *
 * Pulls session-visible active memories with reserved per-scope budgets
 * (firm, user, matter) and renders a compact, prompt-cache-stable reference
 * block fenced by a content-derived SHA-256 delimiter. The block is appended
 * to the chat prompt's UNTRUSTED suffix so it crosses the anonymizer before
 * reaching a third-party model.
 */
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";

import { toChatMemoryCitationHref } from "@stll/api-contract/chat-memory-citation";
import type { ChatThreadContextMode } from "@stll/api-contract/chat-thread-shares";
import { sha256Hex } from "@stll/sha256/node";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { aiMemories } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { headOf } from "@/api/lib/chat/text-head";
import { personalContextAllowed } from "@/api/lib/chat/thread-context-mode";
import { boundedReadLimit } from "@/api/lib/db/read-bounded";
import { isFeatureEnabled } from "@/api/lib/feature-access/policy";
import type { FeatureAccessSnapshot } from "@/api/lib/feature-access/policy";
import { AI_MEMORY_FEATURE_ID } from "@/api/lib/feature-access/registry";
import {
  buildMemoryBaseReadPredicate,
  MEMORY_CURRENT_STATUSES,
  MEMORY_TEXT_STANDING,
  memoryMatterIdsOf,
  resolveEffectiveMatterIds,
} from "@/api/lib/memory/memory-read-scope";
import { logger } from "@/api/lib/observability/logger";
import { stripPromptUnsafeChars } from "@/api/lib/prompt-safety";

// Per-scope SQL row caps prevent any single scope from starving the others
// before character-budget allocation, while keeping the single UNION ALL query
// bounded.
const FIRM_ROW_LIMIT = 10;
const USER_ROW_LIMIT = 15;
const MATTER_ROW_LIMIT = 15;

// Hard caps so a firm with thousands of memories cannot blow the context
// window or the prompt-cache budget on this one block. Reserved floors protect
// firm instructions and personal preferences from matter-heavy chats; any
// unused floor spills over into the remaining scopes. The bullet budget leaves
// headroom for the policy header and content-derived fence. The ids and the
// citation rule come on top: the row caps bound them, and counting them would
// push short memories out of the block.
const MEMORY_BLOCK_MAX_CHARS = 1800;
const MEMORY_BULLET_MAX_CHARS = 900;
const SCOPE_RESERVED_CHARS = {
  organization: 450,
  user: 600,
  workspace: 750,
} as const;

type MemoryRow = {
  id: SafeId<"aiMemory">;
  content: string;
  kind: typeof aiMemories.$inferSelect.kind;
  pinned: boolean;
  scope: typeof aiMemories.$inferSelect.scope;
  sourceDataWorkspaceIds: readonly SafeId<"workspace">[];
  workspaceId: SafeId<"workspace"> | null;
};

type BuildMemoryPromptPartsProps = {
  /** A shared thread reads firm and matter memories only, never one person's (`personalContextAllowed`). */
  contextMode: ChatThreadContextMode;
  featureAccessSnapshot?: FeatureAccessSnapshot | undefined;
  /** Turns a memory's canonical links into this thread's chat refs. */
  hydrateRefs: (text: string) => string;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  contextMatterIds: readonly SafeId<"workspace">[];
  workspaceId: SafeId<"workspace"> | null;
  safeDb: SafeDb;
};

const memorySelectColumns = {
  id: aiMemories.id,
  content: aiMemories.content,
  kind: aiMemories.kind,
  pinned: aiMemories.pinned,
  scope: aiMemories.scope,
  sourceDataWorkspaceIds: aiMemories.sourceDataWorkspaceIds,
  workspaceId: aiMemories.workspaceId,
};

export const buildMemoryPromptParts = async ({
  featureAccessSnapshot,
  contextMode,
  hydrateRefs,
  organizationId,
  userId,
  contextMatterIds,
  workspaceId,
  safeDb,
}: BuildMemoryPromptPartsProps): Promise<
  Result<MemoryPromptBlocks, SafeDbError>
> =>
  await Result.gen(async function* () {
    if (
      featureAccessSnapshot === undefined ||
      !isFeatureEnabled(featureAccessSnapshot, AI_MEMORY_FEATURE_ID, {
        organizationId,
        userId,
      })
    ) {
      return Result.ok(NO_MEMORY_BLOCKS);
    }
    const effectiveMatterIds = resolveEffectiveMatterIds({
      contextMatterIds,
      workspaceId,
    });
    const firmKindRank = sql<number>`CASE
      WHEN ${aiMemories.kind} = 'instruction' THEN 0
      ELSE 1
    END`;

    // Single round-trip UNION ALL with per-scope row caps and cache-stable
    // ordering (pinned -> createdAt -> id).
    const rows = yield* Result.await(
      safeDb(async (tx) => {
        const basePredicate = buildMemoryBaseReadPredicate({
          effectiveMatterIds,
          organizationId,
          statuses: MEMORY_CURRENT_STATUSES,
          userId,
        });

        const firmQuery = tx
          .select(memorySelectColumns)
          .from(aiMemories)
          .where(and(basePredicate, eq(aiMemories.scope, "organization")))
          .orderBy(
            asc(firmKindRank),
            desc(aiMemories.pinned),
            desc(aiMemories.createdAt),
            desc(aiMemories.id),
          )
          .limit(boundedReadLimit(FIRM_ROW_LIMIT));

        const branches = [firmQuery];

        if (personalContextAllowed(contextMode, "personalMemory")) {
          branches.push(
            tx
              .select(memorySelectColumns)
              .from(aiMemories)
              .where(
                and(
                  basePredicate,
                  eq(aiMemories.scope, "user"),
                  eq(aiMemories.userId, userId),
                ),
              )
              .orderBy(
                desc(aiMemories.pinned),
                desc(aiMemories.createdAt),
                desc(aiMemories.id),
              )
              .limit(boundedReadLimit(USER_ROW_LIMIT)),
          );
        }

        if (effectiveMatterIds.length > 0) {
          branches.push(
            tx
              .select(memorySelectColumns)
              .from(aiMemories)
              .where(
                and(
                  basePredicate,
                  eq(aiMemories.scope, "workspace"),
                  inArray(aiMemories.workspaceId, effectiveMatterIds),
                ),
              )
              .orderBy(
                desc(aiMemories.pinned),
                desc(aiMemories.createdAt),
                desc(aiMemories.id),
              )
              .limit(boundedReadLimit(MATTER_ROW_LIMIT)),
          );
        }

        const [first, second, ...rest] = branches;
        if (first === undefined) {
          return [];
        }
        if (second === undefined) {
          return await first;
        }
        let merged = unionAll(first, second);
        for (const branch of rest) {
          merged = unionAll(first, branch);
        }
        return await merged;
      }),
    );

    const { block, matterIds, omittedRowCount, renderedRowIds, uncitedBlock } =
      renderMemoryBlock({
        contextMatterIds: effectiveMatterIds,
        hydrateRefs,
        rows,
      });

    if (omittedRowCount > 0) {
      logger.info("memory.block_truncated", {
        "memory.omitted_rows": omittedRowCount,
        "memory.rendered_rows": renderedRowIds.length,
      });
    }
    return Result.ok({ block, matterIds, uncitedBlock });
  });

type RenderMemoryBlockProps = {
  contextMatterIds: readonly SafeId<"workspace">[];
  /** Turns a memory's canonical links into this thread's chat refs. */
  hydrateRefs: (text: string) => string;
  rows: readonly MemoryRow[];
};

export type MemoryPromptBlocks = {
  /** The memories with their ids and the rule for citing them. */
  block: string;
  /** The same memories alone, for a prompt the citing does not fit in. */
  uncitedBlock: string;
  /** The matters the memories in the blocks belong to or were drawn from. */
  matterIds: readonly SafeId<"workspace">[];
};

export const NO_MEMORY_BLOCKS: MemoryPromptBlocks = {
  block: "",
  uncitedBlock: "",
  matterIds: [],
};

const MEMORIES_LEFT_OUT =
  "RELEVANT MEMORY: What is remembered for this chat did not fit here. Never say that nothing is remembered.";

/** The citing gives way before the memories do. */
export const fitMemoryBlocks = (
  { block, uncitedBlock }: MemoryPromptBlocks,
  maxChars: number,
): string => {
  if (block.length <= maxChars) {
    return block;
  }
  return uncitedBlock.length <= maxChars ? uncitedBlock : MEMORIES_LEFT_OUT;
};

export type RenderedMemoryBlock = MemoryPromptBlocks & {
  /** Rows that had content but did not fit the reserved + spillover budget. */
  omittedRowCount: number;
  renderedRowIds: SafeId<"aiMemory">[];
};

// Names no tool: a run that can call nothing reads this too.
const MEMORY_CITATION_RULE = `CITE MEMORIES: when a statement in your answer rests on one of these memories, or on one found by searching memory in this chat, link the words that state it to that memory's id: \`[words](${toChatMemoryCitationHref("<id>")})\`. Copy the id exactly, never show it as text, and do not cite a memory that only shaped tone or format.`;

type PreparedBullet = {
  bullet: string;
  id: SafeId<"aiMemory">;
  scope: MemoryRow["scope"];
  matterIds: readonly SafeId<"workspace">[];
};

const RENDER_SCOPE_ORDER = ["organization", "user", "workspace"] as const;
const SPILLOVER_SCOPE_ORDER = ["workspace", "user", "organization"] as const;

/**
 * Content-derived SHA-256 delimiter: unforgeable by the fenced body while
 * staying byte-identical across turns when memories are unchanged so provider
 * prompt caches stay hot.
 */
const fenceMemoryBody = (body: string): string => {
  const nonce = sha256Hex(body).slice(0, 16);
  const openTag = `<memory-context nonce="${nonce}">`;
  const closeTag = `</memory-context nonce="${nonce}">`;
  const safeBody = body
    .split(openTag)
    .join("[redacted-memory-boundary]")
    .split(closeTag)
    .join("[redacted-memory-boundary]");
  return [openTag, safeBody, closeTag].join("\n");
};

export const renderMemoryBlock = ({
  contextMatterIds,
  hydrateRefs,
  rows,
}: RenderMemoryBlockProps): RenderedMemoryBlock => {
  if (rows.length === 0) {
    return { ...NO_MEMORY_BLOCKS, omittedRowCount: 0, renderedRowIds: [] };
  }

  const matterSet = new Set<string>(contextMatterIds);
  const candidatesByScope: Record<MemoryRow["scope"], PreparedBullet[]> = {
    organization: [],
    user: [],
    workspace: [],
  };

  for (const row of rows) {
    if (
      row.scope === "workspace" &&
      (row.workspaceId === null || !matterSet.has(row.workspaceId))
    ) {
      continue;
    }
    // Defence in depth: every write path sanitizes on the way in, but
    // strip invisible/control chars and flatten to one line again here so
    // a row that predates the write-time guard still renders as a single,
    // inert bullet rather than smuggling a fresh instruction line.
    const safeContent = stripPromptUnsafeChars(hydrateRefs(row.content))
      .replace(/\s+/gu, " ")
      .trim();
    if (safeContent.length === 0) {
      continue;
    }
    const prefix = `- [${row.kind}] `;
    const maxContentLength = MEMORY_BULLET_MAX_CHARS - prefix.length - 1;
    const renderedContent =
      safeContent.length > maxContentLength
        ? `${headOf(safeContent, maxContentLength)}…`
        : safeContent;
    candidatesByScope[row.scope].push({
      bullet: `${prefix}${renderedContent}`,
      id: row.id,
      scope: row.scope,
      matterIds: memoryMatterIdsOf(row),
    });
  }

  // Pass 1: claim each scope's reserved character floor so firm governance
  // instructions and user preferences are never starved by matter-heavy chats.
  const selectedByScope: Record<MemoryRow["scope"], PreparedBullet[]> = {
    organization: [],
    user: [],
    workspace: [],
  };
  const deferredByScope: Record<MemoryRow["scope"], PreparedBullet[]> = {
    organization: [],
    user: [],
    workspace: [],
  };
  let totalUsedChars = 0;

  for (const scope of RENDER_SCOPE_ORDER) {
    const floor = SCOPE_RESERVED_CHARS[scope];
    let scopeUsed = 0;
    for (const candidate of candidatesByScope[scope]) {
      if (scopeUsed + candidate.bullet.length <= floor) {
        selectedByScope[scope].push(candidate);
        scopeUsed += candidate.bullet.length;
        totalUsedChars += candidate.bullet.length;
      } else {
        deferredByScope[scope].push(candidate);
      }
    }
  }

  // Pass 2: redistribute any unused budget across deferred rows, favoring
  // matter -> user -> firm so single-scope users still utilize the full cap.
  let omittedRowCount = 0;
  for (const scope of SPILLOVER_SCOPE_ORDER) {
    for (const candidate of deferredByScope[scope]) {
      if (totalUsedChars + candidate.bullet.length <= MEMORY_BLOCK_MAX_CHARS) {
        selectedByScope[scope].push(candidate);
        totalUsedChars += candidate.bullet.length;
      } else {
        omittedRowCount += 1;
      }
    }
  }

  // Render in stable prefix order (firm -> user -> matter) so switching
  // matters preserves the firm and user prompt-cache prefix.
  const bullets: string[] = [];
  const citableBullets: string[] = [];
  const renderedRowIds: SafeId<"aiMemory">[] = [];
  const matterIds = new Set<SafeId<"workspace">>();
  for (const scope of RENDER_SCOPE_ORDER) {
    for (const item of selectedByScope[scope]) {
      bullets.push(item.bullet);
      citableBullets.push(`${item.bullet} (id: ${item.id})`);
      renderedRowIds.push(item.id);
      for (const matterId of item.matterIds) {
        matterIds.add(matterId);
      }
    }
  }

  if (bullets.length === 0) {
    return { ...NO_MEMORY_BLOCKS, omittedRowCount, renderedRowIds };
  }

  const header = `RELEVANT MEMORY (apply matter > you > firm; ${MEMORY_TEXT_STANDING}):`;
  return {
    block: [
      header,
      fenceMemoryBody(citableBullets.join("\n")),
      MEMORY_CITATION_RULE,
    ].join("\n"),
    uncitedBlock: [header, fenceMemoryBody(bullets.join("\n"))].join("\n"),
    matterIds: [...matterIds],
    omittedRowCount,
    renderedRowIds,
  };
};
