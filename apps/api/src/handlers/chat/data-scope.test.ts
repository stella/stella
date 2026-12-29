import { Result } from "better-result";
import { describe, expect, mock, test } from "bun:test";
import * as fc from "fast-check";

import {
  RESOURCE_TYPE,
  resourceRef,
  toChatResourceHref,
} from "@stll/api-contract";
import { assertProperty } from "@stll/property-testing";

import type { ChatMention, ChatMessage } from "@/api/handlers/chat/types";
import type { SafeId } from "@/api/lib/branded-types";
import { toSafeId } from "@/api/lib/branded-types";
import {
  expandThreadDataScope,
  reviseThreadDataScope,
} from "@/api/lib/chat/data-scope";
import { CHAT_REF_ENCODING } from "@/api/lib/chat/ref-token";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

import {
  computeAssistantTurnWorkspaceIds,
  extractAssistantWorkspaceIds,
  extractIncomingMessageWorkspaceIds,
  extractMentionWorkspaceIds,
  extractMessageWorkspaceIds,
  extractThreadDataWorkspaceIds,
  threadDataScopeRevisionOf,
} from "./data-scope";

const wsA = toSafeId<"workspace">("00000000-0000-0000-0000-00000000000a");
const wsB = toSafeId<"workspace">("00000000-0000-0000-0000-00000000000b");
const wsC = toSafeId<"workspace">("00000000-0000-0000-0000-00000000000c");
const threadId = toSafeId<"chatThread">("00000000-0000-0000-0000-0000000000aa");

const workspaceMention = ({
  id,
  label,
}: {
  id: SafeId<"workspace">;
  label: string;
}): ChatMention => ({
  category: "workspace",
  id,
  label,
  resource: resourceRef({ type: RESOURCE_TYPE.WORKSPACE, id }),
});

const entityMention = ({
  id,
  label,
  workspaceId,
}: {
  id: string;
  label: string;
  workspaceId: SafeId<"workspace"> | null;
}): ChatMention => ({
  category: "entity",
  id,
  label,
  resource: resourceRef({
    type: RESOURCE_TYPE.ENTITY,
    id: toSafeId<"entity">(id),
  }),
  workspaceId,
});

describe("extractMentionWorkspaceIds", () => {
  test("workspace mention contributes its own ID", () => {
    const mentions = [workspaceMention({ id: wsA, label: "Matter A" })];
    expect(extractMentionWorkspaceIds(mentions)).toEqual([wsA]);
  });

  test("entity mention contributes its workspace ID", () => {
    const mentions = [
      entityMention({ id: "entity_1", label: "Doc 1", workspaceId: wsA }),
    ];
    expect(extractMentionWorkspaceIds(mentions)).toEqual([wsA]);
  });

  test("entity mention without workspace contributes nothing", () => {
    const mentions = [
      entityMention({ id: "entity_1", label: "Doc 1", workspaceId: null }),
    ];
    expect(extractMentionWorkspaceIds(mentions)).toEqual([]);
  });

  test("multiple mentions across workspaces deduplicate", () => {
    const mentions = [
      workspaceMention({ id: wsA, label: "Matter A" }),
      entityMention({ id: "entity_1", label: "Doc 1", workspaceId: wsA }),
      entityMention({ id: "entity_2", label: "Doc 2", workspaceId: wsB }),
    ];
    expect(new Set(extractMentionWorkspaceIds(mentions))).toEqual(
      new Set([wsA, wsB]),
    );
  });
});

