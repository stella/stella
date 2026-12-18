import { toolDefinition } from "@tanstack/ai";
import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { isPublicLawReadName } from "@/api/handlers/chat/tools/corpus-scope";
import { READ_TOOL_REF_FIELD_MAP } from "@/api/handlers/chat/tools/registry-adapter/ref-field-map";
import type { RegistryReadToolName } from "@/api/handlers/chat/tools/registry-adapter/ref-field-map";
import {
  applyChatToolPolicy,
  CHAT_TOOL_POLICY_KIND,
} from "@/api/handlers/chat/tools/tool-policy";
import { toSafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";

import {
  holdReadToSubagentDocuments,
  holdToolsToSubagentDocuments,
  SUBAGENT_ALL_DOCUMENTS,
  SUBAGENT_SINGLE_DOCUMENT_READS,
} from "./subagent-document-scope";
import type { SubagentDocumentScope } from "./subagent-document-scope";

const MATTER = toSafeId<"workspace">("3d7a1c52-8e94-4b6f-a0d3-5c9e2f7b1a84");
const LISTED = toSafeId<"entity">("b2c4e6f8-1a3d-4c5e-9f70-2b4d6f8a0c13");
const UNLISTED = toSafeId<"entity">("e9a7c5b3-2d4f-4e6a-8c1b-3d5f7a9c1e24");

const LISTED_SCOPE = {
  type: "listed",
  documents: [{ entityId: LISTED, workspaceId: MATTER }],
} as const satisfies SubagentDocumentScope;

const READ_TOOL_NAMES = Object.keys(READ_TOOL_REF_FIELD_MAP).filter(
  (name): name is RegistryReadToolName =>
    Object.hasOwn(READ_TOOL_REF_FIELD_MAP, name),
);

/** The reads a listed scope admits: one document by id, and nothing more. */
const readsExactlyOneDocument = (toolName: RegistryReadToolName) =>
  SUBAGENT_SINGLE_DOCUMENT_READS.some((name) => name === toolName);

describe("a document-scoped subagent reads only its documents", () => {
  test("every read tool passes or is refused by what it reads", () => {
    assertProperty(
      "subagent document scope: a tenant read passes only for a listed document",
      fc.property(
        fc.constantFrom(...READ_TOOL_NAMES),
        fc.constantFrom(LISTED, UNLISTED, undefined),
        (toolName, documentId) => {
          const held = holdReadToSubagentDocuments({
            toolName,
            args: documentId === undefined ? {} : { document_id: documentId },
            scope: LISTED_SCOPE,
            refRegistry: createChatRefRegistry(),
          });
          const admitted =
            isPublicLawReadName(toolName) ||
            (readsExactlyOneDocument(toolName) && documentId === LISTED);
          expect(Result.isOk(held)).toBe(admitted);
        },
      ),
    );
  });

  test("every admitted read takes the document's ref and no other", () => {
    for (const toolName of SUBAGENT_SINGLE_DOCUMENT_READS) {
      expect(READ_TOOL_REF_FIELD_MAP[toolName].inputRefs).toEqual([
        { kind: "entity", param: "document_id" },
      ]);
    }
  });

  test("a read of the document plus an organisation template is refused", () => {
    // Its only chat ref is the document; the template id passes as a handle.
    const held = holdReadToSubagentDocuments({
      toolName: "reformat_into_template_download",
      args: { document_id: LISTED, template_id: UNLISTED },
      scope: LISTED_SCOPE,
      refRegistry: createChatRefRegistry(),
    });

    expect(Result.isError(held)).toBe(true);
  });

  test("the classifier covers the reads that matter", () => {
    // Guards the property above against a vacuous classification.
    expect(readsExactlyOneDocument("read_document")).toBe(true);
    expect(readsExactlyOneDocument("reformat_into_template_download")).toBe(
      false,
    );
    expect(readsExactlyOneDocument("list_documents")).toBe(false);
    expect(readsExactlyOneDocument("list_time_entries")).toBe(false);
    expect(isPublicLawReadName("search_case_law")).toBe(true);
    expect(isPublicLawReadName("read_guidance")).toBe(true);
    expect(isPublicLawReadName("search_across_matters")).toBe(false);
  });

  test("a scope that lost every document refuses every tenant read and says so", () => {
    const held = holdReadToSubagentDocuments({
      toolName: "read_document",
      args: { document_id: LISTED },
      scope: { type: "listed", documents: [] },
      refRegistry: createChatRefRegistry(),
    });

    expect(Result.isError(held) ? held.error.message : "").toContain(
      "no matter documents",
    );
  });

  test("an unscoped subagent reads what its member can", () => {
    for (const toolName of READ_TOOL_NAMES) {
      const held = holdReadToSubagentDocuments({
        toolName,
        args: { document_id: UNLISTED },
        scope: SUBAGENT_ALL_DOCUMENTS,
        refRegistry: createChatRefRegistry(),
      });
      expect(Result.isOk(held)).toBe(true);
    }
  });
});

const toolNamed = (name: string) =>
  toolDefinition({ name, description: name }).server(() => "ok");

describe("a document-scoped subagent's tool set", () => {
  const tools = {
    execute_typescript: applyChatToolPolicy(
      toolNamed("execute_typescript"),
      CHAT_TOOL_POLICY_KIND.internal,
    ),
    discover_tools: applyChatToolPolicy(
      toolNamed("discover_tools"),
      CHAT_TOOL_POLICY_KIND.internal,
    ),
    // A direct read would bypass the script read gate.
    web_search: applyChatToolPolicy(
      toolNamed("web_search"),
      CHAT_TOOL_POLICY_KIND.internal,
    ),
    // A write proposal never runs inside the subagent.
    save_matter: applyChatToolPolicy(
      toolNamed("save_matter"),
      CHAT_TOOL_POLICY_KIND.mutation,
    ),
  };

  test("keeps the gated script tools and write proposals only", () => {
    expect(
      Object.keys(holdToolsToSubagentDocuments(tools, LISTED_SCOPE)).toSorted(),
    ).toEqual(["discover_tools", "execute_typescript", "save_matter"]);
  });

  test("leaves an unscoped set as it is", () => {
    expect(holdToolsToSubagentDocuments(tools, SUBAGENT_ALL_DOCUMENTS)).toBe(
      tools,
    );
  });
});
