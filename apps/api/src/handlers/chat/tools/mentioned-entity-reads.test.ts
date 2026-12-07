import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { normalizeUnicode } from "@stll/text-normalize";

import type { ScopedDb } from "@/api/db/safe-db";
import type { MentionedEntity } from "@/api/handlers/chat/mentioned-entities";
import { resolveToolWorkspaceIds } from "@/api/handlers/chat/tools/authorized-workspace-ids";
import { buildMcpContextFromChat } from "@/api/handlers/chat/tools/registry-adapter/mcp-chat-context";
import { runRegistryReadTool } from "@/api/handlers/chat/tools/registry-adapter/run-registry-tool";
import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { McpToolHandler } from "@/api/mcp/tool-types";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";

import {
  type EntityNameLookup,
  holdReadToMentionedEntities,
} from "./mentioned-entity-reads";

// The matter the person linked from, and another matter of theirs holding a
// file of the same name.
const LINKED_MATTER = toSafeId<"workspace">(
  "5b0e7c1a-3f52-4d8e-9a61-0c2f4e8b7d13",
);
const OTHER_MATTER = toSafeId<"workspace">(
  "8d4a2f60-91c7-4b3e-a5d8-6e1f0b9c2a47",
);
const LINKED_LOAN = toSafeId<"entity">("c3f19e2b-7a84-4d05-b6e2-91d7a0f43c58");
const OTHER_LOAN = toSafeId<"entity">("6f2a9d84-1b37-4e6c-9a05-3c8e7b1d4f92");
const UNRELATED = toSafeId<"entity">("a17c4e95-2d68-4b1f-8e30-5f9b6c2d7e14");

const LOAN_NAME = "Smlouva o úvěru – refinancování.docx";

type StoredDocument = {
  workspaceId: SafeId<"workspace">;
  name: string;
  text: string;
};

const DOCUMENTS = new Map<string, StoredDocument>([
  [
    LINKED_LOAN,
    {
      workspaceId: LINKED_MATTER,
      name: LOAN_NAME,
      text: "Čl. 1 Úvěr ve výši 12 500 000 Kč",
    },
  ],
  [
    OTHER_LOAN,
    {
      workspaceId: OTHER_MATTER,
      name: LOAN_NAME,
      text: "Čl. 1 Úvěr ve výši 3 200 000 Kč",
    },
  ],
  [
    UNRELATED,
    {
      workspaceId: OTHER_MATTER,
      name: "Term sheet – úvěrový rámec.docx",
      text: "Splatnost 60 měsíců",
    },
  ],
]);

const LINKED: MentionedEntity = {
  entityId: LINKED_LOAN,
  workspaceId: LINKED_MATTER,
  kind: "document",
  name: LOAN_NAME,
};

type RecordingLookup = { lookup: EntityNameLookup; asked: string[] };

const recordingLookup = (): RecordingLookup => {
  const asked: string[] = [];
  return {
    asked,
    lookup: async (entityId) => {
      asked.push(entityId);
      return Result.ok(DOCUMENTS.get(entityId)?.name ?? null);
    },
  };
};