describe("extractAssistantWorkspaceIds", () => {
  test("source-document metadata contributes its workspaceId", () => {
    const message = {
      id: "assistant-1",
      role: "assistant",
      parts: [],
      metadata: {
        sourceDocuments: [
          {
            entityId: "entity_1",
            kind: "document",
            mimeType: "application/pdf",
            title: "Motion.pdf",
            workspaceId: wsA,
          },
        ],
      },
    } satisfies ChatMessage;
    expect(extractMessageWorkspaceIds(message)).toEqual([wsA]);
  });

  test("source-document metadata dedupes across workspaces", () => {
    const message = {
      id: "assistant-1",
      role: "assistant",
      parts: [],
      metadata: {
        sourceDocuments: [
          {
            entityId: "entity-1",
            kind: "document",
            mimeType: "application/pdf",
            title: "A",
            workspaceId: wsA,
          },
          {
            entityId: "entity-2",
            kind: "document",
            mimeType: "application/pdf",
            title: "B",
            workspaceId: wsB,
          },
          {
            entityId: "entity-3",
            kind: "document",
            mimeType: "application/pdf",
            title: "C",
            workspaceId: wsA,
          },
        ],
      },
    } satisfies ChatMessage;
    expect(new Set(extractMessageWorkspaceIds(message))).toEqual(
      new Set([wsA, wsB]),
    );
  });

  test("text parts without stella refs are ignored", () => {
    const parts = [
      { type: "text" as const, content: "Just a normal reply, no refs." },
    ];
    expect(extractAssistantWorkspaceIds(parts)).toEqual([]);
  });

  test("regression: assistant text refs widen the data scope", () => {
    // Resolved by `resolveAssistantTextRefs` after the stream
    // finishes; the workspace ID then needs to be added to
    // `data_workspace_ids` so the persisted reply doesn't
    // outlive the user's access to that workspace.
    const parts = [
      {
        type: "text" as const,
        content: `See [matter](#stella-workspace=${wsA}) and the related document at #stella-entity=${wsB}:00000000-0000-0000-0000-000000000001.`,
      },
    ];
    expect(new Set(extractAssistantWorkspaceIds(parts))).toEqual(
      new Set([wsA, wsB]),
    );
  });

  test("regression: canonical links widen scope for opaque workspace IDs", () => {
    const workspaceId = toSafeId<"workspace">("imported:matter");
    const entityId = toSafeId<"entity">("document:42");
    const workspaceHref = toChatResourceHref({
      type: RESOURCE_TYPE.WORKSPACE,
      resource: resourceRef({ type: RESOURCE_TYPE.WORKSPACE, id: workspaceId }),
    });
    const entityHref = toChatResourceHref({
      type: RESOURCE_TYPE.ENTITY,
      resource: resourceRef({ type: RESOURCE_TYPE.ENTITY, id: entityId }),
      location: {
        type: "workspace",
        workspace: resourceRef({
          type: RESOURCE_TYPE.WORKSPACE,
          id: workspaceId,
        }),
      },
    });
    const parts = [
      {
        type: "text" as const,
        content: `See [Matter](${workspaceHref}) and [Document](${entityHref}).`,
      },
    ];

    expect(extractAssistantWorkspaceIds(parts)).toEqual([workspaceId]);
  });

  test("bare links stop before sentence punctuation", () => {
    const workspaceHref = toChatResourceHref({
      type: RESOURCE_TYPE.WORKSPACE,
      resource: resourceRef({ type: RESOURCE_TYPE.WORKSPACE, id: wsA }),
    });
    const parts = [
      {
        type: "text" as const,
        content: `See ${workspaceHref}.`,
      },
    ];

    expect(extractAssistantWorkspaceIds(parts)).toEqual([wsA]);
  });

  test("does not partially accept malformed canonical links", () => {
    const parts = [
      {
        type: "text" as const,
        content:
          "Ignore #stella-workspace=imported-matter%ZZ and #stella-entity=imported-matter:%ZZ.",
      },
    ];

    expect(extractAssistantWorkspaceIds(parts)).toEqual([]);
  });

  test("text and source-document metadata are unioned", () => {
    const message = {
      id: "assistant-1",
      role: "assistant",
      parts: [
        {
          type: "text" as const,
          content: `more context #stella-workspace=${wsB}`,
        },
      ],
      metadata: {
        sourceDocuments: [
          {
            entityId: "entity-1",
            kind: "document",
            mimeType: "application/pdf",
            title: "A",
            workspaceId: wsA,
          },
        ],
      },
    } satisfies ChatMessage;
    expect(new Set(extractMessageWorkspaceIds(message))).toEqual(
      new Set([wsA, wsB]),
    );
  });

  test("malformed encoded IDs in text refs are ignored", () => {
    const parts = [
      {
        type: "text" as const,
        content:
          "garbage #stella-workspace=bad%encoding and #stella-entity=bad%encoding:entity-1",
      },
    ];
    expect(extractAssistantWorkspaceIds(parts)).toEqual([]);
  });

  test("relative entity links do not masquerade as workspace identities", () => {
    const parts = [
      {
        type: "text" as const,
        content: `relative #stella-entity=${wsA}`,
      },
    ];
    expect(extractAssistantWorkspaceIds(parts)).toEqual([]);
  });

  test("regression: tool output parts with matterRef widen the data scope", () => {
    // Tool outputs persist IDs in `matterRef` / `workspaceId`
    // fields after `resolveAssistantValueRefs` rehydrates them
    // from the in-memory `mat_N` ref shorthand. Without scanning
    // these, a thread that only contains tool output (no
    // source-document parts and no text refs) would keep an
    // empty data scope and leak after revocation.
    const parts = [
      {
        type: "tool-call" as const,
        id: "call_1",
        name: "mcp__test__listMatters",
        arguments: "{}",
        state: "complete" as const,
        output: {
          items: [
            { matterRef: wsA, name: "Matter A" },
            { matterRef: wsB, name: "Matter B" },
          ],
          nextOffset: null,
          hasMore: false,
        },
      },
    ];
    expect(new Set(extractAssistantWorkspaceIds(parts))).toEqual(
      new Set([wsA, wsB]),
    );
  });

  test("structured fields preserve opaque workspace IDs", () => {
    const matterRef = toSafeId<"workspace">("matter:eu");
    const workspaceId = toSafeId<"workspace">("imported.matter");
    const parts = [
      {
        type: "tool-call" as const,
        id: "call_1",
        name: "mcp__test__listMatters",
        arguments: "{}",
        state: "complete" as const,
        output: {
          items: [{ matterRef }, { workspaceId }],
        },
      },
    ];

    expect(new Set(extractAssistantWorkspaceIds(parts))).toEqual(
      new Set([matterRef, workspaceId]),
    );
  });

  test("regression: deeply nested workspaceId fields are picked up", () => {
    const parts = [
      {
        type: "tool-call" as const,
        id: "call_1",
        name: "mcp__test__getProperty",
        arguments: "{}",
        state: "complete" as const,
        output: {
          property: {
            id: "prop_1",
            owner: { workspaceId: wsA },
          },
        },
      },
    ];
    expect(extractAssistantWorkspaceIds(parts)).toEqual([wsA]);
  });

  test("accepts every nonempty opaque matterRef", async () => {
    await assertProperty(
      "accepts every nonempty opaque matterRef",
      fc.property(fc.string({ minLength: 1, maxLength: 64 }), (id) => {
        const workspaceId = toSafeId<"workspace">(id);
        const parts = [
          {
            type: "tool-call" as const,
            id: "call_1",
            name: "mcp__test__listMatters",
            arguments: "{}",
            state: "complete" as const,
            output: { items: [{ matterRef: workspaceId }] },
          },
        ];

        expect(extractAssistantWorkspaceIds(parts)).toEqual([workspaceId]);
      }),
      { numRuns: 100 },
    );
  });

  test("source-document metadata with unsafe workspaceId contributes nothing", () => {
    const message = {
      id: "assistant-1",
      role: "assistant",
      parts: [],
      metadata: {
        sourceDocuments: [
          {
            entityId: "entity-1",
            kind: "document",
            mimeType: "application/pdf",
            title: "A",
            workspaceId: "",
          },
          {
            entityId: "entity-2",
            kind: "document",
            mimeType: "application/pdf",
            title: "B",
            workspaceId: null,
          },
          {
            entityId: "entity-3",
            kind: "document",
            mimeType: "application/pdf",
            title: "C",
            workspaceId: "workspace_\uD800",
          },
        ],
      },
    } satisfies ChatMessage;
    expect(extractMessageWorkspaceIds(message)).toEqual([]);
  });
});

