import { expect, test } from "bun:test";

import { TOGGLEABLE_NATIVE_TOOL_BACKEND_SLUGS } from "@stll/catalogue";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import { STEP_ORGANIZATION_SWITCH } from "@/api/handlers/chat/tool-grants/organization-switches";
import { resolveToolWorkspaceIds } from "@/api/handlers/chat/tools/authorized-workspace-ids";
import { getChatTools } from "@/api/handlers/chat/tools/chat-tools";
import { PAST_CHAT_SCOPE_TYPE } from "@/api/handlers/chat/tools/past-chat-tools";
import { toSafeId } from "@/api/lib/branded-types";
import { BUSINESS_REGISTRY_DISPATCH } from "@/api/lib/business-registries/dispatch";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { createChatToolDefectMemo } from "@/api/lib/chat/tool-defect-memo";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { ResolvedWebSearchProviders } from "@/api/lib/web-search/select-provider";

const workspaceId = toSafeId<"workspace">(
  "33333333-3333-4333-8333-333333333333",
);
const neverRuns = async () => {
  throw new Error("This test only constructs tool sets.");
};
const unusedSafeDb: SafeDb = neverRuns;
const unusedScopedDb: ScopedDb = neverRuns;
const WEB_SEARCH_PROVIDERS: ResolvedWebSearchProviders = {
  webSearchProvider: { name: "tavily", search: neverRuns },
  urlFetcher: { name: "jina", fetch: neverRuns },
};

/** The steps a turn is given while these built-in tools are off. */
const stepsWithout = (disabledNativeToolSlugs: readonly string[]) =>
  new Set(
    Object.entries(
      getChatTools({
        activeSkillContext: null,
        disabledNativeToolSlugs,
        docxSuggestionSurface: "file-overlay",
        editApplyMode: "manual",
        hasActiveDocxEditClient: true,
        hasActiveDocxFileClient: true,
        memberRole: sessionMemberRole("owner"),
        memoryEnabled: false,
        organizationId: toSafeId<"organization">(
          "11111111-1111-4111-8111-111111111111",
        ),
        orgAIConfig: null,
        managedAIResidency: "eu",
        pinServerValidatedWorkspaceId: () => true,
        refRegistry: createChatRefRegistry(),
        registryDispatch: BUSINESS_REGISTRY_DISPATCH,
        requestWorkspaceId: workspaceId,
        resolveMemorySourceWorkspaceIds: () => [],
        safeDb: unusedSafeDb,
        scopedDb: unusedScopedDb,
        thirdPartyBoundary: { type: "raw" },
        threadId: toSafeId<"chatThread">(
          "55555555-5555-4555-8555-555555555555",
        ),
        toolDefectMemo: createChatToolDefectMemo(),
        downloadSource: { kind: "background", reason: "test" },
        toolWorkspaceIds: resolveToolWorkspaceIds({
          pinnedIds: [],
          accessibleWorkspaceIds: [workspaceId],
        }),
        userId: toSafeId<"user">("22222222-2222-4222-8222-222222222222"),
        userEmail: "standard@example.test",
        webSearchEnabled: true,
        webSearchProviders: WEB_SEARCH_PROVIDERS,
        workspaceId,
        workspaceStatusById: new Map([[workspaceId, "active"]]),
        pastChatScope: { type: PAST_CHAT_SCOPE_TYPE.allChats },
      }),
    ).flatMap(([name, tool]) => (tool === undefined ? [] : [name])),
  );

test("each setting takes away exactly the steps the list marks with it", () => {
  const all = stepsWithout([]);
  const grantable = Object.entries(STEP_ORGANIZATION_SWITCH);
  // The steps the settings below are not tried on: the calendar has its own
  // setting, and the others need more than this turn is given.
  expect(
    grantable.flatMap(([name]) => (all.has(name) ? [] : [name])).toSorted(),
  ).toEqual([
    "calendar_free_busy",
    "calendar_list_events",
    "create-current-skill-resource",
    "create_matter_document",
    "save_skill_package",
    "search-all-past-chats",
    "update-current-skill-body",
    "update-current-skill-resource",
  ]);
  for (const slug of TOGGLEABLE_NATIVE_TOOL_BACKEND_SLUGS) {
    const left = stepsWithout([slug]);
    const taken = grantable.flatMap(([name]) =>
      all.has(name) && !left.has(name) ? [name] : [],
    );
    const marked = grantable.flatMap(([name, decides]) =>
      decides?.type === "native-tool" && decides.slug === slug ? [name] : [],
    );
    expect({ slug, taken: taken.toSorted() }).toEqual({
      slug,
      taken: marked.toSorted(),
    });
  }
  // The register search goes on with the registers no setting turns off.
  expect(
    stepsWithout(TOGGLEABLE_NATIVE_TOOL_BACKEND_SLUGS).has(
      "business_registry_lookup",
    ),
  ).toBe(true);
});
