import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";
import { assertProperty } from "@stll/property-testing";

import { toSafeId } from "@/api/lib/branded-types";
import {
  CHAT_REF_ENCODING,
  CHAT_REF_INPUT_STATE,
  isChatRefContext,
  isChatRefEncoding,
  joinChatRefContexts,
  resolveChatRefInputState,
} from "@/api/lib/chat/ref-token";
import type { ChatRefContext } from "@/api/lib/chat/ref-token";

describe("chat ref encoding validation", () => {
  test("accepts every encoding declared by the source-of-truth map", () => {
    for (const encoding of Object.values(CHAT_REF_ENCODING)) {
      expect(isChatRefEncoding(encoding)).toBe(true);
    }
  });

  test("rejects unknown and non-string persisted values", () => {
    expect(isChatRefEncoding("future-ref-encoding")).toBe(false);
    expect(isChatRefEncoding(null)).toBe(false);
    expect(isChatRefEncoding(42)).toBe(false);
  });

  test("fails fast for an unknown persisted encoding", () => {
    expect(resolveChatRefInputState(undefined)).toBe(
      CHAT_REF_INPUT_STATE.LEGACY_UUID_IDS,
    );
    expect(
      resolveChatRefInputState(CHAT_REF_ENCODING.PERSISTED_RESOURCE_IDS_V1),
    ).toBe(CHAT_REF_INPUT_STATE.PERSISTED_RESOURCE_IDS_V1);
    expect(
      resolveChatRefInputState(CHAT_REF_ENCODING.PERSISTED_RESOURCE_REFS_V2),
    ).toBe(CHAT_REF_INPUT_STATE.PERSISTED_RESOURCE_REFS_V2);
    expect(() => resolveChatRefInputState("future-ref-encoding")).toThrow(
      "Unknown persisted chat ref encoding",
    );
  });

  test("requires explicit unresolved-input state in v2 context", () => {
    expect(
      isChatRefContext({
        version: 1,
        entities: [],
        unresolvedInputs: [
          {
            kind: "matter",
            param: "matter_id",
            ref: "mat_999",
            toolCallId: "tool-1",
          },
        ],
        workspaceScope: [],
      }),
    ).toBe(true);
    expect(isChatRefContext({ version: 1, entities: [] })).toBe(false);
  });

  test("admits a v2 context only when every ref binding names a valid target", () => {
    const context = {
      version: 2,
      entities: [],
      unresolvedInputs: [],
      workspaceScope: [],
    };
    const workspace = {
      type: "workspace",
      id: "01a0df7d-c93a-7105-99f9-c66cf1b14d01",
    };

    expect(
      isChatRefContext({
        ...context,
        refs: [{ kind: "matter", ref: "mat_1", workspace }],
      }),
    ).toBe(true);
    expect(isChatRefContext(context)).toBe(false);
    expect(
      isChatRefContext({
        ...context,
        refs: [{ kind: "entity", ref: "ent_1", workspace }],
      }),
    ).toBe(false);
    expect(
      isChatRefContext({
        ...context,
        refs: [{ kind: "source", ref: "src_1", href: "#stella-source=bogus" }],
      }),
    ).toBe(false);
  });
});

describe("the ref context of an answer several runs wrote", () => {
  const matters = [
    "01a0df7d-c93a-7105-99f9-c66cf1b14d01",
    "01a0df7d-c93a-7105-99f9-c66cf1b14d02",
    "01a0df7d-c93a-7105-99f9-c66cf1b14d03",
    "01a0df7d-c93a-7105-99f9-c66cf1b14d04",
  ].map((id) =>
    resourceRef({
      type: RESOURCE_TYPE.WORKSPACE,
      id: toSafeId<"workspace">(id),
    }),
  );

  /** The matters a run read; undefined when it stored no context. */
  const read = fc.option(fc.subarray(matters), { nil: undefined });
  /** One run: what it read, and whether it wrote the stored parts. */
  const run = fc.record({ producedParts: fc.boolean(), read });

  const contextOf = (
    index: number,
    workspaceScope: ChatRefContext["workspaceScope"] | undefined,
  ): ChatRefContext | undefined =>
    workspaceScope === undefined
      ? undefined
      : {
          version: 2,
          entities: [],
          refs: matters.slice(0, 1).map((workspace) => ({
            kind: "matter",
            ref: `mat_${index}`,
            workspace,
          })),
          unresolvedInputs: [
            {
              kind: "matter",
              param: "matter_id",
              ref: `mat_${index}`,
              toolCallId: `call-${index}`,
            },
          ],
          workspaceScope,
        };

  test("a continued answer names each matter its runs read once", async () => {
    await assertProperty(
      "a continued answer names each matter its runs read once",
      fc.property(read, fc.array(run, { maxLength: 5 }), (first, later) => {
        let ofParts = contextOf(0, first);
        let stored = ofParts;
        for (const [index, { producedParts, read: scope }] of later.entries()) {
          const own = contextOf(index + 1, scope);
          stored = producedParts
            ? joinChatRefContexts({ ofParts: own, other: stored })
            : joinChatRefContexts({ ofParts: stored, other: own });
          ofParts = producedParts ? own : ofParts;
        }

        const scopes = [first, ...later.map((entry) => entry.read)].flatMap(
          (scope) => (scope === undefined ? [] : [scope]),
        );
        if (scopes.length === 0) {
          expect(stored).toBeUndefined();
          return;
        }
        expect(stored?.workspaceScope.map(({ id }) => id).toSorted()).toEqual(
          [...new Set(scopes.flat().map(({ id }) => id))].toSorted(),
        );
        // What says how to read the stored parts came with those parts;
        // parts that came without it claim no refs.
        expect({ ...stored, workspaceScope: [] }).toEqual({
          ...(ofParts ?? { version: 1, entities: [], unresolvedInputs: [] }),
          workspaceScope: [],
        });
        expect(isChatRefContext(stored)).toBe(true);
      }),
    );
  });
});