describe("extractIncomingMessageWorkspaceIds", () => {
  test("assistant create-document outputs widen the data scope", () => {
    const message = {
      id: "assistant-created-doc",
      role: "assistant",
      parts: [
        {
          type: "tool-call",
          id: "tool-call-1",
          name: "create-document",
          arguments: JSON.stringify({
            name: "Generated Agreement",
            source: "@title Generated Agreement",
          }),
          state: "complete",
          input: {
            name: "Generated Agreement",
            source: "@title Generated Agreement",
          },
          output: {
            success: true,
            fileName: "Generated Agreement.docx",
            entityId: "00000000-0000-0000-0000-0000000000ee",
            fieldId: "00000000-0000-0000-0000-0000000000ff",
            workspaceId: wsA,
            entityRef: "ent_1",
            matterRef: "mat_1",
            href: `#stella-entity=${wsA}:00000000-0000-0000-0000-0000000000ee`,
            mention: "[Generated Agreement](#stella-entity-ref=ent_1)",
          },
        },
      ],
    } satisfies ChatMessage;

    // Token-shaped values stay candidates because the canonical ID contract
    // also admits them; the send-message boundary intersects this set with
    // the caller's accessible workspace IDs.
    expect(
      extractIncomingMessageWorkspaceIds({ message, mentions: [] }),
    ).toEqual([wsA, toSafeId<"workspace">("mat_1")]);
  });
});

