import { describe, expect, test } from "bun:test";

import {
  parseChatMemoryCitationHref,
  toChatMemoryCitationHref,
} from "@stll/api-contract/chat-memory-citation";

import { toSafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import {
  brandPersistedEntityId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";

import { fitMemoryBlocks, renderMemoryBlock } from "./memory-context";

const MEMORY_ID = toSafeId<"aiMemory">("memory_test");
const keepText = (text: string) => text;

describe("memory prompt rendering", () => {
  test("an oversized first memory cannot suppress later memories", () => {
    const { block, uncitedBlock } = renderMemoryBlock({
      hydrateRefs: keepText,
      contextMatterIds: [],
      rows: [
        {
          id: MEMORY_ID,
          content: "a".repeat(4000),
          kind: "preference",
          pinned: true,
          scope: "user",
          workspaceId: null,
          sourceDataWorkspaceIds: [],
        },
        {
          id: toSafeId<"aiMemory">("memory_short"),
          content: "Use concise headings",
          kind: "instruction",
          pinned: false,
          scope: "user",
          workspaceId: null,
          sourceDataWorkspaceIds: [],
        },
      ],
    });

    expect(block).toContain("a".repeat(100));
    expect(block).toContain("Use concise headings");
    expect(uncitedBlock.length).toBeLessThanOrEqual(2100);
  });

  test("reports how many rows the budget excluded", () => {
    // Silent truncation was the bug: the block just got shorter, and firm
    // memories (ordered last) disappeared with no signal anywhere.
    const { omittedRowCount, renderedRowIds, uncitedBlock } = renderMemoryBlock(
      {
        hydrateRefs: keepText,
        contextMatterIds: [],
        rows: Array.from({ length: 8 }, (_unused, index) => ({
          id: toSafeId<"aiMemory">(`memory_${index}`),
          content: "b".repeat(900),
          kind: "preference" as const,
          pinned: false,
          scope: "user" as const,
          workspaceId: null,
          sourceDataWorkspaceIds: [],
        })),
      },
    );

    expect(uncitedBlock.length).toBeLessThanOrEqual(2100);
    expect(omittedRowCount).toBeGreaterThan(0);
    expect(renderedRowIds).toHaveLength(8 - omittedRowCount);
  });

  test("reports nothing omitted when everything fits", () => {
    const { omittedRowCount, renderedRowIds } = renderMemoryBlock({
      hydrateRefs: keepText,
      contextMatterIds: [],
      rows: [
        {
          id: MEMORY_ID,
          content: "Use concise headings",
          kind: "instruction",
          pinned: false,
          scope: "user",
          workspaceId: null,
          sourceDataWorkspaceIds: [],
        },
      ],
    });

    expect(omittedRowCount).toBe(0);
    expect(renderedRowIds).toEqual([MEMORY_ID]);
  });

  test("does not count sanitized-empty rows as rendered", () => {
    const { omittedRowCount, renderedRowIds } = renderMemoryBlock({
      hydrateRefs: keepText,
      contextMatterIds: [],
      rows: [
        {
          id: MEMORY_ID,
          content: "\u0000\u0001",
          kind: "instruction",
          pinned: false,
          scope: "user",
          workspaceId: null,
          sourceDataWorkspaceIds: [],
        },
      ],
    });

    expect(omittedRowCount).toBe(0);
    expect(renderedRowIds).toHaveLength(0);
  });

  test("a memory written in one thread names the same document in another", () => {
    const target = {
      entityId: brandPersistedEntityId("01a0df7d-c93a-7105-99f9-c66cf1b14d0a"),
      workspaceId: brandPersistedWorkspaceId(
        "01a0df7d-c93a-7105-99f9-c66cf1b14d01",
      ),
    };
    const other = {
      entityId: brandPersistedEntityId("01a0df7d-c93a-7105-99f9-c66cf1b14d0b"),
      workspaceId: target.workspaceId,
    };
    // Thread A shows the model `ent_2` for the template; the memory it
    // writes must not keep that spelling.
    const threadA = createChatRefRegistry();
    threadA.toEntityRef(other);
    const ref = threadA.toEntityRef(target);
    const stored = threadA.toDurableRefText(
      `Use ${ref} as the template, not ent_9 or contact_1`,
    );
    expect(stored).not.toContain(ref);

    // In thread B the same spelling already names another document.
    const threadB = createChatRefRegistry();
    expect(threadB.toEntityRef(other)).toBe("ent_1");
    threadB.toEntityRef({
      entityId: brandPersistedEntityId("01a0df7d-c93a-7105-99f9-c66cf1b14d0c"),
      workspaceId: target.workspaceId,
    });
    const { block } = renderMemoryBlock({
      hydrateRefs: threadB.hydrateAssistantTextRefs,
      contextMatterIds: [],
      rows: [
        {
          id: MEMORY_ID,
          content: stored,
          kind: "instruction",
          pinned: false,
          scope: "user",
          workspaceId: null,
          sourceDataWorkspaceIds: [],
        },
      ],
    });

    const shown = /#stella-entity-ref=(ent_\d+)/u.exec(block)?.[1];
    expect(shown).toBeDefined();
    const resolved = threadB.resolveEntityRefTargets([shown ?? ""]);
    expect(resolved.isOk() ? resolved.value : null).toEqual([target]);
    expect(block).toContain("(unavailable reference)");
  });

  test("firm governance memories are not starved by matter-heavy or personal memories", () => {
    const matterId = brandPersistedWorkspaceId(
      "01a0df7d-c93a-7105-99f9-c66cf1b14d99",
    );
    const sourceMatterId = brandPersistedWorkspaceId(
      "01a0df7d-c93a-7105-99f9-c66cf1b14d98",
    );
    const rendered = renderMemoryBlock({
      hydrateRefs: keepText,
      contextMatterIds: [matterId],
      rows: [
        ...Array.from({ length: 5 }, (_unused, index) => ({
          id: toSafeId<"aiMemory">(`matter_${index}`),
          content: `Matter fact ${index}: ${"m".repeat(450)}`,
          kind: "fact" as const,
          pinned: false,
          scope: "workspace" as const,
          workspaceId: matterId,
          sourceDataWorkspaceIds: [],
        })),
        ...Array.from({ length: 5 }, (_unused, index) => ({
          id: toSafeId<"aiMemory">(`user_${index}`),
          content: `User pref ${index}: ${"u".repeat(450)}`,
          kind: "preference" as const,
          pinned: false,
          scope: "user" as const,
          workspaceId: null,
          sourceDataWorkspaceIds: [],
        })),
        {
          id: toSafeId<"aiMemory">("firm_policy_1"),
          content: "Always cite EU directives with full CELEX numbers.",
          kind: "instruction" as const,
          pinned: true,
          scope: "organization" as const,
          workspaceId: null,
          sourceDataWorkspaceIds: [sourceMatterId],
        },
      ],
    });

    const { block, matterIds, renderedRowIds, uncitedBlock } = rendered;
    expect(new Set(matterIds)).toEqual(new Set([matterId, sourceMatterId]));
    expect(block).toContain(
      "Always cite EU directives with full CELEX numbers.",
    );
    expect(renderedRowIds).toContain(toSafeId<"aiMemory">("firm_policy_1"));
    expect(uncitedBlock.length).toBeLessThanOrEqual(2100);
    // Stable prefix order: firm -> user -> matter.
    const firmPos = block.indexOf("Always cite EU directives");
    const userPos = block.indexOf("User pref 0:");
    const matterPos = block.indexOf("Matter fact 0:");
    expect(firmPos).toBeGreaterThan(-1);
    expect(userPos).toBeGreaterThan(firmPos);
    expect(matterPos).toBeGreaterThan(userPos);
  });

  test("every memory carries the id its citation link names", () => {
    const ids = [
      toSafeId<"aiMemory">("01a0df7d-c93a-7105-99f9-c66cf1b14d1a"),
      toSafeId<"aiMemory">("01a0df7d-c93a-7105-99f9-c66cf1b14d1b"),
    ];
    const { block } = renderMemoryBlock({
      hydrateRefs: keepText,
      contextMatterIds: [],
      rows: ids.map((id, index) => ({
        id,
        content: `Fact ${index}`,
        kind: "fact" as const,
        pinned: false,
        scope: "user" as const,
        workspaceId: null,
        sourceDataWorkspaceIds: [],
      })),
    });

    for (const [index, id] of ids.entries()) {
      expect(block).toContain(`- [fact] Fact ${index} (id: ${id})`);
      expect(parseChatMemoryCitationHref(toChatMemoryCitationHref(id))).toBe(
        id,
      );
    }
    expect(block).toContain(toChatMemoryCitationHref("<id>"));
  });

  test("a turn without memories is not told to cite any", () => {
    expect(
      renderMemoryBlock({
        hydrateRefs: keepText,
        contextMatterIds: [],
        rows: [],
      }).block,
    ).toBe("");
  });

  test("the ids stay bounded with every row the reads can return", () => {
    const { block, renderedRowIds } = renderMemoryBlock({
      hydrateRefs: keepText,
      contextMatterIds: [],
      rows: Array.from({ length: 40 }, () => ({
        id: toSafeId<"aiMemory">(Bun.randomUUIDv7()),
        content: "c".repeat(30),
        kind: "fact" as const,
        pinned: false,
        scope: "user" as const,
        workspaceId: null,
        sourceDataWorkspaceIds: [],
      })),
    });

    expect(renderedRowIds).toHaveLength(40);
    expect(block.length).toBeLessThanOrEqual(4300);
  });

  test("citing gives way before the memories do", () => {
    const blocks = renderMemoryBlock({
      hydrateRefs: keepText,
      contextMatterIds: [],
      rows: [
        {
          id: MEMORY_ID,
          content: "Use concise headings",
          kind: "instruction",
          pinned: false,
          scope: "user",
          workspaceId: null,
          sourceDataWorkspaceIds: [],
        },
      ],
    });
    const { block, uncitedBlock } = blocks;

    expect(fitMemoryBlocks(blocks, block.length)).toBe(block);
    expect(fitMemoryBlocks(blocks, block.length - 1)).toBe(uncitedBlock);
    expect(fitMemoryBlocks(blocks, uncitedBlock.length)).toBe(uncitedBlock);
    expect(uncitedBlock).toContain("Use concise headings");
    expect(uncitedBlock).not.toContain(MEMORY_ID);
    const leftOut = fitMemoryBlocks(blocks, uncitedBlock.length - 1);
    expect(leftOut).toContain("did not fit");
    expect(leftOut.length).toBeLessThanOrEqual(150);
  });
});