describe("holdReadToMentionedEntities", () => {
  test("refuses a same-named document from another matter and names the linked one", async () => {
    const refRegistry = createChatRefRegistry();
    const linkedRef = refRegistry.toEntityRef(LINKED);
    const { lookup } = recordingLookup();

    const held = await holdReadToMentionedEntities({
      toolName: "read_content_across_matters",
      args: { document_id: OTHER_LOAN },
      mentionedEntities: [LINKED],
      refRegistry,
      entityNameOf: lookup,
    });

    expect(Result.isError(held)).toBe(true);
    if (Result.isOk(held)) {
      return;
    }
    expect(held.error.kind).toBe("invalid-input");
    expect(held.error.message).toContain(`Read ${linkedRef} by passing it`);
  });

  test.each([
    ["the linked document itself", LINKED_LOAN, []],
    ["a document with another name", UNRELATED, [UNRELATED]],
  ])("admits %s", async (_name, entityId, expectedLookups) => {
    const { lookup, asked } = recordingLookup();

    const held = await holdReadToMentionedEntities({
      toolName: "read_content_across_matters",
      args: { document_id: entityId },
      mentionedEntities: [LINKED],
      refRegistry: createChatRefRegistry(),
      entityNameOf: lookup,
    });

    expect(held.unwrap()).toEqual({ document_id: entityId });
    expect(asked).toEqual(expectedLookups);
  });

  test("holds every single-document read, and costs nothing without links", async () => {
    const withoutLinks = recordingLookup();
    expect(
      (
        await holdReadToMentionedEntities({
          toolName: "read_content_across_matters",
          args: { document_id: OTHER_LOAN },
          mentionedEntities: [],
          refRegistry: createChatRefRegistry(),
          entityNameOf: withoutLinks.lookup,
        })
      ).unwrap(),
    ).toEqual({ document_id: OTHER_LOAN });
    expect(withoutLinks.asked).toEqual([]);

    // read_document names its document by `document_id` too.
    const metadataRead = await holdReadToMentionedEntities({
      toolName: "read_document",
      args: { document_id: OTHER_LOAN },
      mentionedEntities: [LINKED],
      refRegistry: createChatRefRegistry(),
      entityNameOf: recordingLookup().lookup,
    });
    expect(Result.isError(metadataRead)).toBe(true);
  });

  test("a failed name check is a retryable refusal, never an admitted read", async () => {
    const held = await holdReadToMentionedEntities({
      toolName: "read_content_across_matters",
      args: { document_id: OTHER_LOAN },
      mentionedEntities: [LINKED],
      refRegistry: createChatRefRegistry(),
      entityNameOf: async () =>
        Result.err(new DatabaseError({ message: "connection reset" })),
    });

    expect(Result.isError(held)).toBe(true);
    if (Result.isError(held)) {
      expect(held.error.kind).toBe("transient");
    }
  });

  test("names that differ only in case, spacing or Unicode form are the same name", async () => {
    // Spellings a file name keeps across uploads; each must still be refused.
    const variantArbitrary = fc
      .record({
        upper: fc.boolean(),
        padded: fc.boolean(),
        doubledSpace: fc.boolean(),
        decomposed: fc.boolean(),
      })
      .map(({ upper, padded, doubledSpace, decomposed }) => {
        let name = LOAN_NAME;
        name = upper ? name.toUpperCase() : name;
        name = doubledSpace ? name.replaceAll(" ", "  ") : name;
        name = decomposed ? normalizeUnicode(name, "NFD") : name;
        return padded ? ` ${name}\t` : name;
      });

    await assertProperty(
      "names that differ only in case, spacing or Unicode form are the same name",
      fc.asyncProperty(variantArbitrary, async (otherName) => {
        const held = await holdReadToMentionedEntities({
          toolName: "read_content_across_matters",
          args: { document_id: OTHER_LOAN },
          mentionedEntities: [LINKED],
          refRegistry: createChatRefRegistry(),
          entityNameOf: async () => Result.ok(otherName),
        });
        expect(Result.isError(held)).toBe(true);
      }),
    );
  });
});

/** A scopedDb no read in this file reaches: the handler and lookup are fakes. */
const unusedScopedDb = asTestRaw<ScopedDb>(async () =>
  panic("unexpected database read"),
);

const readContext = () =>
  authorizedMcpContextForTest(
    buildMcpContextFromChat({
      memberRole: sessionMemberRole("owner"),
      organizationId: toSafeId<"organization">("org_1"),
      safeDb: toSafeDbMock(unusedScopedDb),
      scopedDb: unusedScopedDb,
      toolWorkspaceIds: resolveToolWorkspaceIds({
        accessibleWorkspaceIds: [LINKED_MATTER, OTHER_MATTER],
        pinnedIds: [],
      }),
      workspaceStatusById: new Map([
        [LINKED_MATTER, "active" as const],
        [OTHER_MATTER, "active" as const],
      ]),
      userId: toSafeId<"user">("user_1"),
      userEmail: "standard@example.test",
    }),
  );

describe("a chat read of a linked document", () => {
  test("never returns the same-named document from another matter", async () => {
    const refRegistry = createChatRefRegistry();
    // The ref the user's link hydrated to, and the ref a name search would
    // have handed the model for the other matter's file.
    const linkedRef = refRegistry.toEntityRef(LINKED);
    const searchHitRef = refRegistry.toEntityRef({
      entityId: OTHER_LOAN,
      workspaceId: OTHER_MATTER,
    });
    const handled: unknown[] = [];
    const handler: McpToolHandler = ({ args: { document_id: entityId } }) => {
      handled.push(entityId);
      const document =
        (typeof entityId === "string" ? DOCUMENTS.get(entityId) : undefined) ??
        panic("the fake store holds every document a read reaches");
      return {
        status: "success",
        data: {
          documentId: entityId,
          matterId: document.workspaceId,
          kind: "document",
          name: document.name,
          text: document.text,
          charCount: document.text.length,
          truncated: false,
          nextCursor: null,
        },
      };
    };
    const read = async (ref: string) =>
      await runRegistryReadTool({
        toolName: "read_content_across_matters",
        args: { document_id: ref },
        context: readContext(),
        refRegistry,
        handler,
        scopeArgs: async (args) =>
          await holdReadToMentionedEntities({
            toolName: "read_content_across_matters",
            args,
            mentionedEntities: [LINKED],
            refRegistry,
            entityNameOf: recordingLookup().lookup,
          }),
      });

    const viaSearchHit = await read(searchHitRef);
    expect(Result.isError(viaSearchHit)).toBe(true);
    expect(JSON.stringify(viaSearchHit)).not.toContain("3 200 000");

    const viaMention = await read(linkedRef);
    expect(viaMention.unwrap()).toMatchObject({
      documentId: linkedRef,
      text: "Čl. 1 Úvěr ve výši 12 500 000 Kč",
    });
    // The other matter's file never reached the read.
    expect(handled).toEqual([LINKED_LOAN]);
  });
});