describe("extractThreadDataWorkspaceIds", () => {
  test("recomputes scope from retained persisted messages", () => {
    const messages = [
      {
        id: "user-1",
        role: "user",
        parts: [
          {
            type: "text",
            content: `Use [Matter A](#stella-workspace=${wsA}) and [Doc B](#stella-entity=${wsB}:00000000-0000-0000-0000-000000000001).`,
          },
        ],
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [],
        metadata: {
          sourceDocuments: [
            {
              entityId: "00000000-0000-0000-0000-000000000002",
              kind: "document",
              mimeType: "application/pdf",
              title: "Motion.pdf",
              workspaceId: wsC,
            },
          ],
        },
      },
    ] satisfies ChatMessage[];

    expect(new Set(extractThreadDataWorkspaceIds(messages))).toEqual(
      new Set([wsA, wsB, wsC]),
    );
  });

  test("excludes workspace refs from messages omitted by replay truncation", () => {
    const messagesBeforeTruncation = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", content: `Keep #stella-workspace=${wsA}` }],
      },
      {
        id: "assistant-deleted",
        role: "assistant",
        parts: [{ type: "text", content: `Drop #stella-workspace=${wsC}` }],
      },
    ] satisfies ChatMessage[];

    expect(
      extractThreadDataWorkspaceIds(messagesBeforeTruncation.slice(0, 1)),
    ).toEqual([wsA]);
  });

  test("retains entity-only tool scope from replay context", () => {
    const entityId = toSafeId<"entity">("00000000-0000-0000-0000-000000000001");
    const messages = [
      {
        id: "assistant-entity-only",
        role: "assistant",
        parts: [
          {
            type: "tool-call",
            id: "tool-1",
            name: "read_document",
            arguments: JSON.stringify({ document_id: entityId }),
            state: "complete",
            input: { document_id: entityId },
            output: { entityId, text: "retained content" },
          },
        ],
        metadata: {
          refEncoding: CHAT_REF_ENCODING.PERSISTED_RESOURCE_REFS_V2,
          refContext: {
            version: 1,
            entities: [
              {
                entity: resourceRef({
                  type: RESOURCE_TYPE.ENTITY,
                  id: entityId,
                }),
                toolCallId: "tool-1",
                workspace: resourceRef({
                  type: RESOURCE_TYPE.WORKSPACE,
                  id: wsB,
                }),
              },
            ],
            unresolvedInputs: [],
            workspaceScope: [
              resourceRef({ type: RESOURCE_TYPE.WORKSPACE, id: wsB }),
            ],
          },
        },
      },
    ] satisfies ChatMessage[];

    expect(extractThreadDataWorkspaceIds(messages)).toEqual([wsB]);
  });

  test("retains output-only matter scope from persisted context", () => {
    const messages = [
      {
        id: "assistant-matter-list",
        role: "assistant",
        parts: [
          {
            type: "tool-call",
            id: "tool-execute-typescript",
            name: "execute_typescript",
            arguments: JSON.stringify({
              typescriptCode: "return await external_list_matters({});",
            }),
            state: "complete",
            input: {
              typescriptCode: "return await external_list_matters({});",
            },
            output: {
              success: true,
              result: { matters: [{ id: "mat_1", name: "Matter B" }] },
            },
          },
        ],
        metadata: {
          refEncoding: CHAT_REF_ENCODING.PERSISTED_RESOURCE_REFS_V2,
          refContext: {
            version: 1,
            entities: [],
            unresolvedInputs: [],
            workspaceScope: [
              resourceRef({ type: RESOURCE_TYPE.WORKSPACE, id: wsB }),
            ],
          },
        },
      },
    ] satisfies ChatMessage[];

    expect(extractThreadDataWorkspaceIds(messages)).toEqual([wsB]);
  });
});

describe("the matters of a thread whose history is rewritten", () => {
  const wsD = toSafeId<"workspace">("00000000-0000-0000-0000-00000000000d");
  const matters = [wsA, wsB, wsC, wsD];

  /** One message, by the matters it names and where it names them. */
  const written = fc.record({
    carrier: fc.constantFrom("answer-scope", "text", "tool-output"),
    names: fc.subarray(matters),
  });
  type Written = {
    carrier: "answer-scope" | "text" | "tool-output";
    names: SafeId<"workspace">[];
  };

  const messageOf = (
    { carrier, names }: Written,
    index: number,
  ): ChatMessage => {
    const message = { id: `message-${index}`, role: "assistant" } as const;
    switch (carrier) {
      case "answer-scope":
        return {
          ...message,
          metadata: {
            refContext: {
              version: 2,
              entities: [],
              refs: [],
              unresolvedInputs: [],
              workspaceScope: names.map((id) =>
                resourceRef({ type: RESOURCE_TYPE.WORKSPACE, id }),
              ),
            },
          },
          parts: [{ type: "text", content: "Eleven documents." }],
        };
      case "text":
        return {
          ...message,
          parts: [
            {
              type: "text",
              content: names
                .map((id) => `[Matter](#stella-workspace=${id})`)
                .join(" and "),
            },
          ],
        };
      case "tool-output":
        return {
          ...message,
          parts: [
            {
              type: "tool-call",
              id: `call-${index}`,
              name: "mcp__test__listMatters",
              arguments: "{}",
              input: {},
              output: { items: names.map((id) => ({ matterRef: id })) },
              state: "complete",
            },
          ],
        };
      default:
        carrier satisfies never;
        return expect.unreachable("Unhandled carrier");
    }
  };

  /**
   * A thread's messages, and a rewrite that replaces one of them and removes
   * every later one. What put a matter on the list is not always a message.
   */
  const rewrite = fc.record({
    earlier: fc.array(written, { maxLength: 4 }),
    held: fc.subarray(matters),
    later: fc.array(written, { maxLength: 4 }),
    own: fc.option(fc.constantFrom(...matters)),
    replaced: written,
    replacement: written,
    usable: fc.subarray(matters),
  });

  const namedIn = (messages: readonly Written[]) =>
    new Set(messages.flatMap(({ names }) => names));

  test("a matter no removed message named stays on the thread's list", async () => {
    await assertProperty(
      "a matter no removed message named stays on the thread's list",
      fc.property(
        rewrite,
        ({ earlier, held, later, own, replaced, replacement, usable }) => {
          const list = reviseThreadDataScope(
            held,
            threadDataScopeRevisionOf({
              after: [...earlier, replacement].map(messageOf),
              before: [...earlier, replaced, ...later].map(messageOf),
              threadWorkspaceId: own,
              usableWorkspaceIds: new Set(usable),
            }),
          );

          const kept = namedIn([...earlier, replacement]);
          const removed = namedIn([replaced, ...later]);
          for (const matter of held) {
            if (!removed.has(matter) || kept.has(matter) || matter === own) {
              expect(list).toContain(matter);
            }
          }
          // Only a matter the member can use is added, and each once.
          const added = list.filter((matter) => !held.includes(matter));
          expect(usable).toEqual(expect.arrayContaining(added));
          expect(new Set(list).size).toBe(list.length);
        },
      ),
    );
  });

  test("an edit removes only matters its removed messages named", async () => {
    await assertProperty(
      "an edit removes only matters its removed messages named",
      fc.property(
        rewrite,
        ({ earlier, later, own, replaced, replacement, usable }) => {
          // A thread whose list holds just what its messages name.
          const before = [...earlier, replaced, ...later];
          const held = [...namedIn(before)];
          const list = reviseThreadDataScope(
            held,
            threadDataScopeRevisionOf({
              after: [...earlier, replacement].map(messageOf),
              before: before.map(messageOf),
              threadWorkspaceId: own,
              usableWorkspaceIds: new Set(usable),
            }),
          );

          const kept = namedIn([...earlier, replacement]);
          expect(list.filter((matter) => held.includes(matter))).toEqual(
            held.filter((matter) => kept.has(matter) || matter === own),
          );
        },
      ),
    );
  });
});

describe("computeAssistantTurnWorkspaceIds", () => {
  // `send-message.ts` snapshots `refRegistry.getObservedWorkspaceIds()`
  // before streaming and diffs it against the post-stream snapshot passed
  // here as `observedWorkspaceIdsAfterStream`. This is the mechanism that
  // widens `chat_threads.data_workspace_ids` when a `spawn_subagents`
  // subagent reads workspace-scoped content and only returns a free-form
  // text summary — no structural `matterRef`/`workspaceId` field or
  // `#stella-*` ref ever reaches the parent's response parts, so the
  // structural scan alone would miss it.

  test("folds in a workspace a subagent registered mid-stream, even with no matching response part", () => {
    const ids = computeAssistantTurnWorkspaceIds({
      responseParts: [
        { type: "text", content: "Done — see the summary above." },
      ],
      workspaceIdsBeforeStream: new Set(),
      observedWorkspaceIdsAfterStream: [wsA],
      accessibleWorkspaceIds: new Set([wsA]),
    });

    expect(ids).toEqual([wsA]);
  });

  test("folds in every workspace an opaque sandbox run could read", () => {
    const ids = computeAssistantTurnWorkspaceIds({
      accessibleWorkspaceIds: new Set([wsA, wsB]),
      opaqueReadWorkspaceIds: [wsA, wsB],
      observedWorkspaceIdsAfterStream: [],
      responseParts: [
        { content: "A summary without structured refs", type: "text" },
      ],
      workspaceIdsBeforeStream: new Set(),
    });

    expect(ids).toEqual([wsA, wsB]);
  });

  test("excludes a workspace that was already registered before the stream started", () => {
    // Prompt-time pins / prior-turn history refs should not re-widen scope
    // on every later turn.
    const ids = computeAssistantTurnWorkspaceIds({
      responseParts: [],
      workspaceIdsBeforeStream: new Set([wsA]),
      observedWorkspaceIdsAfterStream: [wsA],
      accessibleWorkspaceIds: new Set([wsA]),
    });

    expect(ids).toEqual([]);
  });

  test("drops a subagent-registered workspace the caller can no longer access", () => {
    // Guards against a stale/revoked workspace id ever reaching
    // `data_workspace_ids`, mirroring the same accessibleWorkspaceIds
    // intersection `extractIncomingMessageWorkspaceIds` callers apply.
    const ids = computeAssistantTurnWorkspaceIds({
      responseParts: [],
      workspaceIdsBeforeStream: new Set(),
      observedWorkspaceIdsAfterStream: [wsA],
      accessibleWorkspaceIds: new Set(),
    });

    expect(ids).toEqual([]);
  });

  test("unions the structural response scan with the registry delta", () => {
    const ids = computeAssistantTurnWorkspaceIds({
      responseParts: [
        {
          type: "tool-call",
          id: "call_1",
          name: "mcp__test__listMatters",
          arguments: "{}",
          state: "complete",
          output: { items: [{ matterRef: wsB, name: "Matter B" }] },
        },
      ],
      workspaceIdsBeforeStream: new Set(),
      observedWorkspaceIdsAfterStream: [wsA, wsB],
      accessibleWorkspaceIds: new Set([wsA, wsB]),
    });

    expect(ids).toHaveLength(2);
    expect(new Set(ids)).toEqual(new Set([wsA, wsB]));
  });
});

describe("expandThreadDataScope", () => {
  const buildTx = (initialDataWorkspaceIds: SafeId<"workspace">[] = []) => {
    let dataWorkspaceIds = [...initialDataWorkspaceIds];
    const returningMock = mock(async () => [{ dataWorkspaceIds }]);
    const whereUpdateMock = mock(() => ({ returning: returningMock }));
    const setMock = mock(({ dataWorkspaceIds: nextDataWorkspaceIds }) => {
      dataWorkspaceIds = [...nextDataWorkspaceIds];
      return { where: whereUpdateMock };
    });
    const updateMock = mock(() => ({ set: setMock }));
    const forUpdateMock = mock(async () => [{ dataWorkspaceIds }]);
    const limitMock = mock(() => ({ for: forUpdateMock }));
    const whereSelectMock = mock(() => ({ limit: limitMock }));
    const fromMock = mock(() => ({ where: whereSelectMock }));
    const selectMock = mock(() => ({ from: fromMock }));
    const insertMock = mock(() => ({
      values: mock(async () => undefined),
    }));
    const tx = {
      insert: insertMock,
      select: selectMock,
      update: updateMock,
    };
    const { safeDb } = createScopedDbMock(tx);
    const recordAuditEvent = mock(async () => undefined);
    return {
      forUpdateMock,
      recordAuditEvent,
      safeDb,
      setMock,
      updateMock,
    };
  };

  test("locks and returns the persisted scope when no IDs are requested", async () => {
    const { forUpdateMock, safeDb, updateMock, recordAuditEvent } = buildTx([
      wsA,
    ]);
    const result = await expandThreadDataScope({
      newWorkspaceIds: [],
      recordAuditEvent,
      safeDb,
      threadId,
      threadWorkspaceId: null,
    });

    expect(Result.isOk(result)).toBe(true);
    expect(forUpdateMock).toHaveBeenCalledTimes(1);
    expect(updateMock).not.toHaveBeenCalled();
    expect(recordAuditEvent).not.toHaveBeenCalled();
    if (Result.isOk(result)) {
      expect(result.value).toEqual([wsA]);
    }
  });

  test("all new IDs already present → no UPDATE issued", async () => {
    const { safeDb, updateMock, recordAuditEvent } = buildTx([wsA, wsB]);
    const result = await expandThreadDataScope({
      newWorkspaceIds: [wsA, wsB],
      recordAuditEvent,
      safeDb,
      threadId,
      threadWorkspaceId: null,
    });

    expect(Result.isOk(result)).toBe(true);
    expect(updateMock).not.toHaveBeenCalled();
  });

  test("regression: genuinely new workspace IDs trigger UPDATE", async () => {
    const { safeDb, updateMock, setMock, recordAuditEvent } = buildTx([wsA]);
    const result = await expandThreadDataScope({
      newWorkspaceIds: [wsB, wsC],
      recordAuditEvent,
      safeDb,
      threadId,
      threadWorkspaceId: null,
    });

    expect(Result.isOk(result)).toBe(true);
    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(setMock).toHaveBeenCalledTimes(1);
    if (Result.isOk(result)) {
      expect(new Set<SafeId<"workspace">>(result.value)).toEqual(
        new Set([wsA, wsB, wsC]),
      );
    }
  });

  test("uses the locked row for the audit transition, not a caller snapshot", async () => {
    const { safeDb, updateMock, recordAuditEvent } = buildTx([wsA, wsB]);
    const result = await expandThreadDataScope({
      newWorkspaceIds: [wsB, wsC],
      recordAuditEvent,
      safeDb,
      threadId,
      threadWorkspaceId: null,
    });

    expect(Result.isOk(result)).toBe(true);
    expect(updateMock).toHaveBeenCalledTimes(1);
    if (Result.isOk(result)) {
      expect(new Set<SafeId<"workspace">>(result.value)).toEqual(
        new Set([wsA, wsB, wsC]),
      );
    }
    expect(recordAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        changes: {
          dataWorkspaceIds: {
            old: [wsA, wsB],
            new: [wsA, wsB, wsC],
          },
        },
      }),
    );
  });

  test("deduplicates repeated workspace IDs before updating", async () => {
    const { safeDb, recordAuditEvent } = buildTx([wsA]);
    const result = await expandThreadDataScope({
      newWorkspaceIds: [wsB, wsB, wsC],
      recordAuditEvent,
      safeDb,
      threadId,
      threadWorkspaceId: null,
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value).toEqual([wsA, wsB, wsC]);
    }
  });
});
