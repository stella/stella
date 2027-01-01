import { type ReactElement, type ReactNode, useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import {
  MARKDOWN_MIME_TYPE,
  PDF_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import type { OrganizationAIAvailability } from "@stll/api-contract/organization-ai-availability";
import { ZipArchive } from "@stll/docx-core/zip";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { SKILL_ICONS } from "@stll/ui/skill-icon";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";
import type { WebApiRoutes } from "@/lib/api-contract";
import type { SkillEditorTab } from "@/lib/knowledge/skill-view.logic";
import { observeDownloads } from "@/testing/browser-download.test-fixtures";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.defineProperties(document, {
  execCommand: { value: () => false, configurable: true, writable: true },
  queryCommandEnabled: {
    value: () => false,
    configurable: true,
    writable: true,
  },
  queryCommandSupported: {
    value: () => false,
    configurable: true,
    writable: true,
  },
  queryCommandState: { value: () => false, configurable: true, writable: true },
  queryCommandValue: { value: () => "", configurable: true, writable: true },
});
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const { useImperativeHandle } = await import("react");
const { contentDir } = await import("@stll/ui/use-content-dir");
const { useMountEffect } = await import("@stll/ui/effects");
const { stellaToast } = await import("@stll/ui/toast");
const { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } =
  await import("@testing-library/react");
const { notifyManager, QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AIAvailabilityProvider } = await import("@/components/require-ai-key");
const { aiAvailabilityOptions } =
  await import("@/lib/organization/ai-config-queries");
const { captureSessionQueryOwner } =
  await import("@/lib/account/auth-query-owner");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { createRealtimeRefreshScheduler } =
  await import("@/lib/workspaces/realtime-refresh");
const { openWorkNow } = await import("@/hooks/open-work");
const { roleOptions } = await import("@/lib/auth-queries");
const {
  knowledgeKeys,
  skillDetailOptions,
  skillMonitorOptions,
  skillProposalsOptions,
  skillRevisionsOptions,
} = await import("@/lib/knowledge/queries");
const { skillBlindTestsOptions } =
  await import("@/lib/knowledge/skill-blind-test-queries");
const { skillCitationCheckOptions } =
  await import("@/lib/knowledge/skill-build-queries");
const { organizationGroupsOptions, organizationOptions } =
  await import("@/lib/organization/queries");
const { sharingOptions, skillAccessOptions } =
  await import("@/lib/knowledge/skill-access");
const { toSafeId } = await import("@/lib/safe-id");
const { workspacesNavigationOptions } =
  await import("@/lib/workspaces/queries");
const markdown = await import("@stll/markdown-editor");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { SkillResourcePanel } =
  await import("@/components/inspector/skill-resource-panel");
const { ChromeHeaderActionsSlot } = await import("@/lib/chrome-header-actions");
const { SkillBreadcrumb } =
  await import("@/components/breadcrumbs/skill-breadcrumb");
const { hasUnsavedWork } = await import("@/hooks/unsaved-work-registry");
const { useSkillText } =
  await import("@/components/inspector/skill-history/use-skill-text");
const { SkillEditor } = await import("./skill-editor");
const { createSkillFileInstructions, followSkill, useFileInstruction } =
  await import("./skill-file-instructions");
const { withMovedFiles } =
  await import("@/components/inspector/skill-history/skill-moved-files.logic");
const { MemberSkillEditorPage } =
  await import("@/routes/knowledge/-member/member-skill-editor-page");
const { Route: skillRoute } =
  await import("@/routes/knowledge/tools_.skills.$skillId");

const SKILL_ID = "019a0000-0000-7000-8000-000000000101";
const OTHER_SKILL_ID = "019a0000-0000-7000-8000-000000000199";
const user = {
  activeOrganizationId: "organization",
  email: "member@example.test",
  id: "user",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

type SkillDetail = WebApiRoutes["skills"][":skillId"]["get"]["response"][200];

type ProposalDetail =
  WebApiRoutes["skills"][":skillId"]["proposals"][":proposalId"]["get"]["response"][200];

type Invocation = SkillDetail["invocation"];

const BOUND_MATTER_ID = toSafeId<"workspace">(
  "00000000-0000-7000-8000-0000000000a1",
);

const UNUSED_SKILL = {
  avgDailyActiveUsers: 0,
  chatReads: 0,
  contextFiles: [],
  contextReads: 0,
  dailyTrend: [],
  errorReads: 0,
  instructionsReads: 0,
  mcpReads: 0,
  totalReads: 0,
  totalUses: 0,
  truncated: false,
  uniqueUsers: 0,
  windowDays: 30,
  windowEnd: "2026-01-30",
  windowStart: "2026-01-01",
} satisfies WebApiRoutes["skills"][":skillId"]["monitor"]["get"]["response"][200];

type Binding = Pick<SkillDetail, "boundClientId" | "boundWorkspaceId">;

const UNBOUND: Binding = { boundClientId: null, boundWorkspaceId: null };

const skillDetail = (
  ownerUserId: string,
  invocation: Invocation,
  binding: Binding = UNBOUND,
) =>
  ({
    id: toSafeId<"agentSkill">(SKILL_ID),
    scope: "private",
    origin: "authored",
    userId: ownerUserId,
    citesLaw: false,
    lawSuggestionWaitsUntil: null,
    editAccess: ownerUserId === user.id ? "content" : "none",
    slug: "clause-review",
    name: "Clause review",
    description: "Checks clauses against the house rules.",
    version: null,
    license: null,
    compatibility: null,
    sourceUrl: null,
    contentHash: "hash",
    publication: "published",
    draft: null,
    enabled: true,
    icon: "cap",
    invocation,
    ...binding,
    body: "Instructions",
    command: null,
    copyVersion: "copy-1",
    updatedAt: "2026-01-01T00:00:00.000Z",
    updatedBy: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    resources: [],
  }) satisfies SkillDetail;

/** The skill after a write to its text. */
const written = (skill: SkillDetail): SkillDetail => ({
  ...skill,
  copyVersion: `copy-${String(Number(skill.copyVersion.slice("copy-".length)) + 1)}`,
  updatedAt: new Date(Date.parse(skill.updatedAt) + 1000).toISOString(),
});

/** What the skill's history answers with; null for any other address. */
const historyAnswer = (
  pathname: string,
  proposal: ProposalDetail | undefined,
) => {
  const base = `/v1/skills/${SKILL_ID}`;
  if (
    [`${base}/revisions`, `${base}/comments`, `${base}/proposals`].includes(
      pathname,
    )
  ) {
    return Response.json({ items: [], nextCursor: null });
  }
  return proposal !== undefined &&
    pathname === `${base}/proposals/${proposal.id}`
    ? Response.json(proposal)
    : null;
};

/** The instructions a save stores: the ones sent, or a proposal's. */
const instructionsIn = (patch: unknown, proposal?: ProposalDetail) => {
  if (
    proposal !== undefined &&
    typeof patch === "object" &&
    patch !== null &&
    "proposal" in patch
  ) {
    return { body: proposal.body };
  }
  return typeof patch === "object" &&
    patch !== null &&
    "body" in patch &&
    typeof patch.body === "string"
    ? { body: patch.body }
    : {};
};

const textIn = (body: unknown, field: string) => {
  const value: unknown =
    typeof body === "object" && body !== null
      ? Object.entries(body).find(([name]) => name === field)?.[1]
      : undefined;
  return typeof value === "string" ? value : undefined;
};

type PatchRequest = { method: string; pathname: string; body: unknown };

const AI_AVAILABLE: OrganizationAIAvailability = {
  available: true,
  instanceProvisioned: true,
  orgConfigured: false,
  unavailableReason: null,
  providerConfiguration: "allowed",
  deferredServiceTierAvailable: false,
  mockAnswers: false,
  computer: { status: "none" },
  computerActionKinds: [],
};

const clients: InstanceType<typeof QueryClient>[] = [];
const spies: { mockRestore: () => void }[] = [];

afterEach(async () => {
  // Spies created in a test stay attached if it fails before restoring them.
  mock.restore();
  await act(async () => {
    for (const owner of textOwners) {
      owner.discard();
    }
    textOwners.clear();
    await waitFor(() => {
      expect(
        clients.every(
          (client) => client.isMutating() === 0 && client.isFetching() === 0,
        ),
      ).toBe(true);
    });
    cleanup();
    useInspectorTabsStore.getState().closeAll();
  });
  for (const client of clients.splice(0)) {
    client.clear();
  }
  for (const spy of spies.splice(0)) {
    spy.mockRestore();
  }
});
afterAll(async () => await unregisterDomEnvironment());

const resource = {
  id: toSafeId<"agentSkillResource">("019a0000-0000-7000-8000-000000000102"),
  path: "references/metody/příloha.md",
  content: "old",
  sizeBytes: 3,
};
const second = {
  ...resource,
  id: toSafeId<"agentSkillResource">("019a0000-0000-7000-8000-000000000103"),
  path: "references/pravidla.md",
};
const SAVED_AT = "2026-01-01T00:00:00.000Z";
const reviewBase = "copy-1";
const moved = "references/notice.md";
const reviewed = [
  {
    path: resource.path,
    to: moved,
    content: "Merged notes",
    expectedCopyVersion: reviewBase,
  },
  {
    path: "references/other.md",
    to: null,
    content: null,
    expectedCopyVersion: reviewBase,
  },
  {
    path: "SKILL.md",
    to: "SKILL.md",
    content: "See [notes](references/notice.md)",
    expectedCopyVersion: reviewBase,
  },
];
type MountOptions = {
  scope?: SkillDetail["scope"];
  /** Whether the text is opened, as most of these tests work in it. */
  opensText?: boolean;
  resourcePanel?: boolean;
  /** A side panel with one of the skill's files, beside its page. */
  panelBeside?: boolean;
  /** The text of the tab in the side panel. */
  tabContent?: string;
  withFile?: boolean;
  withPair?: boolean;
  withOriginal?: boolean;

  /** Owner of the private skill; another user cannot edit it. */
  ownerUserId?: string;
  /** HTTP status the PATCH answers with. */
  patchStatus?: number;
  /** What a refused PATCH with status 409 is about. */
  patchConflict?: "command" | "version";
  holdDescription?: Promise<undefined>;
  holdDetailRead?: Promise<undefined>;
  refuseShare?: boolean;
  previewShare?: () => Promise<Response>;
  accessList?: () => Promise<Response>;
  descriptionResponse?: "lost";
  resourceConflict?: boolean;
  /** HTTP status a request for a rewrite answers with. */
  rewriteStatus?: number;
  /** SKILL.md as a move saves it, with the links rewritten. */
  movedBody?: string;
  holdTakeOver?: Promise<undefined>;
  holdDelete?: Promise<undefined>;
  holdChanges?: Promise<undefined>;
  holdMove?: Promise<undefined>;
  body?: string;
  /** What the skill is bound to. */
  binding?: Binding;
  aiAvailability?: OrganizationAIAvailability;
  publication?: SkillDetail["publication"];
  /** Unpublished changes, and the instructions they hold. */
  changes?: SkillDetail["draft"];
  draftBody?: string;
  /** The files everybody gets, where the draft has others. */
  publishedFiles?: SkillDetail["resources"];
  /** A change proposal of the skill, by its id at any address. */
  proposal?: ProposalDetail;
  /** Opens the page at its address instead of the editor alone. */
  history?: ReturnType<typeof router.createMemoryHistory>;
  /** What the page beside the skill waits for before it opens. */
  nextPage?: Promise<undefined> | undefined;
  /** What the skill's own address waits for; filled once the page stands. */
  ownPage?: { waitsFor?: Promise<undefined> } | undefined;
};

const textOwners = new Set<ReturnType<typeof useSkillText>["owner"]>();

/** Unsaved text outlives the page, so each test gives up what it leaves. */
const TextOwner = () => {
  const { owner } = useSkillText(SKILL_ID);
  useMountEffect(() => {
    textOwners.add(owner);
  });
  return null;
};

/** The page, until the test closes it. */
const Closable = ({
  children,
  closer,
}: {
  children: ReactElement;
  closer: { current: (() => void) | null };
}) => {
  const [open, setOpen] = useState(true);
  useImperativeHandle(closer, () => () => setOpen(false));
  return open ? children : null;
};

/** The panel stands in the app, whose router guards its unsaved text. */
const InRouter = ({ children }: { children: ReactNode }) => {
  const [app] = useState(() =>
    router.createRouter({
      history: router.createMemoryHistory(),
      routeTree: router.createRootRoute(),
    }),
  );
  return (
    <router.RouterContextProvider router={app}>
      {children}
    </router.RouterContextProvider>
  );
};

const ELSEWHERE = "/knowledge/tools_/other";
const NEXT_PAGE = "The next page";
const NEXT_PAGE_FAILED = "The next page did not open";

/** The skill's page behind its own address, search included. */
const SkillAt = ({
  history,
  nextPage,
  ownPage,
}: Pick<Required<MountOptions>, "history"> &
  Pick<MountOptions, "nextPage" | "ownPage">) => {
  const [app] = useState(() => {
    const root = router.createRootRoute();
    const page = router.createRoute({
      beforeLoad: async () => {
        await ownPage?.waitsFor;
      },
      component: () => (
        <>
          <nav>
            <SkillBreadcrumb />
          </nav>
          <MemberSkillEditorPage
            organizationId={user.activeOrganizationId}
            skillId={SKILL_ID}
          />
        </>
      ),
      getParentRoute: () => root,
      path: "/knowledge/tools_/skills/$skillId",
      validateSearch: skillRoute.options.validateSearch,
    });
    const next = router.createRoute({
      component: () => <p>{NEXT_PAGE}</p>,
      errorComponent: () => <p>{NEXT_PAGE_FAILED}</p>,
      getParentRoute: () => root,
      loader: async () => await nextPage,
      path: ELSEWHERE,
    });
    return router.createRouter({
      history,
      routeTree: root.addChildren([page, next]),
    });
  });
  return <router.RouterProvider router={app} />;
};

const sectionRead = (pathname: string) => {
  if (pathname === "/v1/chat/threads") {
    return Response.json({
      global: [],
      workspaces: [],
      nextCursor: null,
    } satisfies WebApiRoutes["chat"]["threads"]["get"]["response"][200]);
  }
  if (pathname === "/v1/workspaces") {
    return Response.json({ workspaces: [], features: { timeBilling: false } });
  }
  if (pathname.startsWith("/v1/skill-blind-tests/")) {
    return Response.json({ tests: [], truncated: false });
  }
  if (pathname === `/v1/skills/${SKILL_ID}/monitor`) {
    return Response.json(UNUSED_SKILL);
  }
  return undefined;
};

const LocalEditor = () => {
  const [view, setView] = useState<SkillEditorTab>("overview");
  return <SkillEditor skillId={SKILL_ID} view={view} onViewChange={setView} />;
};
const mount = ({
  resourcePanel = false,
  panelBeside = false,
  tabContent = resource.content,
  withFile = false,
  withPair = false,
  withOriginal = false,
  ownerUserId = user.id,
  patchStatus = 200,
  patchConflict = "version",
  holdDescription,
  holdDetailRead,
  refuseShare,
  previewShare,
  accessList,
  descriptionResponse,
  resourceConflict = false,
  rewriteStatus = 200,
  movedBody,
  holdTakeOver,
  holdDelete,
  holdChanges,
  holdMove,
  body: storedBody = "Instructions",
  binding = UNBOUND,
  aiAvailability = AI_AVAILABLE,
  publication = "published",
  changes = null,
  draftBody,
  publishedFiles,
  proposal,
  history,
  nextPage,
  ownPage,
  opensText = true,
  scope = "private",
}: MountOptions = {}) => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  clients.push(client);
  client.setQueryData(roleOptions.queryKey, "member");
  client.setQueryData(
    aiAvailabilityOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }).queryKey,
    aiAvailability,
  );
  client.setQueryData(
    workspacesNavigationOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }).queryKey,
    {
      workspaces: [
        {
          client: null,
          clientId: null,
          color: null,
          defaultViewId: null,
          id: toSafeId<"workspace">(BOUND_MATTER_ID),
          lastActivityAt: new Date("2026-10-11T12:00:00.000Z"),
          name: "Novák v. Horák",
          reference: "M-00a1",
          status: "active",
        },
      ],
      features: { timeBilling: false },
    },
  );
  let current: SkillDetail = {
    ...skillDetail(ownerUserId, "auto", binding),
    scope,
    body: storedBody,
    resources: withFile ? [resource] : [],
    publication,
    draft: changes,
    ...(draftBody === undefined ? {} : { body: draftBody }),
  };
  let everyonesFiles = publishedFiles;
  const publishedCopy = () => ({
    ...current,
    body: "Instructions",
    draft: null,
    ...(everyonesFiles === undefined ? {} : { resources: everyonesFiles }),
  });
  if (withPair) {
    current.resources = [resource, second];
  }
  if (resourcePanel) {
    current.resources.push({
      ...resource,
      id: toSafeId<"agentSkillResource">(
        "019a0000-0000-7000-8000-000000000104",
      ),
      path: "references/other.md",
      content: "Other",
    });
  }
  if (withOriginal) {
    current.resources = [{ ...resource, originalMediaType: PDF_MIME_TYPE }];
  }
  const requests: PatchRequest[] = [];
  const downloads: string[] = [];
  const downloadedCopies: (string | null)[] = [];
  client.setQueryData(
    skillDetailOptions(user.activeOrganizationId, user.id, SKILL_ID).queryKey,
    current,
  );
  client.setQueryData(
    skillRevisionsOptions(user.activeOrganizationId, user.id, SKILL_ID)
      .queryKey,
    { items: [] },
  );
  client.setQueryData(
    skillProposalsOptions(user.activeOrganizationId, user.id, SKILL_ID)
      .queryKey,
    { items: [] },
  );
  if (scope === "team") {
    const identity = {
      organizationId: user.activeOrganizationId,
      userId: user.id,
    };
    client.setQueryData(organizationGroupsOptions(identity).queryKey, {
      groups: [],
    });
    client.setQueryData(
      skillAccessOptions({ ...identity, type: "skill", skillId: SKILL_ID })
        .queryKey,
      { canAdmin: false, grants: [] },
    );
  }
  client.setQueryData(organizationOptions(user.activeOrganizationId).queryKey, {
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    id: user.activeOrganizationId,
    invitations: [],
    members: [],
    name: "Harbrook Partners",
    slug: "harbrook-partners",
  });
  // What the page's overview says of the skill, read before the page opens.
  client.setQueryData(
    skillBlindTestsOptions(user.activeOrganizationId, user.id, SKILL_ID)
      .queryKey,
    { tests: [], truncated: false },
  );
  client.setQueryData(
    skillCitationCheckOptions(user.activeOrganizationId, user.id, SKILL_ID)
      .queryKey,
    { state: "checked", check: null },
  );
  client.setQueryData(
    skillMonitorOptions(user.activeOrganizationId, user.id, SKILL_ID, 30)
      .queryKey,
    UNUSED_SKILL,
  );
  const patches: PatchRequest[] = [];
  const posts: string[] = [];
  /** Every request, in the order it was made. */
  const calls: { method: string; pathname: string; text: string }[] = [];
  /** What the skill answers with from now on; a test may change it. */
  const answer = { patchStatus, readStatus: 200 };
  let confirmed = false;
  const reviewResponse = async (request: Request, pathname: string) => {
    if (pathname.endsWith("/citation-check")) {
      return Response.json({ state: "checked", check: null });
    }

    const checkedAt = "2026-03-05T12:00:00.000Z";
    if (request.method === "POST") {
      const body: unknown = await request.json();
      requests.push({ method: request.method, pathname, body });
      confirmed = Boolean(
        body &&
        typeof body === "object" &&
        "checked" in body &&
        body.checked === true,
      );
      return Response.json({ checkedAt: confirmed ? checkedAt : null });
    }
    return Response.json({
      review: {
        copyVersion: "copy-1",
        contentHash: "hash",
        canCheck: true,
        reviewer: "Alex Reed",
        files: [
          {
            path: "SKILL.md",
            content:
              "See clause 2.4 for rates. Clause 8.2 requires six months of notice.",
          },
        ],
        checked: confirmed ? 1 : 0,
        open: confirmed ? 1 : 2,
        stella: 12,
        items: [
          {
            key: "c".repeat(64),
            path: "SKILL.md",
            offset: 0,
            wording: null,
            citation: "clause 2.4",
            sentence: "See clause 2.4 for rates.",
            source: null,
            checkedAt: null,
          },
          {
            key: (confirmed ? "b" : "a").repeat(64),
            path: "SKILL.md",
            offset: "See clause 2.4 for rates. ".length,
            wording: null,
            citation: "Clause 8.2",
            sentence: "Clause 8.2 requires six months of notice.",
            source: null,
            checkedAt: confirmed ? checkedAt : null,
          },
        ],
      },
    });
  };
  let proposalDeleted = false;
  const accessOrHistory = async (request: Request, pathname: string) => {
    if (rewriteStatus !== 200 && pathname.endsWith("/resources/rewrite")) {
      return Response.json(
        { message: "Unavailable" },
        { status: rewriteStatus },
      );
    }
    if (
      previewShare &&
      request.method === "GET" &&
      pathname === `/v1/skills/${SKILL_ID}/share`
    ) {
      return await previewShare();
    }
    if (accessList && pathname === "/v1/skills/access/list") {
      return await accessList();
    }
    if (
      accessList &&
      pathname === `/v1/skills/${SKILL_ID}/share` &&
      request.method === "POST"
    ) {
      const body: unknown = await request.json();
      requests.push({ method: request.method, pathname, body });
      if (refuseShare) {
        return Response.json(
          { message: "Refused", code: "version_conflict" },
          { status: 409 },
        );
      }
      return Response.json({ ok: true });
    }
    if (
      proposal &&
      pathname === `/v1/skills/${SKILL_ID}/proposals/${proposal.id}`
    ) {
      if (request.method === "DELETE") {
        proposalDeleted = true;
        await holdDelete;
        return Response.json({ ok: true });
      }
      if (proposalDeleted) {
        return Response.json(
          { message: "Proposal not found", code: "not_found" },
          { status: 404 },
        );
      }
    }
    return historyAnswer(pathname, proposal);
  };
  const boundary = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const pathname = new URL(request.url).pathname;
        const read = sectionRead(pathname);
        if (read !== undefined) {
          return read;
        }
        calls.push({
          method: request.method,
          pathname,
          text: await request.clone().text(),
        });
        if (request.method === "POST") {
          posts.push(pathname);
        }
        const listed = await accessOrHistory(request, pathname);
        if (listed !== null) {
          return listed;
        }
        if (pathname === `/v1/skills/${SKILL_ID}/resources/archive`) {
          const body: unknown = await request.json();
          requests.push({ method: request.method, pathname, body });
          const archive = new ZipArchive();
          archive.set(resource.path, resource.content);
          if (body && typeof body === "object" && "resourceIds" in body) {
            archive.set(second.path, "Článek 2");
          }
          return new Response(
            await archive.generate({ compression: "store" }),
            {
              headers: {
                "content-type": "application/zip",
                "content-disposition": "attachment; filename=metody.zip",
              },
            },
          );
        }
        if (/\/citation-(?:check|review)$/u.test(pathname)) {
          return await reviewResponse(request, pathname);
        }
        if (pathname === `/v1/skills/${SKILL_ID}/export`) {
          downloads.push(new URL(request.url).searchParams.get("format") ?? "");
          return Response.json({
            download: {
              downloadUrl: "http://localhost:3001/v1/exports/package.zip",
            },
          });
        }
        if (pathname === `/v1/skills/${SKILL_ID}/resources/download`) {
          const { searchParams } = new URL(request.url);
          downloads.push(searchParams.get("resourceId") ?? "");
          downloadedCopies.push(searchParams.get("state"));
          return new Response(resource.content, {
            headers: {
              "content-type": MARKDOWN_MIME_TYPE,
              "content-disposition":
                "attachment; filename*=UTF-8''p%C5%99%C3%ADloha.md",
            },
          });
        }
        if (pathname.startsWith(`/v1/skills/${SKILL_ID}/resources`)) {
          const form = pathname.endsWith("/upload")
            ? await request.formData()
            : undefined;
          const body: unknown = form
            ? {
                path: form.get("path"),
                expectedCopyVersion: form.get("expectedCopyVersion"),
              }
            : await request.json();
          requests.push({ method: request.method, pathname, body });
          if (pathname.endsWith("/rewrite")) {
            return Response.json({
              copyVersion: reviewBase,
              changes: resourcePanel ? reviewed : reviewed.slice(2),
            });
          }
          if (resourceConflict) {
            return Response.json(
              { message: "Refused", code: "version_conflict" },
              { status: 409 },
            );
          }
          if (pathname.endsWith("/changes")) {
            await holdChanges;
          }
          const content = textIn(body, "content");
          if (content !== undefined) {
            current = { ...current, resources: [{ ...resource, content }] };
          }
          const newPath = textIn(body, "newPath");
          if (newPath !== undefined) {
            await holdMove;
            current = {
              ...current,
              body: movedBody ?? current.body,
              resources: [
                {
                  ...(current.resources.at(0) ?? resource),
                  path: newPath,
                },
              ],
            };
          }
          current = written(current);
          return Response.json({
            ...current.resources[0],
            skillId: SKILL_ID,
            copyVersion: current.copyVersion,
            ...(movedBody !== undefined && pathname.endsWith("/rename")
              ? { rewrites: { body: movedBody, resources: [] } }
              : {}),
          });
        }
        if (
          pathname === `/v1/skills/${SKILL_ID}/publish` ||
          pathname === `/v1/skills/${SKILL_ID}/draft`
        ) {
          const body: unknown = await request.json();
          requests.push({ method: request.method, pathname, body });
          current = {
            ...written(request.method === "DELETE" ? publishedCopy() : current),
            draft: null,
            enabled: true,
            publication: "published",
          };
          return Response.json({
            id: current.id,
            copyVersion: current.copyVersion,
          });
        }
        if (pathname === `/v1/skills/${SKILL_ID}`) {
          if (request.method === "PATCH") {
            const body: unknown = await request.json();
            patches.push({ method: request.method, pathname, body });
            if (answer.patchStatus !== 200) {
              await holdDescription;
              return Response.json(
                {
                  message: "Refused",
                  ...(answer.patchStatus === 409 && patchConflict === "version"
                    ? { code: "version_conflict" }
                    : {}),
                },
                { status: answer.patchStatus },
              );
            }
            if (
              typeof body === "object" &&
              body !== null &&
              "invocation" in body &&
              (body.invocation === "auto" || body.invocation === "manual")
            ) {
              current = { ...current, invocation: body.invocation };
            }
            const instructions = instructionsIn(body, proposal);
            if ("body" in instructions) {
              await holdTakeOver;
              current = { ...written(current), ...instructions };
            }
            if (
              typeof body === "object" &&
              body !== null &&
              "description" in body &&
              typeof body.description === "string"
            ) {
              current = {
                ...written(current),
                description: body.description,
              };
              const saved = current;
              if (holdDescription !== undefined) {
                await holdDescription;
              }
              if (descriptionResponse === "lost") {
                return Response.json(
                  { message: "Gateway timeout" },
                  { status: 504 },
                );
              }
              return Response.json(saved);
            }
            return Response.json(current);
          }
          if (request.method === "GET") {
            if (holdDetailRead !== undefined) {
              await holdDetailRead;
            }
            if (answer.readStatus !== 200) {
              return Response.json(
                { message: "Unavailable" },
                { status: answer.readStatus },
              );
            }
            return Response.json(
              new URL(request.url).searchParams.get("state") === "published"
                ? publishedCopy()
                : current,
            );
          }
        }
        // Lists the editor's neighbours read (catalogue, skills) stay empty.
        return Response.json(null);
      },
      { preconnect: () => undefined },
    ),
  );
  spies.push(boundary);
  const view =
    history === undefined ? (
      <LocalEditor />
    ) : (
      <SkillAt history={history} nextPage={nextPage} ownPage={ownPage} />
    );
  const closer: { current: (() => void) | null } = { current: null };
  const panel = (
    <InRouter>
      <SkillResourcePanel
        onClose={() => undefined}
        tab={{
          type: "skill-resource",
          id: "skill-resource:notes",
          label: "příloha.md",
          skillName: "Clause review",
          origin: "authored",
          skillId: SKILL_ID,
          target: "resource",
          resourcePath: resource.path,
          mimeType: "text/markdown",
          content: tabContent,
          copyVersion: reviewBase,
        }}
      />
    </InRouter>
  );
  const page = (signedIn: typeof user) => (
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <AuthenticatedUserProvider user={signedIn}>
          <QueryClientProvider client={client}>
            <AIAvailabilityProvider>
              <ChromeHeaderActionsSlot />
              <TextOwner />
              {resourcePanel ? (
                panel
              ) : (
                <Closable closer={closer}>{view}</Closable>
              )}
              {panelBeside && panel}
            </AIAvailabilityProvider>
          </QueryClientProvider>
        </AuthenticatedUserProvider>
      </FormattingProvider>
    </IntlProvider>
  );
  const { rerender } = render(page(user));
  // These tests work in the text, which the page opens on request.
  if (opensText && history === undefined && !resourcePanel) {
    const tab =
      screen.queryByRole("tab", { name: messages.common.edit }) ??
      screen.queryByRole("tab", {
        name: messages.workspaces.properties.chipText,
      });
    if (tab) {
      fireEvent.click(tab);
    }
  }
  const editRemotely = (edited: Partial<SkillDetail>) => {
    current = { ...current, ...edited };
  };
  const publishRemotely = () => {
    everyonesFiles = current.resources;
    current = { ...written(current), draft: null };
  };
  return {
    answer,
    calls,
    /** Takes the page off the screen; the rest of the window stays. */
    closePage: () => act(() => closer.current?.()),
    patches,
    posts,
    requests,
    downloads,
    downloadedCopies,
    client,
    editRemotely,
    publishRemotely,
    discardRemotely: () => {
      current = written(publishedCopy());
    },
    refresh: async () =>
      await act(async () => {
        await client.invalidateQueries({
          queryKey: skillDetailOptions(
            user.activeOrganizationId,
            user.id,
            SKILL_ID,
          ).queryKey,
        });
      }),
    /** Somebody else uses the same window. */
    signIn: (id: string) => {
      client.setQueryData(
        aiAvailabilityOptions({
          organizationId: user.activeOrganizationId,
          userId: id,
        }).queryKey,
        aiAvailability,
      );
      rerender(page({ ...user, id }));
    },
  };
};

const selectView = async (name: string) => {
  const tab = await screen.findByRole("tab", { name });
  fireEvent.click(tab);
  await screen.findByRole("tab", { name, selected: true });
};
const openSettings = async () => selectView(messages.common.settings);
const openConfigure = async () => selectView(messages.common.edit);

const invocationControl = () =>
  screen.getByRole("combobox", {
    name: messages.common.whenToUse,
  });

const choose = async (optionName: string) => {
  await act(async () => {
    fireEvent.mouseDown(invocationControl(), { button: 0 });
  });
  const option = await screen.findByRole("option", { name: optionName });
  await act(async () => {
    fireEvent.pointerDown(option, { button: 0, pointerType: "mouse" });
    fireEvent.pointerUp(option, { button: 0, pointerType: "mouse" });
    fireEvent.click(option, { button: 0, detail: 1 });
  });
};

test("the invocation control shows the skill's current setting", async () => {
  mount();
  await openSettings();
  expect(invocationControl().textContent).toContain(
    messages.knowledge.agentSkills.settingsPage.auto,
  );
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.whenToUse }),
  );
  expect(
    await screen.findByText(messages.knowledge.agentSkills.invocationAutoHelp),
  ).toBeTruthy();
  expect(isDisabledControl(invocationControl())).toBe(false);
});

test("choosing only when invoked saves the manual invocation", async () => {
  const { patches } = mount();
  await openSettings();
  await choose(messages.knowledge.agentSkills.settingsPage.manual);
  await waitFor(() => {
    expect(patches).toEqual([
      {
        method: "PATCH",
        pathname: `/v1/skills/${SKILL_ID}`,
        body: {
          invocation: "manual",
          expectedCopyVersion: "copy-1",
        },
      },
    ]);
  });
  await waitFor(() => {
    expect(invocationControl().textContent).toContain(
      messages.knowledge.agentSkills.settingsPage.manual,
    );
  });
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.whenToUse }),
  );
  expect(
    await screen.findByText(
      messages.knowledge.agentSkills.invocationManualHelp,
    ),
  ).toBeTruthy();
});

test("a refused invocation change snaps back to the saved setting", async () => {
  const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
  spies.push(toast);
  const { patches } = mount({ patchStatus: 500 });
  await openSettings();
  await choose(messages.knowledge.agentSkills.settingsPage.manual);
  await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
  expect(patches).toHaveLength(1);
  await waitFor(() => {
    expect(invocationControl().textContent).toContain(
      messages.knowledge.agentSkills.settingsPage.auto,
    );
  });
});

const openCitationReview = async (
  client: ReturnType<typeof mount>["client"],
) => {
  const { citationReview } = messages.knowledge.agentSkills;
  client.setQueryData(
    skillCitationCheckOptions(user.activeOrganizationId, user.id, SKILL_ID)
      .queryKey,
    {
      state: "partly_checked",
      check: {
        checkedAt: "2026-03-05T12:00:00.000Z",
        currentContentHash: "hash",
      },
    },
  );
  fireEvent.click(
    await screen.findByRole("button", { name: citationReview.title }),
  );
  return await screen.findByRole("complementary", {
    name: citationReview.title,
  });
};

test("Rename closes citation review and restores the overview on Back", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [skillAddress],
  });
  const { client } = mount({ history, opensText: false });
  const review = await openCitationReview(client);
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.actions }),
  );
  fireEvent.click(
    await screen.findByRole("menuitem", { name: messages.common.rename }),
  );
  await screen.findByRole("tab", {
    name: messages.common.settings,
    selected: true,
  });
  await screen.findByRole("textbox", { name: messages.common.name });
  expect(review.isConnected).toBe(false);
  await act(async () => history.back());
  await screen.findByRole("tabpanel", { name: overviewName });
  expect(
    screen.queryByRole("complementary", {
      name: messages.knowledge.agentSkills.citationReview.title,
    }),
  ).toBeNull();
});

test("the author can check one citation in context and undo it separately from stella", async () => {
  const { client, requests } = mount({ opensText: false });
  const { citationReview } = messages.knowledge.agentSkills;
  const panel = within(await openCitationReview(client));
  await panel.findByText("See clause 2.4 for rates.");
  fireEvent.click(panel.getByRole("button", { name: messages.common.next }));
  expect(requests).toHaveLength(0);
  await panel.findByText("Clause 8.2 requires six months of notice.");
  expect(panel.queryByRole("link")).toBeNull();
  expect(panel.getByText(citationReview.missing)).toBeTruthy();
  fireEvent.click(panel.getByRole("button", { name: citationReview.mark }));
  await panel.findByText(/Checked by Alex Reed/u);
  await panel.findByText("12 by stella, 1 by Alex Reed");
  await panel.findByText("See clause 2.4 for rates.");
  fireEvent.click(panel.getByRole("button", { name: messages.common.undo }));
  await panel.findByText("12 by stella, 0 by Alex Reed");
  expect(requests.map((request) => request.body)).toEqual([
    { checked: true, key: "a".repeat(64), expectedCopyVersion: "copy-1" },
    { checked: false, key: "b".repeat(64), expectedCopyVersion: "copy-1" },
  ]);
});

test("a check shows its date and follows the copy on screen", async () => {
  const { client } = mount({ opensText: false });
  const { overview } = messages.knowledge.agentSkills;
  const checkedAt = "2026-03-05T12:00:00.000Z";
  client.setQueryData(
    skillCitationCheckOptions(user.activeOrganizationId, user.id, SKILL_ID)
      .queryKey,
    { state: "checked", check: { checkedAt, currentContentHash: "hash" } },
  );
  await screen.findByText(overview.citationsAtBuild);
  expect(await screen.findByText(/2026/u, { selector: "time" })).toBeTruthy();
  const key = skillDetailOptions(
    user.activeOrganizationId,
    user.id,
    SKILL_ID,
  ).queryKey;
  client.setQueryData(
    key,
    (current) => current && { ...current, contentHash: "new" },
  );
  await screen.findByText(overview.citationsChanged);
  expect(screen.queryByText(overview.citationsAtBuild)).toBeNull();
  const read = screen.getByRole("button", { name: overview.citationsRead });
  fireEvent.click(read);
  await screen.findByRole("tab", {
    selected: true,
    name: messages.common.edit,
  });
});

test("switching off a published skill replaces its availability claim", async () => {
  const { client } = mount({ opensText: false });
  const { overview, settingsPage } = messages.knowledge.agentSkills;
  await screen.findByText(overview.audiencePrivate);
  const key = skillDetailOptions(
    user.activeOrganizationId,
    user.id,
    SKILL_ID,
  ).queryKey;
  client.setQueryData(
    key,
    (current) => current && { ...current, enabled: false },
  );
  await screen.findByText(settingsPage.off);
  expect(screen.queryByText(overview.audiencePrivate)).toBeNull();
});

test("Settings finds an icon by name and saves it at once", async () => {
  const { patches } = mount();
  const names = messages.knowledge.agentSkills.icons.names;
  await screen.findByRole("heading", { level: 1 });
  expect(
    screen.queryByRole("button", { name: new RegExp(names.cap, "u") }),
  ).toBeNull();
  await openSettings();
  const trigger = await screen.findByRole("button", {
    name: new RegExp(names.cap, "u"),
  });
  await act(async () => {
    fireEvent.click(trigger);
  });
  const search = await screen.findByRole("searchbox", {
    name: messages.knowledge.agentSkills.icons.search,
  });
  const { groups } = messages.knowledge.agentSkills.icons;
  // "Clause review, checks clauses": the contract is suggested, above the set.
  const [first] = screen.getAllByRole("button", { name: names.contract });
  const row = screen.getByRole("group", {
    name: messages.common.suggested,
  });
  expect(first !== undefined && row.contains(first)).toBe(true);
  for (const icon of SKILL_ICONS) {
    expect(
      screen.getAllByRole("button", { name: names[icon] }).length,
    ).toBeGreaterThan(0);
  }
  for (const group of Object.values(groups)) {
    expect(screen.getByRole("group", { name: group })).toBeTruthy();
  }
  await act(async () => {
    fireEvent.change(search, { target: { value: names.lease } });
  });
  expect(screen.queryByRole("button", { name: names.court })).toBeNull();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: names.lease }));
  });
  await waitFor(() => {
    expect(patches.map(({ body }) => body)).toEqual([
      { icon: "lease", expectedCopyVersion: "copy-1" },
    ]);
  });
});

test("someone who cannot edit the skill reads its settings as text", async () => {
  const { patches } = mount({ ownerUserId: "someone-else" });
  await openSettings();
  screen.getByText(messages.knowledge.agentSkills.settingsPage.icon);
  expect(
    screen.queryByRole("button", {
      name: new RegExp(messages.knowledge.agentSkills.icons.names.cap, "u"),
    }),
  ).toBeNull();
  expect(patches).toEqual([]);
  expect(
    screen.getByText(messages.knowledge.agentSkills.settingsPage.auto),
  ).toBeTruthy();
  expect(
    screen.queryByRole("combobox", { name: messages.common.whenToUse }),
  ).toBeNull();
  for (const name of [
    messages.common.name,
    messages.knowledge.agentSkills.settingsPage.command,
  ]) {
    expect(screen.queryByRole("textbox", { name })).toBeNull();
  }
  // What only an editor asks: what may stay empty, and why it is fixed.
  screen.getByText(messages.knowledge.skills.commandName);
  for (const text of [
    messages.knowledge.skills.commandLabel,
    messages.knowledge.agentSkills.availabilityFixedHelp,
  ]) {
    expect(screen.queryByText(text)).toBeNull();
  }
});

test("an unbound private skill is used in all matters by its author alone", async () => {
  mount();
  await openSettings();
  expect(
    screen.getByText(messages.knowledge.agentSkills.availabilityLabel),
  ).toBeTruthy();
  expect(
    screen.getByText(messages.knowledge.skills.form.scopePrivate),
  ).toBeTruthy();
  expect(
    screen.getByText(messages.inspector.matterPicker.allMatters),
  ).toBeTruthy();
  expect(
    screen.getByText(messages.knowledge.agentSkills.availabilityFixedHelp),
  ).toBeTruthy();
});

test("members see Share on their own published private skill", async () => {
  mount();
  await openSettings();
  const share = { name: messages.chat.share.action };
  expect(await screen.findByRole("button", share)).toBeDefined();
});
test("an unpublished skill offers no Share action even to its manager", async () => {
  const { client } = mount({ publication: "unpublished" });
  client.setQueryData(roleOptions.queryKey, "owner");
  await openSettings();
  expect(
    screen.queryByRole("button", {
      name: messages.chat.share.action,
    }),
  ).toBeNull();
});

test("a skill bound to a matter names that matter", async () => {
  mount({
    binding: { boundClientId: null, boundWorkspaceId: BOUND_MATTER_ID },
  });
  await openSettings();
  expect(screen.getByText("Novák v. Horák")).toBeTruthy();
});

const stageSkillChange = async (
  mode: "lower" | "raise" | "refused" | "clean" | "cached" = "lower",
) => {
  const raise = mode !== "lower";
  let refused = false;
  let held = Promise.withResolvers<Response>();
  const path = "references/guide.md";
  const preview = {
    reviewId: "a".repeat(64),
    hasDraft: false,
    files:
      mode === "clean" || mode === "cached"
        ? []
        : [{ path, status: "unchecked", findings: null }],
  };
  let refreshing = false;
  const { queryKey } = skillAccessOptions({
    organizationId: user.activeOrganizationId,
    userId: user.id,
    type: "skill",
    skillId: toSafeId<"agentSkill">(SKILL_ID),
  });
  const target = {
    granteeType: "user" as const,
    granteeUserId: "colleague",
    granteeGroupId: null,
  };
  const grants = (tier: "admin" | "edit" | "view") => ({
    canAdmin: true,
    nextCursor: null,
    grants: [
      {
        ...target,
        skillId: toSafeId<"agentSkill">(SKILL_ID),
        skillName: null,
        granteeName: "Alex Reed",
        tier,
      },
      {
        ...target,
        skillId: toSafeId<"agentSkill">(SKILL_ID),
        skillName: null,
        granteeUserId: user.id,
        granteeName: user.name,
        tier: "admin" as const,
      },
    ],
  });
  const { client, requests } = mount({
    scope: "team",
    accessList: async () =>
      raise ? Response.json(grants("view")) : await held.promise,
    refuseShare: mode === "refused",
    previewShare: async () =>
      refreshing
        ? await held.promise
        : Response.json(
            refused ? { ...preview, reviewId: "c".repeat(64) } : preview,
          ),
  });
  if (mode === "cached") {
    client.setQueryData(
      sharingOptions(user.activeOrganizationId, user.id, SKILL_ID).queryKey,
      {
        ...preview,
        reviewId: "d".repeat(64),
        hasDraft: true,
        files: [],
        copyVersion: "copy-1",
      },
    );
  }
  client.setQueryData(queryKey, grants(raise ? "view" : "admin"));
  await openSettings();
  fireEvent.click(
    await screen.findByRole("button", { name: messages.common.whoHasAccess }),
  );
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.click(await dialog.findByRole("button", { name: "Alex Reed" }));
  fireEvent.click(
    await screen.findByRole("menuitemradio", {
      name: raise ? /^Can edit/u : /^Can see/u,
    }),
  );
  if (raise && mode !== "clean" && mode !== "cached") {
    fireEvent.click(
      await dialog.findByRole("button", { name: messages.avt.mode.review }),
    );
    fireEvent.click(
      await dialog.findByRole("button", {
        name: messages.knowledge.agentSkills.accessAsIs,
      }),
    );
  }
  const save = () => dialog.getByRole("button", { name: messages.common.save });
  if (mode !== "cached") {
    await waitFor(() => expect(isDisabledControl(save())).toBe(false));
  }
  const refresh = async () => {
    refreshing = true;
    const key = raise
      ? sharingOptions(user.activeOrganizationId, user.id, SKILL_ID).queryKey
      : queryKey;
    held = Promise.withResolvers<Response>();
    let read: Promise<void> | undefined;
    await act(async () => {
      read = client.refetchQueries({ queryKey: key, exact: true });
      // Run behind the notification that the background read started.
      const told = Promise.withResolvers<undefined>();
      notifyManager.schedule(() => told.resolve(undefined));
      await told.promise;
    });
    expect(client.isFetching({ queryKey: key })).toBe(1);
    return async (response: Response) => {
      await act(async () => {
        held.resolve(response);
        await read;
      });
    };
  };
  const writes = () =>
    requests
      .filter(
        (call) =>
          call.method === "POST" &&
          call.pathname === `/v1/skills/${SKILL_ID}/share`,
      )
      .map((call) => call.body);
  refused = mode === "refused";
  return { refresh, save, writes, dialog, grants, target, preview, path };
};

test("skill sharing sends the accepted preview once while it refreshes", async () => {
  const { refresh, save, writes, target, preview, path } =
    await stageSkillChange("raise");
  const finish = await refresh();
  try {
    await act(async () => {
      fireEvent.click(save());
    });
    expect(writes()).toEqual([
      {
        reviewId: preview.reviewId,
        acknowledged: [path],
        changes: [{ ...target, previous: "view", tier: "edit" }],
      },
    ]);
  } finally {
    await finish(Response.json(preview));
  }
  expect(writes()).toHaveLength(1);
});

test("skill sharing asks again when the reviewed file changes", async () => {
  const { refresh, save, writes, dialog, preview } =
    await stageSkillChange("raise");
  const finish = await refresh();
  await finish(Response.json({ ...preview, reviewId: "b".repeat(64) }));
  const reason = messages.knowledge.agentSkills.share.reviewAgain;
  await waitFor(() =>
    expect(dialog.getByRole("alert").textContent).toContain(reason),
  );
  expect(
    dialog.getByRole("button", {
      name: messages.common.save,
      description: reason,
    }),
  ).toBe(save());
  expect(isDisabledControl(save())).toBe(true);
  expect(writes()).toEqual([]);
});

test("skill sharing requires confirmation when a draft appears without flagged files", async () => {
  const { refresh, save, dialog, preview, writes } =
    await stageSkillChange("clean");
  const finish = await refresh();
  await finish(
    Response.json({ ...preview, reviewId: "b".repeat(64), hasDraft: true }),
  );
  await dialog.findByText(messages.knowledge.agentSkills.accessPendingDraft);
  expect(dialog.getByRole("alert").textContent).toBe(
    messages.knowledge.agentSkills.share.reviewUpdated,
  );
  expect(isDisabledControl(save())).toBe(true);
  expect(
    dialog.getByRole("button", {
      name: messages.common.save,
      description: messages.knowledge.agentSkills.share.reviewUpdated,
    }),
  ).toBe(save());
  const confirm = () =>
    dialog.getByRole("button", { name: messages.common.confirm });
  const previous = confirm();
  previous.focus();
  const finishSecond = await refresh();
  await finishSecond(
    Response.json({ ...preview, reviewId: "c".repeat(64), hasDraft: true }),
  );
  await waitFor(() =>
    expect(document.activeElement).toBe(dialog.getByRole("alert")),
  );
  expect(confirm()).not.toBe(previous);
  expect(isDisabledControl(save())).toBe(true);
  fireEvent.click(confirm());
  await waitFor(() => expect(isDisabledControl(save())).toBe(false));
  expect(writes()).toEqual([]);
});

test("skill sharing flags a change from the cached preview on opening", async () => {
  const { save, dialog, writes } = await stageSkillChange("cached");
  expect((await dialog.findByRole("alert")).textContent).toBe(
    messages.knowledge.agentSkills.share.reviewUpdated,
  );
  expect(isDisabledControl(save())).toBe(true);
  expect(writes()).toEqual([]);
});

test("skill sharing keeps the dialog open after the server requires a new review", async () => {
  const { save, dialog, writes } = await stageSkillChange("refused");
  fireEvent.click(save());
  const reason = messages.knowledge.agentSkills.share.reviewAgain;
  await waitFor(() =>
    expect(dialog.getByRole("alert").textContent).toContain(reason),
  );
  expect(
    dialog.getByRole("button", {
      name: messages.common.save,
      description: reason,
    }),
  ).toBe(save());
  expect(isDisabledControl(save())).toBe(true);
  const alert = dialog.getByRole("alert");
  const refusal = messages.knowledge.agentSkills.accessNotChanged;
  expect(alert.textContent).toBe(`${refusal} ${reason}`);
  expect(
    within(alert)
      .getAllByRole("paragraph")
      .map((line) => line.textContent),
  ).toEqual([refusal, reason]);
  expect(writes()).toHaveLength(1);
});

test("skill sharing sends one save during an access list refresh", async () => {
  const { refresh, save, writes, grants, target } = await stageSkillChange();
  const finish = await refresh();
  try {
    await act(async () => {
      fireEvent.click(save());
    });
    expect(writes()).toEqual([
      {
        reviewId: null,
        acknowledged: [],
        changes: [{ ...target, previous: "admin", tier: "view" }],
      },
    ]);
  } finally {
    await finish(Response.json(grants("admin")));
  }
  expect(writes()).toHaveLength(1);
});

test("skill sharing keeps the original choice and conflict visible across refreshes", async () => {
  const { refresh, dialog, writes, grants, save } = await stageSkillChange();
  const finish = await refresh();
  await finish(Response.json(grants("edit")));
  const conflict = () => dialog.getByRole("alert").textContent;
  await waitFor(() =>
    expect(conflict()).toContain("from Admin to Can edit. You chose Can see."),
  );
  const finishRefresh = await refresh();
  try {
    expect(conflict()).toContain("from Admin to Can edit. You chose Can see.");
    expect(
      dialog.queryByRole("button", { name: messages.common.save }),
    ).toBeNull();
  } finally {
    const current = grants("edit");
    await finishRefresh(
      Response.json({
        ...current,
        grants: current.grants.filter(
          (grant) => grant.granteeUserId === user.id,
        ),
      }),
    );
  }
  await waitFor(() =>
    expect(conflict()).toContain(
      "from Admin to No direct access. You chose Can see.",
    ),
  );
  expect(
    dialog.queryByRole("button", { name: messages.common.save }),
  ).toBeNull();
  const restored = await refresh();
  await restored(Response.json(grants("admin")));
  await waitFor(() => expect(isDisabledControl(save())).toBe(false));
  expect(dialog.queryByRole("alert")).toBeNull();
  expect(
    dialog.getByRole("button", { name: "Alex Reed" }).textContent,
  ).toContain("Can see");
  expect(writes()).toEqual([]);
});

test("skill sharing keeps Save disabled after a failed access list refresh", async () => {
  const { refresh, save, writes } = await stageSkillChange();
  const finish = await refresh();
  await finish(Response.json({ message: "Unavailable" }, { status: 503 }));
  await waitFor(() => expect(isDisabledControl(save())).toBe(true));
  expect(writes()).toEqual([]);
});

test("a shared skill of one matter says who can use it, not the whole firm", async () => {
  mount({
    opensText: false,
    binding: { boundClientId: null, boundWorkspaceId: BOUND_MATTER_ID },
    scope: "team",
  });
  const { overview, settingsPage } = messages.knowledge.agentSkills;
  expect(await screen.findByText(overview.audienceMatter)).toBeTruthy();
  await openSettings();
  expect(screen.getByText(overview.audienceMatter)).toBeTruthy();
  expect(
    screen.getByRole("button", { name: messages.common.whoHasAccess }),
  ).toBeDefined();
  expect(screen.queryByText(settingsPage.whoTeam)).toBeNull();
});

/** Opens the text on a page whose address starts at the overview. */
const openTextOnPage = async () => selectView(messages.common.edit);

const openReview = async () => {
  expect(
    screen.queryByRole("button", { name: messages.skillHistory.proposals }),
  ).toBeNull();
  fireEvent.click(
    await screen.findByRole("button", { name: messages.common.actions }),
  );
  fireEvent.click(
    await screen.findByRole("menuitem", {
      name: messages.skillHistory.proposals,
    }),
  );
};

test("shows inline Instructions, Context section, chat action, Suggest improvements, and Monitor tab for the skill owner", async () => {
  mount();
  const instructions = document.querySelector(
    '[data-slot="skill-editor-instructions"]',
  );
  expect(instructions).toBeTruthy();
  expect(instructions?.textContent).toContain(
    messages.flows.steps.instructions,
  );
  expect(screen.getByText(messages.chat.composerMenu.context)).toBeTruthy();
  expect(
    screen.getByRole("button", {
      name: messages.catalogue.useInChat,
    }),
  ).toBeTruthy();
  await openReview();
  expect(
    await screen.findByRole("button", {
      name: messages.skillHistory.suggestImprovements,
    }),
  ).toBeTruthy();
  await press(document.body, "Escape");
  expect(
    await screen.findByRole("tab", {
      name: messages.knowledge.agentSkills.tabMonitor,
    }),
  ).toBeTruthy();
});

test("the page starts with what the skill does and opens its text on request", () => {
  mount({ opensText: false });
  const text = document.querySelector(
    '[data-slot="skill-editor-instructions"]',
  );
  const preview = { name: messages.common.preview };
  expect(
    screen.getByRole("heading", {
      level: 1,
      name: "Clause review",
    }),
  ).toBeTruthy();
  expect(
    screen.getAllByText("Checks clauses against the house rules."),
  ).toHaveLength(1);
  expect(text?.closest("[hidden]")).toBeTruthy();
  expect(screen.queryByRole("button", preview)).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: messages.common.edit }));
  expect(text?.closest("[hidden]")).toBeNull();
  expect(
    screen.getByRole("button", { name: messages.catalogue.useInChat }),
  ).toBeTruthy();
});

test("hides the Monitor option for someone who cannot manage the skill", async () => {
  mount({ ownerUserId: "someone-else" });
  expect(
    screen.queryByRole("tab", {
      name: messages.knowledge.agentSkills.tabMonitor,
    }),
  ).toBeNull();
});

test("suggesting improvements without AI says why and sends no request", async () => {
  const toast = spyOn(stellaToast, "add").mockReturnValue("ai-unavailable");
  spies.push(toast);
  const { posts } = mount({
    aiAvailability: {
      ...AI_AVAILABLE,
      available: false,
      instanceProvisioned: false,
      unavailableReason: "provider_not_configured",
      providerConfiguration: "permission_required",
    },
  });
  await openReview();
  fireEvent.click(
    await screen.findByRole("button", {
      name: messages.skillHistory.suggestImprovements,
    }),
  );
  await waitFor(() => {
    expect(toast).toHaveBeenCalledWith({
      title: messages.ai.keyRequired.permissionRequired,
      type: "info",
    });
  });
  expect(posts).toEqual([]);
});

test("suggesting improvements with AI available sends the request", async () => {
  const { posts } = mount();
  await openReview();
  fireEvent.click(
    await screen.findByRole("button", {
      name: messages.skillHistory.suggestImprovements,
    }),
  );
  await waitFor(() => {
    expect(posts).toEqual([
      `/v1/skills/${SKILL_ID}/proposals/suggest-improvements`,
    ]);
  });
});

const fileButton = () => screen.getByRole("button", { name: "příloha.md" });
const uploadLabel = messages.fileDetail.uploadNewVersion;
const openFileMenu = async () => {
  fireEvent.contextMenu(fileButton());
  return await screen.findByRole("menuitem", { name: uploadLabel });
};

const archiveContents = async (blob: Blob) => {
  const zip = await ZipArchive.read(await blob.arrayBuffer());
  return await Promise.all(
    zip
      .paths()
      .toSorted()
      .map(async (path) => ({
        path,
        content: await zip.entry(path)?.text(),
      })),
  );
};

test("readers download a folder from its keyboard menu", async () => {
  const { requests } = mount({ withPair: true, ownerUserId: "other" });
  using saved = observeDownloads();
  fireEvent.keyDown(screen.getByRole("button", { name: "metody" }), {
    key: "F10",
    shiftKey: true,
  });
  fireEvent.click(
    await screen.findByRole("menuitem", { name: messages.common.download }),
  );
  const file = await waitFor(() => saved.singleBlob("metody.zip"));
  expect(await archiveContents(file)).toEqual([
    { path: resource.path, content: resource.content },
  ]);
  expect(requests).toEqual([
    {
      method: "POST",
      pathname: `/v1/skills/${SKILL_ID}/resources/archive`,
      body: { folder: "references/metody" },
    },
  ]);
});

test("readers select files across folders and download a single archive", async () => {
  const { requests } = mount({ withPair: true, ownerUserId: "other" });
  using saved = observeDownloads();
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.download }),
  );
  fireEvent.click(
    await screen.findByRole("menuitem", {
      name: messages.knowledge.agentSkills.selectFiles,
    }),
  );
  for (const file of [second, resource]) {
    fireEvent.click(await screen.findByRole("checkbox", { name: file.path }));
    // Opening and closing folders on the way leaves the picks alone.
    const folder = screen.getByRole("button", { name: "metody" });
    fireEvent.click(folder);
    fireEvent.click(folder);
  }
  fireEvent.click(
    screen.getByRole("button", {
      name: `${messages.knowledge.agentSkills.downloadSelected} (2)`,
    }),
  );
  const file = await waitFor(() => saved.singleBlob("metody.zip"));
  expect(await archiveContents(file)).toEqual([
    { path: resource.path, content: resource.content },
    { path: second.path, content: "Článek 2" },
  ]);
  expect(requests).toEqual([
    {
      method: "POST",
      pathname: `/v1/skills/${SKILL_ID}/resources/archive`,
      body: { resourceIds: [resource.id, second.id] },
    },
  ]);
});

test("the Context menu exports the entire skill using the package endpoint", async () => {
  const { downloads } = mount({ withFile: true });
  using saved = observeDownloads();
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.download }),
    );
  });
  const action = await screen.findByRole("menuitem", {
    name: messages.knowledge.agentSkills.downloadWholeSkill,
  });
  await act(async () => {
    fireEvent.click(action);
  });
  await waitFor(() =>
    expect(saved.clicks.map(({ href }) => href)).toEqual([
      "http://localhost:3001/v1/exports/package.zip",
    ]),
  );
  expect(downloads).toEqual(["zip"]);
});

test("right-click downloads the addressed resource under its UTF-8 name", async () => {
  const { downloadedCopies, downloads } = mount({ withFile: true });
  using saved = observeDownloads();
  await openFileMenu();
  fireEvent.click(
    screen.getByRole("menuitem", { name: messages.common.download }),
  );
  const file = await waitFor(() => saved.singleBlob("příloha.md"));
  expect(await file.text()).toBe(resource.content);
  expect(downloads).toEqual([resource.id]);
  expect(downloadedCopies).toEqual(["draft"]);
});

test.each([
  { key: "F10", shiftKey: true },
  { key: "ContextMenu", shiftKey: false },
])(
  "a reader can download with $key but cannot replace or drag",
  async (keys) => {
    mount({ withFile: true, ownerUserId: "other" });
    const button = fileButton();
    expect(button.closest('[draggable="true"]')).toBeNull();
    fireEvent.keyDown(button, keys);
    await screen.findByRole("menuitem", { name: messages.common.download });
    expect(screen.queryByRole("menuitem", { name: uploadLabel })).toBeNull();
  },
);

const pick = (file: File) => {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]');
  if (!input) {
    throw new Error("Missing file picker");
  }
  Object.defineProperty(input, "files", { value: [file] });
  fireEvent.change(input);
};

test("the row action replaces text at the same path and shows the new version in the inspector", async () => {
  const { requests, client } = mount({ withFile: true });
  fireEvent.click(fileButton());
  const row = fileButton().parentElement;
  const more = row?.querySelector(
    `button[aria-label="${messages.common.actions}"]`,
  );
  if (!more) {
    throw new Error("Missing row button");
  }
  fireEvent.click(more);
  fireEvent.click(await screen.findByRole("menuitem", { name: uploadLabel }));
  pick(new File(["new"], "other.md"));
  await waitFor(() =>
    expect(requests).toEqual([
      {
        method: "PATCH",
        pathname: `/v1/skills/${SKILL_ID}/resources`,
        body: {
          path: resource.path,
          content: "new",
          expectedCopyVersion: "copy-1",
        },
      },
    ]),
  );
  await waitFor(() =>
    expect(useInspectorTabsStore.getState().tabs).toContainEqual(
      expect.objectContaining({
        type: "skill-resource",
        resourcePath: resource.path,
        copyVersion: "copy-2",
        content: "new",
      }),
    ),
  );
  await waitFor(() =>
    expect(
      client.getQueryData(
        skillDetailOptions(user.activeOrganizationId, user.id, SKILL_ID)
          .queryKey,
      ),
    ).toMatchObject({ resources: [{ content: "new" }] }),
  );
});

test("a different file type is refused before a write", async () => {
  const { requests } = mount({ withFile: true });
  const toast = spyOn(stellaToast, "add").mockReturnValue("mismatch");
  spies.push(toast);
  fireEvent.click(await openFileMenu());
  pick(new File(["content"], "report.pdf", { type: PDF_MIME_TYPE }));
  await waitFor(() =>
    expect(
      toast.mock.calls.some(
        ([options]) =>
          typeof options.title === "string" &&
          options.title.includes("příloha.md"),
      ),
    ).toBe(true),
  );
  expect(requests).toEqual([]);
});

const drag = (target: Element, ...files: File[]) => {
  const transfer = {
    types: files.length ? ["Files"] : [],
    items: files.map((file) => ({
      kind: "file",
      type: file.type,
      getAsFile: () => file,
    })),
    files,
    getData: () => "",
    setData: () => undefined,
    setDragImage: () => undefined,
    dropEffect: "none",
    effectAllowed: "all",
  };
  const dispatch = (type: string, element: Element) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, {
      dataTransfer: { value: transfer },
      relatedTarget: { value: null },
      clientX: { value: 1 },
      clientY: { value: 1 },
    });
    act(() => {
      element.dispatchEvent(event);
    });
  };
  const source = files.length
    ? null
    : fileButton().closest('[draggable="true"]');
  if (!files.length) {
    if (!source) {
      throw new Error("Missing drag source");
    }
    dispatch("dragstart", source);
  }
  dispatch("dragenter", target);
  dispatch("dragover", target);
  return () => {
    dispatch("drop", target);
    if (source) {
      dispatch("dragend", source);
    }
  };
};

test.each(["references", "metody", "příloha.md"])(
  "disk drop creates a file once in %s",
  async (folder) => {
    const { requests } = mount({ withFile: true });
    const target =
      folder === "references"
        ? screen.getByText(messages.chat.composerMenu.context)
        : screen.getByRole("button", { name: folder });
    const drop = drag(target, new File(["new"], "new.md"));
    if (folder === "metody") {
      expect(target.closest(".ring-2")).not.toBeNull();
    }
    drop();
    const path =
      folder === "references"
        ? "references/new.md"
        : "references/metody/new.md";
    await waitFor(() =>
      expect(requests).toEqual([
        {
          method: "POST",
          pathname: `/v1/skills/${SKILL_ID}/resources`,
          body: {
            path,
            content: "new",
            expectedCopyVersion: "copy-1",
          },
        },
      ]),
    );
  },
);

test("a mixed drop follows its own writes in disk order", async () => {
  const { requests } = mount({ withFile: true });
  drag(
    screen.getByRole("button", { name: "metody" }),
    new File(["first"], "note.md"),
    new File(["%PDF-"], "file.pdf", { type: PDF_MIME_TYPE }),
    new File(["last"], "note.md"),
  )();
  await waitFor(() =>
    expect(requests.map(({ body }) => body)).toEqual([
      {
        path: "references/metody/note.md",
        content: "first",
        expectedCopyVersion: "copy-1",
      },
      {
        path: "references/metody/file.pdf",
        expectedCopyVersion: "copy-2",
      },
      {
        path: "references/metody/note-2.md",
        content: "last",
        expectedCopyVersion: "copy-3",
      },
    ]),
  );
});

test("a move after a replacement follows it", async () => {
  const { requests } = mount({ withFile: true });
  fireEvent.click(fileButton());
  drag(fileButton(), new File(["new"], "příloha.md"))();
  fireEvent.click(await screen.findByRole("button", { name: uploadLabel }));
  await waitFor(() =>
    expect(useInspectorTabsStore.getState().tabs).toContainEqual(
      expect.objectContaining({ copyVersion: "copy-2", content: "new" }),
    ),
  );
  drag(screen.getByRole("button", { name: "references" }))();
  await waitFor(() =>
    expect(requests.at(1)?.body).toEqual({
      oldPath: resource.path,
      newPath: "references/příloha.md",
      expectedCopyVersion: "copy-2",
    }),
  );
  await waitFor(() =>
    expect(useInspectorTabsStore.getState().tabs).toContainEqual(
      expect.objectContaining({
        resourcePath: "references/příloha.md",
        content: "new",
        copyVersion: "copy-3",
      }),
    ),
  );
});

test.each(["replace", "move", "drop"])(
  "a stale %s leaves the inspector intact and stops the batch",
  async (action) => {
    const toast = spyOn(stellaToast, "add").mockReturnValue("outdated");
    spies.push(toast);
    const { requests } = mount({ withFile: true, resourceConflict: true });
    fireEvent.click(fileButton());
    if (action === "replace") {
      drag(fileButton(), new File(["new"], "příloha.md"))();
      fireEvent.click(await screen.findByRole("button", { name: uploadLabel }));
    } else if (action === "move") {
      drag(screen.getByRole("button", { name: "references" }))();
    } else {
      drag(
        screen.getByRole("button", { name: "metody" }),
        new File(["one"], "one.md"),
        new File(["two"], "two.md"),
      )();
    }
    await waitFor(() =>
      expect(toast.mock.calls.at(0)?.[0].title).toBe(
        messages.errors.apiCodes.versionConflict,
      ),
    );
    expect(requests).toHaveLength(1);
    expect(useInspectorTabsStore.getState().tabs).toContainEqual(
      expect.objectContaining({
        resourcePath: resource.path,
        content: "old",
        copyVersion: "copy-1",
      }),
    );
  },
);

test("same-name drop offers replacement without creating a duplicate", async () => {
  const { requests } = mount({ withFile: true });
  drag(fileButton(), new File(["new"], "příloha.md"))();
  const confirm = await screen.findByRole("button", { name: uploadLabel });
  expect(requests).toEqual([]);
  fireEvent.click(confirm);
  await waitFor(() =>
    expect(requests).toEqual([
      {
        method: "PATCH",
        pathname: `/v1/skills/${SKILL_ID}/resources`,
        body: {
          path: resource.path,
          content: "new",
          expectedCopyVersion: "copy-1",
        },
      },
    ]),
  );
});

test("dragging an existing file to a folder moves it with rename", async () => {
  const { requests } = mount({ withFile: true });
  drag(screen.getByRole("button", { name: "references" }))();
  await waitFor(() =>
    expect(requests).toEqual([
      {
        method: "POST",
        pathname: `/v1/skills/${SKILL_ID}/resources/rename`,
        body: {
          oldPath: resource.path,
          newPath: "references/příloha.md",
          expectedCopyVersion: "copy-1",
        },
      },
    ]),
  );
});

/** Reads its text once per mount, as the real editor does. */
const mockEditor = () => {
  const editor = spyOn(markdown, "MarkdownHybridEditor").mockImplementation(
    ({ ref, markdown: value, label, onMarkdownChange }) => {
      const [text, setText] = useState(value);
      useImperativeHandle(ref, () => ({
        currentMarkdown: () => text,
        captureForSave: () => text,
        resetMarkdown: setText,
        revealRange: () => undefined,
      }));
      return (
        <textarea
          dir={contentDir(text)}
          aria-label={label}
          value={text}
          onChange={(event) => {
            setText(event.currentTarget.value);
            onMarkdownChange(event.currentTarget.value);
          }}
        />
      );
    },
  );
  spies.push(editor);
};
const linkedBody = `Read [notes](${resource.path}).`;
const relinkedBody = "Read [notes](references/příloha.md).";

test("an edit after a move keeps the links the move rewrote in SKILL.md", async () => {
  mockEditor();
  const { patches } = mount({
    withFile: true,
    body: linkedBody,
    movedBody: relinkedBody,
  });
  drag(screen.getByRole("button", { name: "references" }))();
  const input = await screen.findByDisplayValue(relinkedBody);
  fireEvent.change(input, { target: { value: `${relinkedBody} Then sign.` } });
  await waitFor(() =>
    expect(patches).toMatchObject([
      {
        body: {
          body: `${relinkedBody} Then sign.`,
          expectedCopyVersion: "copy-2",
        },
      },
    ]),
  );
});

test("text typed while a move runs stays and cannot replace the new links", async () => {
  mockEditor();
  const move = Promise.withResolvers<undefined>();
  const { patches, requests } = mount({
    withFile: true,
    body: linkedBody,
    movedBody: relinkedBody,
    holdMove: move.promise,
  });
  drag(screen.getByRole("button", { name: "references" }))();
  await waitFor(() => expect(requests).toHaveLength(1));
  const draft = `${linkedBody} Then sign.`;
  fireEvent.change(screen.getByDisplayValue(linkedBody), {
    target: { value: draft },
  });
  move.resolve(undefined);
  // The save names the version before the move, so the server refuses it.
  await waitFor(() =>
    expect(patches).toMatchObject([
      { body: { body: draft, expectedCopyVersion: reviewBase } },
    ]),
  );
  expect(screen.getByDisplayValue(draft)).toBeTruthy();
});

test("text typed before leaving the instructions cannot replace links a move rewrites", async () => {
  mockEditor();
  const move = Promise.withResolvers<undefined>();
  const { patches, requests } = mount({
    withFile: true,
    body: linkedBody,
    movedBody: relinkedBody,
    holdMove: move.promise,
  });
  drag(screen.getByRole("button", { name: "references" }))();
  await waitFor(() => expect(requests).toHaveLength(1));
  const draft = `${linkedBody} Then sign.`;
  fireEvent.change(screen.getByDisplayValue(linkedBody), {
    target: { value: draft },
  });
  await openSettings();
  expect(screen.getByDisplayValue(draft).closest("[hidden]")).not.toBeNull();
  move.resolve(undefined);
  await waitFor(() =>
    expect(patches).toMatchObject([
      { body: { body: draft, expectedCopyVersion: reviewBase } },
    ]),
  );
});

test("the instructions reopen with the links a move rewrote while they were closed", async () => {
  mockEditor();
  const move = Promise.withResolvers<undefined>();
  const read = Promise.withResolvers<undefined>();
  const { client, requests } = mount({
    withFile: true,
    body: linkedBody,
    movedBody: relinkedBody,
    holdMove: move.promise,
    holdDetailRead: read.promise,
  });
  drag(screen.getByRole("button", { name: "references" }))();
  await waitFor(() => expect(requests).toHaveLength(1));
  await openSettings();
  move.resolve(undefined);
  await waitFor(() => expect(client.isMutating()).toBe(0));
  await openConfigure();
  expect(await screen.findByDisplayValue(relinkedBody)).toBeTruthy();
  read.resolve(undefined);
});

test("the instructions reopen with text saved while they were closed", async () => {
  mockEditor();
  const read = Promise.withResolvers<undefined>();
  const { client, patches } = mount({ holdDetailRead: read.promise });
  fireEvent.change(screen.getByDisplayValue("Instructions"), {
    target: { value: "Instructions. Check dates." },
  });
  await openSettings();
  await waitFor(() => expect(patches).toHaveLength(1));
  // The answered save asks for a fresh read, which stays on its way.
  const { queryKey } = skillDetailOptions(
    user.activeOrganizationId,
    user.id,
    SKILL_ID,
  );
  await waitFor(() => expect(client.isFetching({ queryKey })).toBe(1));
  await openConfigure();
  const input = screen.getByRole("textbox", {
    name: messages.markdownEditor.rawLabel,
  });
  const next = `${input instanceof HTMLTextAreaElement ? input.value : ""} Sign.`;
  fireEvent.change(input, { target: { value: next } });
  await waitFor(() =>
    expect(patches).toMatchObject([
      {
        body: {
          body: "Instructions. Check dates.",
          expectedCopyVersion: reviewBase,
        },
      },
      {
        body: {
          body: "Instructions. Check dates. Sign.",
          expectedCopyVersion: "copy-2",
        },
      },
    ]),
  );
  read.resolve(undefined);
});

test("a file opened right after a move starts from the version the move made", async () => {
  mockEditor();
  const read = Promise.withResolvers<undefined>();
  const { client } = mount({
    withFile: true,
    body: linkedBody,
    movedBody: relinkedBody,
    holdDetailRead: read.promise,
  });
  drag(screen.getByRole("button", { name: "references" }))();
  await screen.findByDisplayValue(relinkedBody);
  await waitFor(() => expect(client.isMutating()).toBe(0));
  fireEvent.click(screen.getByRole("button", { name: /^příloha\.md/u }));
  expect(useInspectorTabsStore.getState().tabs).toContainEqual(
    expect.objectContaining({
      type: "skill-resource",
      resourcePath: "references/příloha.md",
      copyVersion: "copy-2",
    }),
  );
  read.resolve(undefined);
});

test("text typed into the instructions that cannot be saved keeps the files where they are", async () => {
  mockEditor();
  const toast = spyOn(stellaToast, "add").mockReturnValue("unsaved");
  spies.push(toast);
  const { patches, requests } = mount({
    body: linkedBody,
    patchStatus: 500,
    withFile: true,
  });
  const draft = `${linkedBody} Then sign.`;
  fireEvent.change(screen.getByDisplayValue(linkedBody), {
    target: { value: draft },
  });
  drag(screen.getByRole("button", { name: "references" }))();
  await waitFor(() =>
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        description: "SKILL.md",
        title: messages.common.unsavedChanges,
      }),
    ),
  );
  expect(patches.length).toBeGreaterThan(0);
  expect(requests).toEqual([]);
  expect(screen.getByDisplayValue(draft)).toBeTruthy();
  expect(fileButton()).toBeTruthy();
});

/** Published, with nothing changed since. */
const publishedAsRead: Pick<SkillDetail, "draft" | "publication"> = {
  draft: null,
  publication: "published",
};

test("a save names a version only for the text it was made on", () => {
  const skill = {
    body: "Old",
    copyVersion: "copy-2",
    ...publishedAsRead,
    resources: [
      { path: "a.md", content: "[b](b.md)" },
      { path: "b.md", content: "B" },
    ],
  };
  const write = {
    copyVersion: "copy-3",
    expectedCopyVersion: skill.copyVersion,
    moves: new Map([["b.md", "c.md"]]),
    replaced: ["SKILL.md", "a.md"],
    rewritten: [
      { path: "SKILL.md", content: "New" },
      { path: "a.md", content: "[b](c.md)" },
    ],
  };
  const saved = { editorId: user.id, movedAt: SAVED_AT, write };
  const fileChange = {
    editorId: user.id,
    publishedPath: null,
    textChanged: false,
    usedByBilling: false,
  };
  expect(withMovedFiles(skill, saved)).toEqual({
    body: "New",
    copyVersion: write.copyVersion,
    draft: {
      ...instructionsChanged,
      files: [
        {
          ...fileChange,
          change: "renamed",
          path: "c.md",
          publishedPath: "b.md",
        },
        { ...fileChange, change: "changed", path: "a.md", textChanged: true },
      ],
    },
    publication: "published",
    resources: [
      { path: "a.md", content: "[b](c.md)" },
      { path: "c.md", content: "B" },
    ],
  });
  // A path means a file only in the copy it was read from.
  const behind = { ...skill, copyVersion: "copy-1" };
  expect(withMovedFiles(behind, saved)).toBe(behind);
  const newer = { ...skill, copyVersion: "copy-4" };
  expect(withMovedFiles(newer, saved)).toBe(newer);
});

test("Collapse all leaves no hidden file in the selection", async () => {
  const { requests } = mount({ withPair: true });
  const top = screen.getByRole("button", { name: "references" });
  fireEvent.click(fileButton(), { metaKey: true });
  fireEvent.click(screen.getByRole("button", { name: "pravidla.md" }), {
    metaKey: true,
  });
  expect(fileButton().getAttribute("aria-pressed")).toBe("true");
  const collapse = screen.getByRole("button", {
    name: messages.workspaces.filesystem.collapseAll,
  });
  fireEvent.click(collapse);
  expect(screen.queryByRole("button", { name: "pravidla.md" })).toBeNull();
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.workspaces.filesystem.expandAll,
    }),
  );
  expect(top.getAttribute("aria-expanded")).toBe("true");
  expect(fileButton().getAttribute("aria-pressed")).toBe("false");
  expect(requests).toEqual([]);
});

test("a stored document under a Markdown path cannot be replaced with plain text", async () => {
  const { requests } = mount({ withOriginal: true });
  const toast = spyOn(stellaToast, "add").mockReturnValue("original");
  spies.push(toast);
  drag(fileButton(), new File(["new"], "příloha.md"))();
  await waitFor(() => expect(toast).toHaveBeenCalled());
  expect(screen.queryByRole("alertdialog")).toBeNull();
  fireEvent.contextMenu(fileButton());
  await screen.findByRole("menuitem", { name: messages.common.download });
  expect(screen.queryByRole("menuitem", { name: uploadLabel })).toBeNull();
  expect(requests).toEqual([]);
});

test("dropping a file in its own folder does not offer a move", () => {
  const { requests } = mount({ withFile: true });
  const parent = screen.getByRole("button", { name: "metody" });
  const drop = drag(parent);
  expect(parent.closest(".ring-2")).toBeNull();
  drop();
  expect(requests).toEqual([]);
});

test("a refused edit can be reverted without resubmitting or pinning later reads", async () => {
  const { patches, client } = mount({ patchStatus: 400 });
  const input = editDescription();
  const original = skillDetail(user.id, "auto").description;
  fireEvent.change(input, { target: { value: "Refused edit" } });
  fireEvent.blur(input);
  await waitFor(() => {
    expect(patches).toHaveLength(1);
    expect(client.isMutating() + client.isFetching()).toBe(0);
  });
  fireEvent.change(input, { target: { value: original } });
  fireEvent.blur(input);
  const remote = "Changed by another editor";
  client.setQueryData(
    skillDetailOptions(user.activeOrganizationId, user.id, SKILL_ID).queryKey,
    (current) =>
      current && {
        ...current,
        copyVersion: "copy-9",
        description: remote,
        updatedAt: "2026-01-01T00:00:02.000Z",
      },
  );
  expect(await screen.findByDisplayValue(remote)).toBe(input);
  expect(patches).toHaveLength(1);
});

test.each([false, true])(
  "a later server edit arrives before the save response (new local edit: %s)",
  async (editedAgain) => {
    const hold = Promise.withResolvers<undefined>();
    const { client, patches, editRemotely } = mount({
      holdDescription: hold.promise,
    });
    const input = editDescription();
    const queryKey = skillDetailOptions(
      user.activeOrganizationId,
      user.id,
      SKILL_ID,
    ).queryKey;
    const remote = "Updated remotely";
    const local = "Still editing";
    try {
      fireEvent.change(input, { target: { value: "Submitted" } });
      fireEvent.blur(input);
      await waitFor(() => expect(patches).toHaveLength(1));
      await client.refetchQueries({ queryKey });
      expect(client.getQueryData(queryKey)?.description).toBe("Submitted");
      if (editedAgain) {
        fireEvent.change(input, { target: { value: local } });
      }
      editRemotely({
        name: "Remote title",
        copyVersion: "copy-9",
        description: remote,
        updatedAt: "2026-01-01T00:00:02.000Z",
      });
      await client.refetchQueries({ queryKey });
      expect(client.getQueryData(queryKey)?.name).toBe("Remote title");
      expect(screen.getByDisplayValue(editedAgain ? local : "Submitted")).toBe(
        input,
      );
    } finally {
      hold.resolve(undefined);
    }
    await waitFor(() =>
      expect(client.isMutating() + client.isFetching()).toBe(0),
    );
    expect(await screen.findByDisplayValue(editedAgain ? local : remote)).toBe(
      input,
    );
  },
);

test("a read before a lost response cannot release a revert while another field saves", async () => {
  const write = Promise.withResolvers<undefined>();
  const read = Promise.withResolvers<undefined>();
  const { client, patches, editRemotely } = mount({
    descriptionResponse: "lost",
    holdDescription: write.promise,
    holdDetailRead: read.promise,
  });
  const input = editDescription();
  const original = skillDetail(user.id, "auto").description;
  const key = skillDetailOptions(
    user.activeOrganizationId,
    user.id,
    SKILL_ID,
  ).queryKey;
  try {
    fireEvent.change(input, { target: { value: "Committed remotely" } });
    fireEvent.blur(input);
    await waitFor(() => expect(patches).toHaveLength(1));
    await openSettings();
    const name = screen.getByRole("textbox", { name: messages.common.name });
    fireEvent.change(name, { target: { value: "New title" } });
    fireEvent.blur(name);
    await selectView(messages.common.edit);
    await waitFor(() => expect(client.isMutating()).toBe(2));
    // A background read still has the old description. The first mutation
    // no longer receives the observer's updated callbacks.
    client.setQueryData(key, (current) => current);
    write.resolve(undefined);
    await waitFor(() => {
      expect(client.isFetching({ queryKey: key })).toBe(1);
      expect(client.isMutating()).toBe(2);
      expect(patches).toHaveLength(1);
    });
    // A cache-only update must not release the pending revert.
    client.setQueryData(
      key,
      (current) => current && { ...current, enabled: false },
    );
    await screen.findByRole("button", {
      name: messages.knowledge.agentSkills.enableSkill,
    });
    fireEvent.change(editDescription(), { target: { value: original } });
    editRemotely({
      body: "Another author's instructions",
      copyVersion: "copy-9",
      updatedAt: "2026-01-01T00:00:02.000Z",
    });
  } finally {
    write.resolve(undefined);
    read.resolve(undefined);
  }
  await waitFor(() => {
    expect(client.getQueryData(key)?.description).toBe("Committed remotely");
    expect(client.isFetching()).toBe(0);
  });
  await waitFor(() => expect(patches).toHaveLength(2));
  expect(patches.at(1)?.body).toEqual({
    name: "New title",
    expectedCopyVersion: "copy-1",
  });
  expect(screen.getByDisplayValue(original)).toBeTruthy();
});

test("a lost response rereads the applied edit without replacing a newer revert", async () => {
  const hold = Promise.withResolvers<undefined>();
  const { client, patches } = mount({
    holdDescription: hold.promise,
    descriptionResponse: "lost",
  });
  const input = editDescription();
  const original = skillDetail(user.id, "auto").description;
  const key = skillDetailOptions(
    user.activeOrganizationId,
    user.id,
    SKILL_ID,
  ).queryKey;
  try {
    fireEvent.change(input, { target: { value: "Committed remotely" } });
    fireEvent.blur(input);
    await waitFor(() => expect(patches).toHaveLength(1));
    fireEvent.change(input, { target: { value: original } });
  } finally {
    hold.resolve(undefined);
  }
  await waitFor(() =>
    expect(client.getQueryData(key)?.description).toBe("Committed remotely"),
  );
  expect(screen.getByDisplayValue(original)).toBe(input);
  fireEvent.blur(input);
  await waitFor(() => expect(patches).toHaveLength(2));
  expect(patches.at(1)?.body).toEqual({
    description: original,
    expectedCopyVersion: "copy-2",
  });
  await waitFor(() =>
    expect(client.getQueryData(key)?.description).toBe(original),
  );
});

test.each([true, false])(
  "reverting the description persists (blur before acknowledgement: %s)",
  async (beforeAck) => {
    const hold = Promise.withResolvers<undefined>();
    const { patches, client } = mount({ holdDescription: hold.promise });
    const input = editDescription();
    const original = skillDetail(user.id, "auto").description;
    const changed = "Review the notice period.";
    const key = skillDetailOptions(
      user.activeOrganizationId,
      user.id,
      SKILL_ID,
    ).queryKey;
    try {
      fireEvent.change(input, { target: { value: changed } });
      fireEvent.blur(input);
      await waitFor(() => expect(patches).toHaveLength(1));
      fireEvent.change(input, { target: { value: original } });
      if (beforeAck) {
        fireEvent.blur(input);
        expect(patches).toHaveLength(1);
      }
    } finally {
      hold.resolve(undefined);
    }
    if (!beforeAck) {
      await waitFor(() =>
        expect(client.getQueryData(key)?.description).toBe(changed),
      );
      expect(screen.getByDisplayValue(original)).toBe(input);
      fireEvent.blur(input);
    }
    await waitFor(() => {
      expect(patches).toHaveLength(2);
      expect(client.getQueryData(key)?.updatedAt).toBe(
        "2026-01-01T00:00:02.000Z",
      );
    });
    expect(patches.at(1)?.body).toEqual({
      description: original,
      expectedCopyVersion: "copy-2",
    });
    expect(client.getQueryData(key)?.description).toBe(original);
    expect(screen.getByDisplayValue(original)).toBe(input);
  },
);

const { textConflict } = messages.knowledge.agentSkills;

/** The notice about text a colleague's change keeps from being saved. */
const expectNotSaved = async (name: string) =>
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toContain(
      textConflict.notSaved.replace("<bdi>{name}</bdi>", () => name),
    ),
  );

const loadLatest = async () => {
  fireEvent.click(
    await screen.findByRole("button", { name: textConflict.loadLatest }),
  );
  return within(await screen.findByRole("alertdialog"));
};

test("a stale save leaves the typed description available for reconciliation", async () => {
  const { patches } = mount({ patchStatus: 409 });
  const input = editDescription();
  const text = "Apply the negotiated notice period.";
  fireEvent.change(input, { target: { value: text } });
  fireEvent.blur(input);
  await expectNotSaved(messages.common.description);
  expect(patches.at(0)?.body).toEqual({
    description: text,
    expectedCopyVersion: "copy-1",
  });
  expect(screen.getByDisplayValue(text)).toBe(input);
});

test("a colleague's description is read before it is written over", async () => {
  const writes: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (copied: string) => {
        writes.push(copied);
        await Promise.resolve();
      },
    },
  });
  const { client, editRemotely, patches } = mount({ patchStatus: 409 });
  const input = editDescription();
  const typed = "Apply the negotiated notice period.";
  const theirs = "Apply the statutory notice period.";
  fireEvent.change(input, { target: { value: typed } });
  editRemotely({
    copyVersion: "copy-9",
    description: theirs,
    updatedAt: "2026-01-01T00:00:02.000Z",
    updatedBy: { id: "colleague", image: null, name: "Jo Colleague" },
  });
  await act(async () => {
    await client.refetchQueries({
      queryKey: skillDetailOptions(user.activeOrganizationId, user.id, SKILL_ID)
        .queryKey,
    });
  });
  fireEvent.blur(input);
  await expectNotSaved(messages.common.description);
  expect(screen.getByRole("alert").textContent).toContain("Jo Colleague");
  // The read brought a newer version; the text still names its own.
  expect(patches.map(({ body }) => body)).toEqual([
    { description: typed, expectedCopyVersion: "copy-1" },
  ]);

  fireEvent.click(screen.getByRole("button", { name: textConflict.copyText }));
  await waitFor(() => expect(writes).toEqual([typed]));

  const asked = await loadLatest();
  expect(screen.getByDisplayValue(typed)).toBe(input);
  fireEvent.click(asked.getByRole("button", { name: textConflict.loadLatest }));
  expect(await screen.findByDisplayValue(theirs)).toBe(input);
  await waitFor(() => expect(Boolean(screen.queryByRole("alert"))).toBe(false));
});

test("an autosave conflict keeps the local instructions across tab changes", async () => {
  const editor = spyOn(markdown, "MarkdownHybridEditor").mockImplementation(
    ({ markdown: value, label, onMarkdownChange }) => (
      <textarea
        dir={contentDir(value)}
        aria-label={label}
        value={value}
        onChange={(event) => onMarkdownChange(event.currentTarget.value)}
      />
    ),
  );
  try {
    const { patches } = mount({ patchStatus: 409 });
    const text = "Keep the original termination notice.";
    fireEvent.change(
      screen.getByRole("textbox", { name: messages.markdownEditor.rawLabel }),
      { target: { value: text } },
    );
    await expectNotSaved("SKILL.md");
    expect(patches.at(0)?.body).toEqual({
      body: text,
      expectedCopyVersion: "copy-1",
    });
    expect(screen.getByDisplayValue(text)).toBeTruthy();
    await openSettings();
    expect(screen.getByDisplayValue(text).closest("[hidden]")).not.toBeNull();
    await selectView(messages.common.edit);
    expect(await screen.findByDisplayValue(text)).toBeTruthy();
  } finally {
    editor.mockRestore();
  }
});

/** Like the real editor, it reads its text once, when it mounts. */
const mountWithEditor = (options: MountOptions = {}) => {
  const editor = spyOn(markdown, "MarkdownHybridEditor").mockImplementation(
    ({ markdown: value, label, onMarkdownChange }) => (
      <textarea
        aria-label={label}
        defaultValue={value}
        dir={contentDir(value)}
        onChange={(event) => onMarkdownChange(event.currentTarget.value)}
        readOnly
      />
    ),
  );
  spies.push(editor);
  return mount(options);
};

type EditorTextProps = { children: string; onReady: (() => void) | undefined };
/** Stands at once, as the real editor does when its code is there. */
const EditorText = ({ children, onReady }: EditorTextProps) => {
  useMountEffect(() => onReady?.());
  return <div>{children}</div>;
};

const giveSize = (size: keyof HTMLElement) => {
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, size);
  Object.defineProperty(HTMLElement.prototype, size, {
    configurable: true,
    value: 800,
  });
  return () => {
    if (original === undefined) {
      Reflect.deleteProperty(HTMLElement.prototype, size);
    } else {
      Object.defineProperty(HTMLElement.prototype, size, original);
    }
  };
};

/** Without a layout engine a list that draws what is in view draws nothing. */
const giveElementsRoom = () => {
  const restoreHeight = giveSize("clientHeight");
  const restoreWidth = giveSize("clientWidth");
  return {
    mockRestore: () => {
      restoreHeight();
      restoreWidth();
    },
  };
};

const mountWithInstructionBar = async (options: MountOptions) => {
  // Load the real lazy chat host before the DOM wait starts on a cold process.
  await import("@/components/ai-suggestions/file-viewer-with-ai.impl");
  const editor = spyOn(markdown, "MarkdownHybridEditor").mockImplementation(
    ({ markdown: value, onReady }) => (
      <EditorText onReady={onReady}>{value}</EditorText>
    ),
  );
  spies.push(editor, giveElementsRoom());
  return mount({ ...options, withFile: true });
};

const instruct = async (options: MountOptions) => {
  const state = await mountWithInstructionBar(options);
  const path = options.resourcePanel ? resource.path : "SKILL.md";
  const input = await screen.findByPlaceholderText(
    options.resourcePanel
      ? messages.knowledge.agentSkills.fileInstruction.replace(
          "{name}",
          () => path,
        )
      : messages.knowledge.agentSkills.skillInstruction,
  );
  fireEvent.change(input, { target: { value: "Merge notes" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await screen.findByText(messages.knowledge.agentSkills.reviewFiles);
  expect(state.requests.map(({ body }) => body)).toEqual([
    {
      path,
      prompt: "Merge notes",
      preview: { expectedCopyVersion: reviewBase, state: "draft" },
    },
  ]);
  expect(
    await screen.findByText("See [notes](references/notice.md)", {
      selector: "ins",
    }),
  ).toBeDefined();
  expect(screen.getByText("Instructions", { selector: "del" })).toBeDefined();
  return state;
};
test("file instructions on SKILL.md show the redline and reject without a write", async () => {
  const { requests } = await instruct({});
  fireEvent.click(screen.getByText(messages.skillHistory.reject));
  await waitFor(() =>
    expect(Boolean(screen.queryByRole("dialog"))).toBe(false),
  );
  expect(requests).toHaveLength(1);
});
test("file instructions on Markdown preview a move and merge and save all reviewed versions once", async () => {
  const { requests } = await instruct({ resourcePanel: true });
  expect(screen.getByText(moved)).toBeDefined();
  expect(screen.getByText("references/other.md")).toBeDefined();
  expect(screen.getByText("old", { selector: "del" })).toBeDefined();
  expect(screen.getByText("Merged notes", { selector: "ins" })).toBeDefined();
  fireEvent.click(screen.getByText(messages.common.accept));
  await waitFor(() =>
    expect(Boolean(screen.queryByRole("dialog"))).toBe(false),
  );
  expect(requests.slice(1)).toEqual([
    {
      method: "POST",
      pathname: `/v1/skills/${SKILL_ID}/resources/changes`,
      body: { expectedCopyVersion: reviewBase, changes: reviewed },
    },
  ]);
});
test("file instructions keep the whole preview on conflict", async () => {
  const { requests, client } = await instruct({
    resourcePanel: true,
    resourceConflict: true,
  });
  fireEvent.click(screen.getByText(messages.common.accept));
  expect((await screen.findByRole("alert")).textContent).toContain(
    messages.errors.apiCodes.versionConflict,
  );
  expect(screen.getByText("Merged notes")).toBeDefined();
  expect(
    client.getQueryData(
      skillDetailOptions(user.activeOrganizationId, user.id, SKILL_ID).queryKey,
    )?.resources[0],
  ).toEqual(resource);
  expect(requests).toHaveLength(2);
});
test("file instructions leave package submission disabled for readers", async () => {
  const { requests } = await instruct({ ownerUserId: "other" });
  fireEvent.click(screen.getByText(messages.knowledge.agentSkills.submitFiles));
  expect(
    screen.getByText(messages.knowledge.agentSkills.packageUnavailable, {
      selector: "p",
    }),
  ).toBeDefined();
  expect(requests).toHaveLength(1);
});

test("file instructions are not sent from text the skill no longer has", async () => {
  await import("@/components/ai-suggestions/file-viewer-with-ai.impl");
  const { requests } = mount({
    resourcePanel: true,
    withFile: true,
    tabContent: "Text of an earlier copy",
  });
  const input = await screen.findByPlaceholderText(
    messages.knowledge.agentSkills.fileInstruction.replace(
      "{name}",
      () => resource.path,
    ),
  );
  fireEvent.change(input, { target: { value: "Merge notes" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await screen.findByText(messages.errors.apiCodes.versionConflict);
  expect(requests).toEqual([]);
});

test("file instructions are sent once the text typed before them is saved", async () => {
  await import("@/components/ai-suggestions/file-viewer-with-ai.impl");
  const { requests } = mountWithEditor({ resourcePanel: true, withFile: true });
  fireEvent.change(await screen.findByDisplayValue(resource.content), {
    target: { value: "Typed" },
  });
  const input = await screen.findByPlaceholderText(
    messages.knowledge.agentSkills.fileInstruction.replace(
      "{name}",
      () => resource.path,
    ),
  );
  fireEvent.change(input, { target: { value: "Merge notes" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() =>
    expect(requests.map(({ body }) => body)).toEqual([
      { content: "Typed", expectedCopyVersion: "copy-1", path: resource.path },
      {
        path: resource.path,
        preview: { expectedCopyVersion: "copy-2", state: "draft" },
        prompt: "Merge notes",
      },
    ]),
  );
});

const instructionsChanged = {
  conflict: false,
  editors: [],
  fields: [],
  files: [],
  instructionsChanged: true,
  scheduledChange: false,
  textEditorId: null,
  updatedAt: SAVED_AT,
} as const satisfies SkillDetail["draft"];
const publishing = messages.knowledge.agentSkills.publishing;
const skillAddress = `/knowledge/tools_/skills/${SKILL_ID}`;

test("private skill settings explain how to share while a draft is pending", async () => {
  mount({ changes: instructionsChanged });
  await openSettings();
  expect(
    screen.getByText(messages.errors.apiCodes.skillAccessPendingDraft, {
      selector: "[data-slot=settings-row-description]",
    }),
  ).toBeTruthy();
  expect(
    isDisabledControl(
      screen.getByRole("button", { name: messages.chat.share.action }),
    ),
  ).toBe(true);
});
test("team skill settings keep access management available during editing", async () => {
  mount({ changes: instructionsChanged, scope: "team" });
  await openSettings();
  expect(
    screen.getByRole("button", { name: messages.common.whoHasAccess }),
  ).toBeDefined();
});

test("a published skill without changes offers nothing to publish", async () => {
  mountWithEditor();
  await screen.findByDisplayValue("Instructions");
  expect(screen.queryByRole("button", { name: publishing.publish })).toBeNull();
});

test("the first publish of a new skill is the one step that switches it on", async () => {
  const { requests } = mountWithEditor({ publication: "unpublished" });
  expect(await screen.findByText(publishing.notPublished)).toBeDefined();
  expect(
    screen.queryByRole("button", {
      name: messages.knowledge.agentSkills.enableSkill,
    }),
  ).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: publishing.publish }));
  await waitFor(() => {
    expect(requests).toEqual([
      {
        method: "POST",
        pathname: `/v1/skills/${SKILL_ID}/publish`,
        body: { conflict: "refuse", expectedCopyVersion: reviewBase },
      },
    ]);
    expect(screen.queryByText(publishing.notPublished) === null).toBe(true);
  });
});

test("changes are reviewed on their own page before they are published", async () => {
  const navigate = mock(async () => undefined);
  spies.push(spyOn(router, "useNavigate").mockReturnValue(navigate));
  const { requests } = mountWithEditor({
    changes: instructionsChanged,
    draftBody: "Rewritten instructions",
  });
  fireEvent.click(
    await screen.findByRole("button", { name: publishing.publish }),
  );
  await waitFor(() =>
    expect(navigate).toHaveBeenCalledWith({
      params: { skillId: SKILL_ID },
      to: "/knowledge/tools/skills/$skillId/changes",
    }),
  );
  expect(requests).toEqual([]);
});

test("discarding names everyone whose changes it loses", async () => {
  mountWithEditor({
    changes: {
      ...instructionsChanged,
      editors: [
        { id: user.id, image: null, name: "Own Name" },
        { id: "colleague", image: null, name: "Jo Colleague" },
      ],
      files: [
        {
          change: "deleted",
          editorId: null,
          path: "references/old.md",
          publishedPath: null,
          textChanged: false,
          usedByBilling: false,
        },
      ],
    },
    draftBody: "Rewritten instructions",
  });
  // The tree already names the deleted file.
  expect(await screen.findByText("references/old.md")).toBeDefined();
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.actions }),
  );
  fireEvent.click(
    await screen.findByRole("menuitem", {
      name: messages.knowledge.playbooks.discardChanges,
    }),
  );
  const confirm = await screen.findByRole("alertdialog");
  expect(within(confirm).getByText("references/old.md")).toBeDefined();
  expect(within(confirm).getByText("SKILL.md")).toBeDefined();
  expect(
    within(confirm).getByText(
      publishing.changesBy.replace("{names}", "Own Name and Jo Colleague"),
    ),
  ).toBeDefined();
});

test("discarded changes leave the published instructions in the editor", async () => {
  const { requests } = mountWithEditor({
    changes: instructionsChanged,
    draftBody: "Rewritten instructions",
  });
  await screen.findByDisplayValue("Rewritten instructions");
  fireEvent.click(
    await screen.findByRole("button", { name: messages.common.actions }),
  );
  fireEvent.click(
    await screen.findByRole("menuitem", {
      name: messages.knowledge.playbooks.discardChanges,
    }),
  );
  const confirm = await screen.findByRole("alertdialog");
  expect(requests).toEqual([]);
  fireEvent.click(
    within(confirm).getByRole("button", {
      name: messages.knowledge.playbooks.discardChanges,
    }),
  );
  await screen.findByDisplayValue("Instructions");
  expect(requests.map(({ method }) => method)).toEqual(["DELETE"]);
  expect(screen.queryByDisplayValue("Rewritten instructions")).toBeNull();
});

test("a reader sees the published skill and may look at the draft", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [skillAddress],
  });
  const { patches } = mountWithEditor({
    changes: instructionsChanged,
    draftBody: "Rewritten instructions",
    history,
    ownerUserId: "someone-else",
  });
  await screen.findByDisplayValue("Instructions");
  expect(screen.queryByRole("button", { name: publishing.publish })).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: publishing.draftInProgress }),
  );
  await screen.findByDisplayValue("Rewritten instructions");
  fireEvent.click(
    screen.getByRole("button", { name: publishing.viewPublished }),
  );
  await screen.findByDisplayValue("Instructions");
  expect(patches).toEqual([]);
});

test("the files listed for a reader are those of the copy on the page", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [`${skillAddress}?draft=true`],
  });
  mountWithEditor({
    changes: instructionsChanged,
    draftBody: "Rewritten instructions",
    history,
    ownerUserId: "someone-else",
    publishedFiles: [],
    withFile: true,
  });
  await screen.findByDisplayValue("Rewritten instructions");
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.knowledge.agentSkills.fileSwitcher.trigger,
    }),
  );
  const list = await screen.findByRole("listbox");
  expect(list.textContent).toContain(resource.path);
});

const fullScreenButton = {
  enter: { name: messages.chat.answerTable.fullscreen },
  leave: { name: messages.skillHistory.exitFullScreen },
};
const press = async (target: Element, key: string) =>
  await act(async () => {
    fireEvent.keyDown(target, { key });
  });

test("full screen keeps the editor, and Escape or Back leaves it", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [skillAddress],
  });
  mountWithEditor({ history });
  await openTextOnPage();
  const editor = await screen.findByDisplayValue("Instructions");
  if (!(editor instanceof HTMLTextAreaElement)) {
    throw new TypeError("The instructions are not a text field");
  }
  editor.value = "Unsaved instructions";
  const context = screen.getByText(messages.chat.composerMenu.context);

  fireEvent.click(screen.getByRole("button", fullScreenButton.enter));
  await screen.findByRole("button", fullScreenButton.leave);
  expect(history.location.search).toContain("fullScreen=true");
  const crumb = screen.getByRole("navigation");
  expect(crumb.textContent).toContain("Clause review");
  expect(crumb.textContent).not.toContain("SKILL.md");
  expect(context.closest("[hidden]")).not.toBeNull();
  // The same field holds the text, the cursor and what can be undone.
  expect(screen.getByDisplayValue("Unsaved instructions")).toBe(editor);

  await press(editor, "Escape");
  const enter = await screen.findByRole("button", fullScreenButton.enter);
  expect(history.location.search).toBe("?view=text");
  expect(context.closest("[hidden]")).toBeNull();
  expect(document.activeElement).toBe(enter);
  expect(screen.getByDisplayValue("Unsaved instructions")).toBe(editor);

  fireEvent.click(enter);
  await screen.findByRole("button", fullScreenButton.leave);
  await act(async () => {
    history.back();
  });
  await screen.findByRole("button", fullScreenButton.enter);
  expect(screen.getByDisplayValue("Unsaved instructions")).toBe(editor);
});

test("a reload stays in full screen, and Escape first closes an open menu", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [`${skillAddress}?fullScreen=true`],
  });
  mountWithEditor({ changes: instructionsChanged, history });
  await screen.findByRole("button", fullScreenButton.leave);
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.actions }),
  );
  const menu = await screen.findByRole("menu");

  await press(menu, "Escape");
  await waitFor(() => {
    expect(screen.queryByRole("menu") === null).toBe(true);
  });
  screen.getByRole("button", fullScreenButton.leave);

  await press(document.body, "Escape");
  await screen.findByRole("button", fullScreenButton.enter);
  expect(history.location.search).toBe("?view=text");
});

const fileAddress = (path: string) =>
  `${skillAddress}?${new URLSearchParams({ file: path }).toString()}`;

const instructionField = async (path?: string) =>
  screen.findByPlaceholderText(
    path === undefined
      ? messages.knowledge.agentSkills.skillInstruction
      : messages.knowledge.agentSkills.fileInstruction.replace(
          "{name}",
          () => path,
        ),
  );

test("each file and the main instructions keep their own prompt across tabs", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [fileAddress(resource.path)],
  });
  const { requests } = await mountWithInstructionBar({
    history,
    withPair: true,
  });
  const show = async (path?: string) => {
    await act(async () =>
      history.push(
        path === undefined ? `${skillAddress}?view=text` : fileAddress(path),
      ),
    );
    return instructionField(path);
  };
  fireEvent.change(await instructionField(resource.path), {
    target: { value: "First file" },
  });
  fireEvent.change(await show(second.path), {
    target: { value: "Second file" },
  });
  fireEvent.change(await show(), { target: { value: "Main file" } });
  await openSettings();
  await openTextOnPage();
  expect(await show(resource.path)).toBe(
    screen.getByDisplayValue("First file"),
  );
  expect(await show(second.path)).toBe(screen.getByDisplayValue("Second file"));
  expect(await show()).toBe(screen.getByDisplayValue("Main file"));
  expect(requests).toEqual([]);
});

test("an unsent instruction follows its file through a move", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [fileAddress(resource.path)],
  });
  await mountWithInstructionBar({ history });
  fireEvent.change(await instructionField(resource.path), {
    target: { value: "Keep the names" },
  });
  drag(screen.getByRole("button", { name: "references" }))();
  expect(await instructionField("references/příloha.md")).toBe(
    screen.getByDisplayValue("Keep the names"),
  );
});

test("deleting a file retires its instruction even when the path is reused", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [fileAddress(resource.path)],
  });
  const skill = await mountWithInstructionBar({ history });
  fireEvent.change(await instructionField(resource.path), {
    target: { value: "Only for the original" },
  });
  const refresh = async (resources: SkillDetail["resources"]) => {
    skill.editRemotely({ resources });
    await skill.refresh();
  };
  await refresh([]);
  await screen.findByText(messages.knowledge.agentSkills.fileSwitcher.missing);
  await refresh([{ ...second, path: resource.path }]);
  expect(await instructionField(resource.path)).toMatchObject({ value: "" });
  await refresh([resource]);
  expect(screen.queryByDisplayValue("Only for the original")).toBeNull();
});

test("a reader keeps distinct instructions for the published file and draft", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [fileAddress(resource.path)],
  });
  await mountWithInstructionBar({
    history,
    changes: instructionsChanged,
    ownerUserId: "other",
    publishedFiles: [{ ...resource, content: "Published copy" }],
  });
  await screen.findByText("Published copy");
  fireEvent.change(await instructionField(resource.path), {
    target: { value: "Published instruction" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: publishing.draftInProgress }),
  );
  await screen.findByText(resource.content);
  expect(screen.queryByDisplayValue("Published instruction")).toBeNull();
  fireEvent.change(await instructionField(resource.path), {
    target: { value: "Draft instruction" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: publishing.viewPublished }),
  );
  await screen.findByText("Published copy");
  expect(await instructionField(resource.path)).toBe(
    screen.getByDisplayValue("Published instruction"),
  );
  fireEvent.click(
    screen.getByRole("button", { name: publishing.draftInProgress }),
  );
  await screen.findByText(resource.content);
  expect(await instructionField(resource.path)).toBe(
    screen.getByDisplayValue("Draft instruction"),
  );
});

const showDraft = () =>
  fireEvent.click(
    screen.getByRole("button", { name: publishing.draftInProgress }),
  );
const showPublished = () =>
  fireEvent.click(
    screen.getByRole("button", { name: publishing.viewPublished }),
  );

test("an instruction for the draft outlasts the first read of the published copy", async () => {
  await mountWithInstructionBar({
    history: router.createMemoryHistory({
      initialEntries: [`${fileAddress(resource.path)}&draft=true`],
    }),
    changes: instructionsChanged,
    ownerUserId: "other",
    publishedFiles: [{ ...resource, content: "Published copy" }],
  });
  fireEvent.change(await instructionField(resource.path), {
    target: { value: "Draft instruction" },
  });
  showPublished();
  await screen.findByText("Published copy");
  expect(await instructionField(resource.path)).toMatchObject({ value: "" });
  showDraft();
  await screen.findByText(resource.content);
  expect(await instructionField(resource.path)).toMatchObject({
    value: "Draft instruction",
  });
});

test.each([
  { person: "reader", ownerUserId: "other" },
  { person: "editor", ownerUserId: user.id },
])(
  "an instruction stays with the text its $person reads while a draft starts and is published",
  async ({ ownerUserId, person }) => {
    const { editRemotely, publishRemotely, refresh } =
      await mountWithInstructionBar({
        history: router.createMemoryHistory({
          initialEntries: [fileAddress(resource.path)],
        }),
        ownerUserId,
        publishedFiles: [resource],
      });
    const expectInstruction = async (value: string) =>
      expect(await instructionField(resource.path)).toMatchObject({ value });
    fireEvent.change(await instructionField(resource.path), {
      target: { value: "Check dates" },
    });

    editRemotely({
      draft: instructionsChanged,
      resources: [{ ...resource, content: "Draft copy" }],
    });
    await refresh();
    if (person === "reader") {
      await screen.findByRole("button", { name: publishing.draftInProgress });
      await screen.findByText(resource.content);
      await expectInstruction("Check dates");
      showDraft();
      await screen.findByText("Draft copy");
      await expectInstruction("");
      showPublished();
      await screen.findByText(resource.content);
    } else {
      await screen.findByText("Draft copy");
    }
    await expectInstruction("Check dates");

    publishRemotely();
    await refresh();
    await screen.findByText("Draft copy");
    await waitFor(() =>
      expect(
        Boolean(
          screen.queryByRole("button", { name: publishing.draftInProgress }),
        ),
      ).toBe(false),
    );
    await expectInstruction("Check dates");
  },
);

test("an instruction for a newly published file outlasts an older list of files", async () => {
  const { answer, client, editRemotely, publishRemotely, refresh } =
    await mountWithInstructionBar({
      history: router.createMemoryHistory({
        initialEntries: [`${fileAddress(second.path)}&draft=true`],
      }),
      changes: instructionsChanged,
      ownerUserId: "other",
      publishedFiles: [resource],
      withPair: true,
    });
  // The published copy is read before the file is in it, then left.
  await instructionField(second.path);
  showPublished();
  await screen.findByText(messages.knowledge.agentSkills.fileSwitcher.missing);
  showDraft();
  await instructionField(second.path);
  publishRemotely();
  await refresh();
  await waitFor(() =>
    expect(
      Boolean(screen.queryByRole("button", { name: publishing.viewPublished })),
    ).toBe(false),
  );
  fireEvent.change(await instructionField(second.path), {
    target: { value: "Check costs" },
  });
  editRemotely({ draft: instructionsChanged });
  await refresh();
  await screen.findByRole("button", { name: publishing.viewPublished });
  // The older list is all there is until a read goes through.
  answer.readStatus = 500;
  showPublished();
  await screen.findByText(messages.knowledge.agentSkills.fileSwitcher.missing);
  await waitFor(() => expect(client.isFetching()).toBe(0));
  answer.readStatus = 200;
  await refresh();
  expect(await instructionField(second.path)).toMatchObject({
    value: "Check costs",
  });
});

test.each([
  { ending: "published", onScreen: "only the draft" },
  { ending: "published", onScreen: "the draft" },
  { ending: "published", onScreen: "the published copy" },
  { ending: "discarded", onScreen: "only the draft" },
  { ending: "discarded", onScreen: "the draft" },
  { ending: "discarded", onScreen: "the published copy" },
])(
  "when the draft is $ending, the instruction on screen stays ($onScreen)",
  async ({ ending, onScreen }) => {
    const { discardRemotely, editRemotely, publishRemotely, refresh } =
      await mountWithInstructionBar({
        history: router.createMemoryHistory({
          initialEntries: [`${fileAddress(resource.path)}&draft=true`],
        }),
        changes: instructionsChanged,
        ownerUserId: "other",
        publishedFiles: [{ ...resource, content: "Published copy" }],
      });
    const type = async (value: string) =>
      fireEvent.change(await instructionField(resource.path), {
        target: { value },
      });
    const expectInstruction = async (value: string) =>
      expect(await instructionField(resource.path)).toMatchObject({ value });
    await type("On the draft");
    if (onScreen !== "only the draft") {
      showPublished();
      await screen.findByText("Published copy");
      await type("On the published copy");
    }
    if (onScreen === "the draft") {
      showDraft();
      await screen.findByText(resource.content);
    }
    const kept =
      onScreen === "the published copy"
        ? "On the published copy"
        : "On the draft";
    await expectInstruction(kept);

    if (ending === "published") {
      publishRemotely();
    } else {
      discardRemotely();
    }
    await refresh();
    await waitFor(() =>
      expect(
        [publishing.viewPublished, publishing.draftInProgress].some((name) =>
          Boolean(screen.queryByRole("button", { name })),
        ),
      ).toBe(false),
    );
    await expectInstruction(kept);

    editRemotely({
      draft: instructionsChanged,
      resources: [{ ...resource, content: "Next draft" }],
    });
    await refresh();
    if (onScreen === "the published copy") {
      await screen.findByRole("button", { name: publishing.draftInProgress });
      showDraft();
    }
    await screen.findByText("Next draft");
    await expectInstruction("");
    showPublished();
    await screen.findByRole("button", { name: publishing.draftInProgress });
    await expectInstruction(kept);
  },
);

test.each([
  { typedSince: undefined, left: "" },
  { typedSince: "Check costs", left: "Check costs" },
])(
  "a review that ends after the draft clears only what it sent (typed since: $typedSince)",
  ({ left, typedSince }) => {
    const instructions = createSkillFileInstructions();
    const files = [resource];
    followSkill(instructions, { files, reading: "draft" });
    const { result } = renderHook(() =>
      useFileInstruction(instructions, resource.id),
    );
    act(() => result.current[1]("Check dates"));
    const [, clearSent] = result.current;
    act(() => followSkill(instructions, { files, reading: "only" }));
    expect(result.current[0]).toBe("Check dates");
    if (typedSince !== undefined) {
      act(() => result.current[1](typedSince));
    }
    act(() => clearSent(""));
    expect(result.current[0]).toBe(left);
  },
);

test("a request for a rewrite that fails keeps the instruction", async () => {
  const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
  spies.push(toast);
  const { posts } = await mountWithInstructionBar({
    history: router.createMemoryHistory({
      initialEntries: [fileAddress(resource.path)],
    }),
    rewriteStatus: 422,
  });
  const input = await instructionField(resource.path);
  fireEvent.change(input, { target: { value: "Check dates" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(toast.mock.calls.length > 0).toBe(true));
  expect(posts).toEqual([`/v1/skills/${SKILL_ID}/resources/rewrite`]);
  expect(await instructionField(resource.path)).toMatchObject({
    value: "Check dates",
  });
});

test("an instruction is not shown to the next person in the same window", async () => {
  const { signIn } = await mountWithInstructionBar({
    history: router.createMemoryHistory({
      initialEntries: [fileAddress(resource.path)],
    }),
  });
  fireEvent.change(await instructionField(resource.path), {
    target: { value: "Check dates" },
  });
  signIn("next");
  await waitFor(() =>
    expect(Boolean(screen.queryByDisplayValue("Check dates"))).toBe(false),
  );
  expect(await instructionField(resource.path)).toMatchObject({ value: "" });
});

test.each(["accepted", "rejected", "conflict"])(
  "a file review (%s) affects only its own instruction",
  async (outcome) => {
    const history = router.createMemoryHistory({
      initialEntries: [fileAddress(second.path)],
    });
    const { requests } = await mountWithInstructionBar({
      history,
      withPair: true,
      resourceConflict: outcome === "conflict",
    });
    fireEvent.change(await instructionField(second.path), {
      target: { value: "Other file" },
    });
    await act(async () => history.push(fileAddress(resource.path)));
    const input = await instructionField(resource.path);
    fireEvent.change(input, { target: { value: "Check dates" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const review = await screen.findByRole("dialog");
    expect(review.textContent).toContain("Check dates");
    expect(requests[0]?.body).toMatchObject({
      path: resource.path,
      prompt: "Check dates",
    });
    if (outcome !== "rejected") {
      fireEvent.click(await within(review).findByText(messages.common.accept));
    }
    if (outcome === "conflict") {
      await screen.findByRole("alert");
    }
    if (outcome !== "accepted") {
      fireEvent.click(within(review).getByText(messages.skillHistory.reject));
    }
    await waitFor(() =>
      expect(Boolean(screen.queryByRole("dialog"))).toBe(false),
    );
    await act(async () => history.push(fileAddress(second.path)));
    expect(await instructionField(second.path)).toBe(
      screen.getByDisplayValue("Other file"),
    );
    await act(async () => history.push(fileAddress(resource.path)));
    expect(await instructionField(resource.path)).toMatchObject({
      value: outcome === "accepted" ? "" : "Check dates",
    });
  },
);

test("accepting an earlier review cannot clear a new instruction after reopening the file", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [fileAddress(resource.path)],
  });
  const save = Promise.withResolvers<undefined>();
  const toast = spyOn(stellaToast, "add").mockReturnValue("saved");
  spies.push(toast);
  const { requests } = await mountWithInstructionBar({
    history,
    withPair: true,
    holdChanges: save.promise,
  });
  const input = await instructionField(resource.path);
  fireEvent.change(input, { target: { value: "Check dates" } });
  fireEvent.keyDown(input, { key: "Enter" });
  fireEvent.click(await screen.findByText(messages.common.accept));
  await waitFor(() => expect(requests).toHaveLength(2));
  await act(async () => history.push(fileAddress(second.path)));
  await instructionField(second.path);
  await act(async () => history.push(fileAddress(resource.path)));
  const next = await instructionField(resource.path);
  fireEvent.change(next, { target: { value: "Check costs" } });
  save.resolve(undefined);
  await waitFor(() =>
    expect(
      toast.mock.calls.some(
        ([options]) => options.title === messages.common.saved,
      ),
    ).toBe(true),
  );
  expect(await instructionField(resource.path)).toBe(
    screen.getByDisplayValue("Check costs"),
  );
});

test("a skill that is no longer the reader's to open leaves nothing of it on the page or in its panel", async () => {
  const { answer, client } = mountWithEditor({
    opensText: false,
    history: router.createMemoryHistory({ initialEntries: [skillAddress] }),
    panelBeside: true,
  });
  await openTextOnPage();
  expect(await screen.findAllByRole("textbox")).not.toHaveLength(0);
  answer.readStatus = 404;
  await act(async () => {
    await client.invalidateQueries({ queryKey: knowledgeKeys.skills.root });
  });
  await waitFor(() => {
    expect(screen.queryAllByText(messages.publicTools.notFound).length).toBe(2);
  });
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("combobox")).toBeNull();
  // The breadcrumb leaves it to the page, and so does the citation check.
  expect(document.body.textContent).not.toContain("Clause review");
});

test("a file opens from its address, and Back returns to the instructions", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [skillAddress, fileAddress(resource.path)],
  });
  mountWithEditor({ history, withFile: true });
  await screen.findByDisplayValue(resource.content);
  expect(screen.getByText(resource.path)).toBeTruthy();
  await act(async () => {
    history.back();
  });
  await screen.findByDisplayValue("Instructions");
});

test("an address that moves to a file opens the text on the overview", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [skillAddress],
  });
  mountWithEditor({ history, withFile: true });
  const text = await screen.findByDisplayValue("Instructions");
  expect(text.closest("[hidden]")).not.toBeNull();
  await act(async () => {
    history.push(fileAddress(resource.path));
  });
  const file = await screen.findByDisplayValue(resource.content);
  expect(file.closest("[hidden]")).toBeNull();
});

test("another file opens once the text typed in this one is saved", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [`${skillAddress}?fullScreen=true`],
  });
  const { patches, requests } = mountWithEditor({ history, withFile: true });
  fireEvent.change(await screen.findByDisplayValue("Instructions"), {
    target: { value: "New instructions" },
  });
  await act(async () => {
    history.push(fileAddress(resource.path));
  });
  fireEvent.change(await screen.findByDisplayValue(resource.content), {
    target: { value: "New notes" },
  });
  expect(patches.at(-1)?.body).toMatchObject({ body: "New instructions" });

  await act(async () => {
    history.push(skillAddress);
  });
  await screen.findByDisplayValue("New instructions");
  expect(requests.at(-1)?.body).toMatchObject({
    content: "New notes",
    path: resource.path,
  });
});

test("the instructions stay on screen when they cannot be saved", async () => {
  const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
  spies.push(toast);
  const history = router.createMemoryHistory({
    initialEntries: [skillAddress],
  });
  mountWithEditor({ history, patchStatus: 500, withFile: true });
  const editor = await screen.findByDisplayValue("Instructions");
  fireEvent.change(editor, { target: { value: "New instructions" } });
  await act(async () => {
    history.push(fileAddress(resource.path));
  });
  // Said once: in the notice above the text, not in a toast as well.
  await screen.findByText(notSaved("SKILL.md"));
  expect(toast).not.toHaveBeenCalled();
  expect(history.location.search).toBe("");
  expect(screen.getByDisplayValue("New instructions")).toBe(editor);
});

test("leaving the page saves the text on the way", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [skillAddress],
  });
  const { patches } = mountWithEditor({ history });
  fireEvent.change(await screen.findByDisplayValue("Instructions"), {
    target: { value: "New instructions" },
  });
  await act(async () => {
    history.push(ELSEWHERE);
  });
  await waitFor(() => expect(history.location.pathname).toBe(ELSEWHERE));
  expect(patches.map(({ body }) => body)).toMatchObject([
    { body: "New instructions" },
  ]);
});

test("the page is not left with text that cannot be saved, unless told to", async () => {
  spies.push(spyOn(stellaToast, "add").mockReturnValue("failure"));
  const history = router.createMemoryHistory({
    initialEntries: [skillAddress],
  });
  mountWithEditor({ history, patchStatus: 500 });
  const editor = await screen.findByDisplayValue("Instructions");
  fireEvent.change(editor, { target: { value: "New instructions" } });
  await act(async () => {
    history.push(ELSEWHERE);
  });
  fireEvent.click(
    await screen.findByRole("button", {
      name: messages.common.goBackToEditing,
    }),
  );
  await waitFor(() =>
    expect(
      Boolean(screen.queryByText(messages.common.leaveUnsavedDescription)),
    ).toBe(false),
  );
  expect(history.location.pathname).toBe(skillAddress);
  expect(screen.getByDisplayValue("New instructions")).toBe(editor);

  await act(async () => {
    history.push(ELSEWHERE);
  });
  fireEvent.click(
    await screen.findByRole("button", {
      name: messages.common.leaveUnsavedAction,
    }),
  );
  await waitFor(() => expect(history.location.pathname).toBe(ELSEWHERE));
});

test.each([
  { address: skillAddress, text: "Instructions" },
  { address: `${skillAddress}?file=${resource.path}`, text: resource.content },
])("text counts as unsaved from the first key at $address", async (at) => {
  spies.push(
    spyOn(markdown, "MarkdownHybridEditor").mockImplementation(
      ({ changeEmission, label, markdown: value, onMarkdownChange }) => (
        <textarea
          aria-label={label}
          defaultValue={value}
          dir={contentDir(value)}
          onChange={({ currentTarget: { value: next } }) => {
            // The editor reports later unless told otherwise.
            if (changeEmission === "immediate") {
              onMarkdownChange(next);
            }
          }}
        />
      ),
    ),
  );
  mount({
    history: router.createMemoryHistory({ initialEntries: [at.address] }),
    withFile: true,
  });
  const editor = await screen.findByDisplayValue(at.text);
  expect(hasUnsavedWork()).toBe(false);
  fireEvent.change(editor, { target: { value: "Typed" } });
  expect(hasUnsavedWork()).toBe(true);
});

test("text held back by a colleague's change keeps no other file closed", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [fileAddress(resource.path)],
  });
  mountWithEditor({ history, resourceConflict: true, withFile: true });
  fireEvent.change(await screen.findByDisplayValue(resource.content), {
    target: { value: "New notes" },
  });
  await act(async () => {
    history.push(skillAddress);
  });
  await screen.findByDisplayValue("Instructions");
  await expectNotSaved("příloha.md");

  await act(async () => {
    history.back();
  });
  expect(await screen.findByDisplayValue("New notes")).toBeTruthy();
});

test("the latest version of a file comes in once the person says so", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [fileAddress(resource.path)],
  });
  const { editRemotely } = mountWithEditor({
    history,
    resourceConflict: true,
    withFile: true,
  });
  const editor = await screen.findByDisplayValue(resource.content);
  editRemotely({
    copyVersion: "copy-9",
    resources: [{ ...resource, content: "Their notes" }],
    updatedAt: "2026-01-01T00:00:02.000Z",
  });
  fireEvent.change(editor, { target: { value: "New notes" } });
  await expectNotSaved("příloha.md");

  const asked = await loadLatest();
  fireEvent.click(
    asked.getByRole("button", { name: messages.common.goBackToEditing }),
  );
  await waitFor(() =>
    expect(Boolean(screen.queryByRole("alertdialog"))).toBe(false),
  );
  expect(screen.getByDisplayValue("New notes")).toBeTruthy();
  expect(hasUnsavedWork()).toBe(true);

  const askedAgain = await loadLatest();
  fireEvent.click(
    askedAgain.getByRole("button", { name: textConflict.loadLatest }),
  );
  expect(await screen.findByDisplayValue("Their notes")).toBeTruthy();
  await waitFor(() => expect(Boolean(screen.queryByRole("alert"))).toBe(false));
  expect(hasUnsavedWork()).toBe(false);
});

test("a file that left the skill says so", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [fileAddress("references/gone.md")],
  });
  mountWithEditor({ history, withFile: true });
  expect(
    await screen.findByText(
      messages.knowledge.agentSkills.fileSwitcher.missing,
    ),
  ).toBeTruthy();
});

test("the empty proposal list has one message and no empty notes section", async () => {
  mountWithEditor({ changes: instructionsChanged });
  await openReview();
  expect(
    await screen.findByText(messages.skillHistory.noProposals),
  ).toBeTruthy();
  expect(screen.queryByText(messages.common.notes)).toBeNull();
  await press(document.body, "Escape");
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.actions }),
  );
  expect(await screen.findAllByRole("menuitem")).not.toHaveLength(0);
  expect(screen.queryAllByRole("menuitemcheckbox")).toHaveLength(0);
  await press(document.body, "Escape");
});

test("opening a file leaves the settings for its text", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [skillAddress],
  });
  mountWithEditor({ history, withFile: true });
  await openTextOnPage();
  await screen.findByDisplayValue("Instructions");
  await openSettings();
  await act(async () => {
    history.push(fileAddress(resource.path));
  });
  await screen.findByDisplayValue(resource.content);
  await act(async () => {
    history.push(skillAddress);
  });
  await screen.findByDisplayValue("Instructions");
});

test("the skill is renamed from its menu, in the settings", async () => {
  mount();
  expect(
    screen.queryByRole("textbox", { name: messages.common.name }),
  ).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.actions }),
  );
  fireEvent.click(
    await screen.findByRole("menuitem", { name: messages.common.rename }),
  );
  const name = await screen.findByRole("textbox", {
    name: messages.common.name,
  });
  await waitFor(() => expect(document.activeElement === name).toBe(true));
});

test("renaming from full screen leaves it in the address too", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [`${skillAddress}?fullScreen=true`],
  });
  mountWithEditor({ history });
  await screen.findByRole("button", fullScreenButton.leave);
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.actions }),
  );
  fireEvent.click(
    await screen.findByRole("menuitem", { name: messages.common.rename }),
  );
  await waitFor(() => expect(history.location.search).toBe("?view=settings"));
  expect(
    screen.getByRole("textbox", { name: messages.common.name }),
  ).toBeDefined();
});

test("a reader is not offered to rename the skill", async () => {
  mount({ ownerUserId: "someone-else" });
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.actions }),
  );
  await screen.findByRole("menu");
  expect(
    screen.queryByRole("menuitem", { name: messages.common.rename }),
  ).toBeNull();
});

test("the views give way to the button back while a file fills the page", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [skillAddress],
  });
  mountWithEditor({ history });
  await openTextOnPage();
  const view = { name: messages.common.edit };
  await screen.findByRole("tab", view);
  fireEvent.click(screen.getByRole("button", fullScreenButton.enter));
  const leave = await screen.findByRole("button", fullScreenButton.leave);
  expect(document.activeElement).toBe(leave);
  expect(screen.queryByRole("tab", view)).toBeNull();
  expect(screen.queryByRole("button", fullScreenButton.enter)).toBeNull();
});

test("a file is renamed once the text typed into it is saved", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [fileAddress(resource.path)],
  });
  const { requests } = mountWithEditor({ history, withFile: true });
  fireEvent.change(await screen.findByDisplayValue(resource.content), {
    target: { value: "Typed before the move" },
  });
  drag(screen.getByRole("button", { name: "references" }))();
  await waitFor(() =>
    expect(requests.map(({ body }) => body)).toEqual([
      {
        content: "Typed before the move",
        expectedCopyVersion: "copy-1",
        path: resource.path,
      },
      {
        expectedCopyVersion: "copy-2",
        newPath: "references/příloha.md",
        oldPath: resource.path,
      },
    ]),
  );
  await waitFor(() =>
    expect(new URLSearchParams(history.location.search).get("file")).toBe(
      "references/příloha.md",
    ),
  );
  await screen.findByDisplayValue("Typed before the move");
});

test("a moved file is named as such at once, before the skill is read again", async () => {
  const read = Promise.withResolvers<undefined>();
  mountWithEditor({ holdDetailRead: read.promise, withFile: true });
  const label = messages.knowledge.agentSkills.publishing.fileRenamed;
  await screen.findByRole("button", { name: "references" });
  expect(screen.queryByText(label)).toBeNull();
  drag(screen.getByRole("button", { name: "references" }))();
  try {
    await screen.findByText(label);
    // The move is the first unpublished change, so it can be published now.
    expect(
      Boolean(screen.queryByRole("button", { name: publishing.publish })),
    ).toBe(true);
  } finally {
    read.resolve(undefined);
  }
});

test("a file moved back to where it is published has nothing to publish", () => {
  const read = {
    body: "Instructions",
    copyVersion: "copy-1",
    ...publishedAsRead,
    resources: [{ path: "a.md", content: "A" }],
  };
  const move = (skill: typeof read, from: string, to: string) =>
    withMovedFiles(skill, {
      editorId: user.id,
      movedAt: SAVED_AT,
      write: {
        copyVersion: `${skill.copyVersion}-moved`,
        expectedCopyVersion: skill.copyVersion,
        moves: new Map([[from, to]]),
        replaced: [],
        rewritten: [],
      },
    });
  const there = move(read, "a.md", "b.md");
  expect(there.draft?.files.map(({ change, path }) => [change, path])).toEqual([
    ["renamed", "b.md"],
  ]);
  const back = move(there, "b.md", "a.md");
  expect(back.draft).toBeNull();
});

test("a skill is published with the text typed just before", async () => {
  const { patches, requests } = mountWithEditor({ publication: "unpublished" });
  fireEvent.change(await screen.findByDisplayValue("Instructions"), {
    target: { value: "Typed last" },
  });
  // Publishing waits for the save it can see; the text goes first.
  await waitFor(() => expect(patches).toHaveLength(1));
  const publish = () =>
    screen.getByRole("button", { name: publishing.publish });
  await waitFor(() =>
    expect(publish().matches(":disabled, [aria-disabled='true']")).toBe(false),
  );
  fireEvent.click(publish());
  await waitFor(() =>
    expect(requests.map(({ body }) => body)).toEqual([
      { conflict: "refuse", expectedCopyVersion: "copy-2" },
    ]),
  );
});

const notSaved = (name: string) =>
  messages.knowledge.agentSkills.fileSwitcher.notSaved.replace(
    "{name}",
    () => name,
  );
const editDescription = () => {
  const label = { name: messages.common.description };
  const edit = screen.queryByRole("button", label);
  if (edit) {
    fireEvent.click(edit);
  }
  return screen.getByRole("textbox", label);
};
const descriptionField = async () => {
  await screen.findByRole("tab", {
    name: messages.common.edit,
    selected: true,
  });
  return editDescription();
};

test("returning to Edit leaves the description closed until requested", async () => {
  mount();
  await openConfigure();
  editDescription();
  await openSettings();
  await openConfigure();
  expect(
    screen.getByRole("button", { name: messages.common.description }),
  ).toBeTruthy();
});

test("Back while typing keeps the description and leaving saves it without a blur", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [skillAddress],
  });
  const { patches } = mountWithEditor({ history });
  await openTextOnPage();
  const field = await descriptionField();
  field.focus();
  const description = "Typed before Back";
  fireEvent.change(field, { target: { value: description } });
  await act(async () => history.back());
  await screen.findByRole("tabpanel", { name: overviewName });
  await screen.findByText(description);
  await act(async () => {
    history.push(ELSEWHERE);
  });
  await waitFor(() => expect(history.location.pathname).toBe(ELSEWHERE));
  expect(patches.map(({ body }) => textIn(body, "description"))).toEqual([
    description,
  ]);
});

test("the page is not left with a description that cannot be saved, unless told to", async () => {
  const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
  spies.push(toast);
  const history = router.createMemoryHistory({
    initialEntries: [skillAddress],
  });
  mountWithEditor({ history, patchStatus: 500 });
  await openTextOnPage();
  const field = await descriptionField();
  fireEvent.change(field, { target: { value: "Typed description" } });
  fireEvent.blur(field);
  await screen.findByText(notSaved(messages.common.description));
  expect(toast).not.toHaveBeenCalled();
  await act(async () => {
    history.push(ELSEWHERE);
  });
  fireEvent.click(
    await screen.findByRole("button", {
      name: messages.common.goBackToEditing,
    }),
  );
  await waitFor(() =>
    expect(
      Boolean(screen.queryByText(messages.common.leaveUnsavedDescription)),
    ).toBe(false),
  );
  expect(history.location.pathname).toBe(skillAddress);
  expect(screen.getByDisplayValue("Typed description")).toBe(field);
  await act(async () => {
    history.push(ELSEWHERE);
  });
  fireEvent.click(
    await screen.findByRole("button", {
      name: messages.common.leaveUnsavedAction,
    }),
  );
  await waitFor(() => expect(history.location.pathname).toBe(ELSEWHERE));
});

const isReadOnly = (field: HTMLElement) => field.hasAttribute("readonly");

/** The skill's page with a description typed into the focused field. */
const typeDescriptionOnPage = async (options: MountOptions) => {
  const history = router.createMemoryHistory({
    initialEntries: [skillAddress],
  });
  const page = mountWithEditor({ ...options, history });
  await openTextOnPage();
  const field = await descriptionField();
  expect(isReadOnly(field)).toBe(false);
  field.focus();
  fireEvent.change(field, { target: { value: "Typed description" } });
  return {
    ...page,
    field,
    goElsewhere: async () =>
      await act(async () => {
        history.push(ELSEWHERE);
      }),
    history,
  };
};

test("the details take no more text from the leaving save until the next page stands", async () => {
  const saving = Promise.withResolvers<undefined>();
  const loading = Promise.withResolvers<undefined>();
  const { field, goElsewhere, history, patches } = await typeDescriptionOnPage({
    holdDescription: saving.promise,
    nextPage: loading.promise,
  });
  try {
    await goElsewhere();
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(history.location.pathname).toBe(skillAddress);
    expect(isReadOnly(field)).toBe(true);
    expect(isDisabledControl(field)).toBe(false);
    expect(document.activeElement).toBe(field);

    await act(async () => saving.resolve(undefined));
    await waitFor(() => expect(history.location.pathname).toBe(ELSEWHERE));
    expect(field.isConnected).toBe(true);
    expect(isReadOnly(field)).toBe(true);
    expect(document.activeElement).toBe(field);
  } finally {
    saving.resolve(undefined);
    await act(async () => loading.resolve(undefined));
  }
  await screen.findByText(NEXT_PAGE);
  expect(field.isConnected).toBe(false);
  expect(patches.map(({ body }) => textIn(body, "description"))).toEqual([
    "Typed description",
  ]);
});

test("the name and the command take no more text while the next page loads", async () => {
  const loading = Promise.withResolvers<undefined>();
  const history = router.createMemoryHistory({
    initialEntries: [skillAddress],
  });
  mountWithEditor({ history, nextPage: loading.promise });
  await openSettings();
  const fields = [
    await screen.findByRole("textbox", { name: messages.common.name }),
    screen.getByRole("textbox", {
      name: messages.knowledge.skills.commandLabel,
    }),
  ];
  expect(fields.map(isReadOnly)).toEqual([false, false]);
  try {
    await act(async () => {
      history.push(ELSEWHERE);
    });
    await waitFor(() => expect(fields.map(isReadOnly)).toEqual([true, true]));
    expect(fields.map((field) => field.isConnected)).toEqual([true, true]);
  } finally {
    await act(async () => loading.resolve(undefined));
  }
  await screen.findByText(NEXT_PAGE);
});

test.each([
  {
    ending: "is refused",
    settle: ({ resolve }: PromiseWithResolvers<undefined>) =>
      resolve(undefined),
  },
  {
    ending: "runs into its time limit",
    settle: ({ reject }: PromiseWithResolvers<undefined>) =>
      reject(new DOMException("The request timed out", "TimeoutError")),
  },
])(
  "the details take text again when the leaving save $ending",
  async ({ settle }) => {
    spies.push(spyOn(stellaToast, "add").mockReturnValue("failure"));
    const saving = Promise.withResolvers<undefined>();
    const { field, goElsewhere, history, patches } =
      await typeDescriptionOnPage({
        holdDescription: saving.promise,
        // Nothing of it is stored in either case.
        patchStatus: 500,
      });
    await goElsewhere();
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(isReadOnly(field)).toBe(true);
    await act(async () => settle(saving));
    const stay = await screen.findByRole("button", {
      name: messages.common.goBackToEditing,
    });
    expect(isReadOnly(field)).toBe(false);
    fireEvent.click(stay);
    await waitFor(() =>
      expect(
        Boolean(screen.queryByText(messages.common.leaveUnsavedDescription)),
      ).toBe(false),
    );
    expect(history.location.pathname).toBe(skillAddress);
    expect(isReadOnly(field)).toBe(false);
  },
);

test("the details take text again after Back while the next page loads", async () => {
  const loading = Promise.withResolvers<undefined>();
  const { field, goElsewhere, history } = await typeDescriptionOnPage({
    nextPage: loading.promise,
  });
  try {
    await goElsewhere();
    await waitFor(() => expect(history.location.pathname).toBe(ELSEWHERE));
    await waitFor(() => expect(isReadOnly(field)).toBe(true));
    await act(async () => history.back());
    await waitFor(() => expect(isReadOnly(field)).toBe(false));
    expect(history.location.pathname).toBe(skillAddress);
    expect(field.isConnected).toBe(true);
  } finally {
    await act(async () => loading.resolve(undefined));
  }
  expect(isReadOnly(field)).toBe(false);
});

test("the details take text again on the way back from a page that failed", async () => {
  const loading = Promise.withResolvers<undefined>();
  const { field, goElsewhere, history } = await typeDescriptionOnPage({
    nextPage: loading.promise,
  });
  await goElsewhere();
  await waitFor(() => expect(isReadOnly(field)).toBe(true));
  await act(async () =>
    loading.reject(new DOMException("No connection", "NetworkError")),
  );
  await screen.findByText(NEXT_PAGE_FAILED);
  expect(field.isConnected).toBe(false);
  await act(async () => history.back());
  await openTextOnPage();
  const again = await descriptionField();
  await waitFor(() => expect(isReadOnly(again)).toBe(false));
});

/** How often a field became read-only, or stopped being it, during the run:
 *  one drawn read-only and opened at once counts too. */
const locksDuring = async (run: () => Promise<void>) => {
  const seen: MutationRecord[] = [];
  const locks = new MutationObserver((records) => {
    seen.push(...records);
  });
  locks.observe(document, {
    attributeFilter: ["readonly"],
    attributes: true,
    subtree: true,
  });
  try {
    await run();
  } finally {
    seen.push(...locks.takeRecords());
    locks.disconnect();
  }
  return seen.length;
};

test("the details take text from the first moment on the way to the page", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [`${skillAddress}?view=settings`],
  });
  mountWithEditor({ history });
  const label = { name: messages.common.name };
  await screen.findByRole("textbox", label);
  await act(async () => {
    history.push(ELSEWHERE);
  });
  await screen.findByText(NEXT_PAGE);
  const locks = await locksDuring(async () => {
    await act(async () => {
      history.back();
    });
    const field = await screen.findByRole("textbox", label);
    expect(isReadOnly(field)).toBe(false);
  });
  expect(locks).toBe(0);
});

test("another address of the same skill never locks the details", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [`${skillAddress}?view=settings`],
  });
  const ownPage: MountOptions["ownPage"] = {};
  mountWithEditor({ history, ownPage });
  const field = await screen.findByRole("textbox", {
    name: messages.common.name,
  });
  expect(isReadOnly(field)).toBe(false);
  const locks = await locksDuring(async () => {
    const opening = Promise.withResolvers<undefined>();
    ownPage.waitsFor = opening.promise;
    await act(async () => {
      history.push(`${skillAddress}/?view=settings&draft=true`);
    });
    // On the way, with the page still up at its new address.
    expect(history.location.pathname).toBe(`${skillAddress}/`);
    expect(isReadOnly(field)).toBe(false);
    await act(async () => opening.resolve(undefined));
  });
  expect(locks).toBe(0);
  expect(field.isConnected).toBe(true);
  expect(isReadOnly(field)).toBe(false);
});

test("the details take no text once the address is another skill's", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [`${skillAddress}?view=settings`],
  });
  mountWithEditor({ history });
  const field = await screen.findByRole("textbox", {
    name: messages.common.name,
  });
  expect(isReadOnly(field)).toBe(false);
  await act(async () => {
    history.push(`/knowledge/tools_/skills/${OTHER_SKILL_ID}`);
  });
  await waitFor(() => expect(isReadOnly(field)).toBe(true));
});

test.each([
  { ending: "refused", patchStatus: 500 },
  { ending: "through", patchStatus: 200 },
])(
  "the details take no text while a session change saves them, and again once that is $ending",
  async ({ patchStatus }) => {
    spies.push(spyOn(stellaToast, "add").mockReturnValue("failure"));
    const saving = Promise.withResolvers<undefined>();
    const { field, patches } = await typeDescriptionOnPage({
      holdDescription: saving.promise,
      patchStatus,
    });
    const saves = openWorkNow().flatMap((work) =>
      work.asks === "when-not-saved" && work.isUnsaved() ? [work.save] : [],
    );
    expect(saves).toHaveLength(1);
    let isSaved: boolean[] = [];
    const change = act(async () => {
      isSaved = await Promise.all(saves.map(async (save) => await save()));
    });
    await waitFor(() => expect(patches).toHaveLength(1));
    await waitFor(() => expect(isReadOnly(field)).toBe(true));
    saving.resolve(undefined);
    await change;
    expect(isSaved).toEqual([patchStatus === 200]);
    expect(isReadOnly(field)).toBe(false);
  },
);

test("stays as today: the details take text while Publish saves them", async () => {
  const saving = Promise.withResolvers<undefined>();
  const { patches } = mountWithEditor({
    holdDescription: saving.promise,
    publication: "unpublished",
  });
  const field = await descriptionField();
  fireEvent.change(field, { target: { value: "Typed description" } });
  try {
    fireEvent.click(screen.getByRole("button", { name: publishing.publish }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(isReadOnly(field)).toBe(false);
  } finally {
    await act(async () => saving.resolve(undefined));
  }
});

test("a description that fails after its page closed is told in a toast, beside an open side panel", async () => {
  const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
  spies.push(toast);
  const hold = Promise.withResolvers<undefined>();
  const { closePage, patches } = mountWithEditor({
    holdDescription: hold.promise,
    panelBeside: true,
    patchStatus: 500,
    withFile: true,
  });
  try {
    const field = await descriptionField();
    fireEvent.change(field, { target: { value: "Typed description" } });
    fireEvent.blur(field);
    await waitFor(() => expect(patches).toHaveLength(1));
    closePage();
    expect(toast).not.toHaveBeenCalled();
  } finally {
    hold.resolve(undefined);
  }
  await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
});

test.each([
  { conflict: "version", field: messages.common.description, said: undefined },
  {
    conflict: "command",
    field: messages.knowledge.skills.commandLabel,
    said: messages.knowledge.skills.commandConflict,
  },
] as const)(
  "a $conflict conflict that arrives after the page closed names the field in a toast",
  async ({ conflict, field, said }) => {
    const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
    spies.push(toast);
    const hold = Promise.withResolvers<undefined>();
    const { closePage, patches } = mountWithEditor({
      holdDescription: hold.promise,
      panelBeside: true,
      patchConflict: conflict,
      patchStatus: 409,
      withFile: true,
    });
    try {
      if (conflict === "command") {
        await openSettings();
      }
      const input =
        conflict === "command"
          ? await screen.findByRole("textbox", { name: field })
          : editDescription();
      fireEvent.change(input, { target: { value: "typed-text" } });
      fireEvent.blur(input);
      await waitFor(() => expect(patches).toHaveLength(1));
      closePage();
      expect(toast).not.toHaveBeenCalled();
    } finally {
      hold.resolve(undefined);
    }
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(toast.mock.calls.at(0)?.at(0)).toMatchObject({
      description: said,
      title: notSaved(field),
      type: "error",
    });
  },
);

test("a skill is published with the description typed just before, or not at all", async () => {
  spies.push(spyOn(stellaToast, "add").mockReturnValue("failure"));
  const { answer, patches, requests } = mountWithEditor({
    patchStatus: 500,
    publication: "unpublished",
  });
  // The field keeps the focus: nothing has saved it yet.
  fireEvent.change(await descriptionField(), {
    target: { value: "Typed description" },
  });
  const publish = () =>
    screen.getByRole("button", { name: publishing.publish });
  fireEvent.click(publish());
  await screen.findByText(notSaved(messages.common.description));
  await waitFor(() => expect(isDisabledControl(publish())).toBe(false));
  expect(requests).toEqual([]);

  answer.patchStatus = 200;
  fireEvent.click(publish());
  await waitFor(() =>
    expect(requests.map(({ body }) => body)).toEqual([
      { conflict: "refuse", expectedCopyVersion: "copy-2" },
    ]),
  );
  expect(patches.map(({ body }) => textIn(body, "description"))).toEqual([
    "Typed description",
    "Typed description",
  ]);
  await waitFor(() => expect(Boolean(screen.queryByRole("alert"))).toBe(false));
});

test("an emptied name is not passed over by Publish", async () => {
  const { patches, requests } = mountWithEditor({
    publication: "unpublished",
  });
  await openSettings();
  fireEvent.change(
    await screen.findByRole("textbox", { name: messages.common.name }),
    { target: { value: " " } },
  );
  fireEvent.click(screen.getByRole("button", { name: publishing.publish }));
  await screen.findByText(notSaved(messages.common.name));
  expect([...patches, ...requests]).toEqual([]);
});

test.each([{ isText: true }, { isText: false }])(
  "after a failed save the person can try again, publish or discard (instructions: $isText)",
  async ({ isText }) => {
    spies.push(spyOn(stellaToast, "add").mockReturnValue("failure"));
    const navigate = mock(async () => undefined);
    spies.push(spyOn(router, "useNavigate").mockReturnValue(navigate));
    const { answer, requests } = mountWithEditor({
      changes: instructionsChanged,
      draftBody: "Rewritten instructions",
      patchStatus: 500,
    });
    const name = isText ? "SKILL.md" : messages.common.description;
    const type = async (value: string) => {
      const field = isText
        ? await screen.findByRole("textbox", {
            name: messages.markdownEditor.rawLabel,
          })
        : await descriptionField();
      fireEvent.change(field, { target: { value } });
      fireEvent.blur(field);
    };
    const publish = () =>
      screen.getByRole("button", { name: publishing.publish });
    await type("Typed once");
    await screen.findByText(notSaved(name));
    await waitFor(() => expect(isDisabledControl(publish())).toBe(false));

    // Publish tries the save first, and stays when it fails again.
    fireEvent.click(publish());
    await waitFor(() => expect(isDisabledControl(publish())).toBe(true));
    await waitFor(() => expect(isDisabledControl(publish())).toBe(false));
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByText(notSaved(name))).toBeDefined();

    answer.patchStatus = 200;
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.tryAgain }),
    );
    await waitFor(() =>
      expect(Boolean(screen.queryByText(notSaved(name)))).toBe(false),
    );

    answer.patchStatus = 500;
    await type("Typed twice");
    await screen.findByText(notSaved(name));
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.actions }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", {
        name: messages.knowledge.playbooks.discardChanges,
      }),
    );
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: messages.knowledge.playbooks.discardChanges,
      }),
    );
    await waitFor(() =>
      expect(requests.map(({ method }) => method)).toEqual(["DELETE"]),
    );
    await waitFor(() =>
      expect(Boolean(screen.queryByDisplayValue("Typed twice"))).toBe(false),
    );
    expect(Boolean(screen.queryByRole("alert"))).toBe(false);
  },
);

test("the page says it is out of date only until it has read the skill again", async () => {
  spies.push(spyOn(stellaToast, "add").mockReturnValue("outdated"));
  const { answer, client } = mount({ resourceConflict: true, withFile: true });
  answer.readStatus = 500;
  fireEvent.click(fileButton());
  drag(screen.getByRole("button", { name: "references" }))();
  await screen.findByText(messages.errors.apiCodes.versionConflict);
  answer.readStatus = 200;
  await act(async () => {
    await client.refetchQueries({
      queryKey: skillDetailOptions(user.activeOrganizationId, user.id, SKILL_ID)
        .queryKey,
    });
  });
  await waitFor(() => expect(Boolean(screen.queryByRole("alert"))).toBe(false));
});

const proposalFromNotes = {
  id: toSafeId<"agentSkillProposal">("019a0000-0000-7000-8000-000000000201"),
  skillId: toSafeId<"agentSkill">(SKILL_ID),
  baseRevisionId: toSafeId<"agentSkillRevision">(
    "019a0000-0000-7000-8000-000000000202",
  ),
  baseBody: "Instructions",
  baseIsCurrent: true,
  authorId: toSafeId<"user">(user.id),
  body: "Instructions with sources",
  canReview: true,
  canSchedule: false,
  createdAt: SAVED_AT,
  decidedAt: null,
  lawCountry: null,
  lawSignalId: null,
  publishAt: null,
  resultRevisionId: null,
  reviewerId: null,
  status: "draft",
  summary: "Asks for sources.",
  takeOver: "available",
  updatedAt: SAVED_AT,
  writtenOn: null,
} satisfies ProposalDetail;

test("opening and closing a proposal keeps an unsent instruction in the bar", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [skillAddress],
  });
  await mountWithInstructionBar({ history, proposal: proposalFromNotes });
  const label = messages.knowledge.agentSkills.skillInstruction;
  const input = await screen.findByPlaceholderText(label);
  fireEvent.change(input, { target: { value: "Keep the dates unchanged" } });
  await act(async () => {
    history.push(`${skillAddress}?proposalId=${proposalFromNotes.id}`);
  });
  const back = await screen.findByRole("button", {
    name: messages.skillHistory.backToCurrent,
  });
  expect(screen.queryByPlaceholderText(label)).toBeNull();
  fireEvent.click(back);
  expect(await screen.findByPlaceholderText(label)).toBe(
    screen.getByDisplayValue("Keep the dates unchanged"),
  );
});

test("only other authors’ submitted proposals count as waiting for the editor", async () => {
  const { proposalGroups } =
    await import("@/components/inspector/skill-history/skill-history.logic");
  const colleague = toSafeId<"user">("019a0000-0000-7000-8000-000000000221");
  const change = { ...proposalFromNotes, authorId: colleague };
  const sent = { ...proposalFromNotes, status: "proposed" } as const;
  const incoming = { ...sent, authorId: colleague };
  const done = { ...change, status: "accepted" } as const;
  const items = [proposalFromNotes, change, sent, incoming, done];
  const groups = proposalGroups(items, user.id, true);
  expect(groups.waiting).toEqual([incoming]);
  expect(groups.mine).toEqual([proposalFromNotes]);
  expect(groups.sent).toEqual([sent]);
  expect(groups.others.get(colleague)).toEqual([change]);
  expect(groups.finished).toEqual([done]);
  expect(
    proposalGroups([proposalFromNotes, sent], user.id, false).waiting,
  ).toEqual([]);
});

const showWaitingProposal = (client: ReturnType<typeof mount>["client"]) => {
  const incoming = {
    ...proposalFromNotes,
    authorId: toSafeId<"user">("019a0000-0000-7000-8000-000000000221"),
    id: toSafeId<"agentSkillProposal">("019a0000-0000-7000-8000-000000000222"),
    status: "proposed",
    summary: "Check the dates.",
  } as const;
  act(() => {
    client.setQueryData(
      knowledgeKeys.skills.proposals(
        user.activeOrganizationId,
        user.id,
        SKILL_ID,
      ),
      { items: [proposalFromNotes, incoming], nextCursor: null },
    );
  });
  return incoming;
};

test.each([
  {
    origin: "authored",
    publication: "unpublished",
    proposalLabel: `${messages.skillHistory.proposals} · 1`,
    historyLabel: `${messages.common.history} · ${publishing.notPublished}`,
  },
  {
    origin: "bundled",
    publication: "published",
    proposalLabel: messages.skillHistory.proposals,
    historyLabel: messages.common.history,
  },
] as const)(
  "the phone menu starts with proposals then history for $origin skills",
  async ({ origin, publication, proposalLabel, historyLabel }) => {
    const matchMedia = window.matchMedia.bind(window);
    const phone = spyOn(window, "matchMedia").mockImplementation(() =>
      matchMedia("(max-width: 1px)"),
    );
    spies.push(phone);
    const { client } = mount({
      opensText: false,
      scope: "team",
      publication,
    });
    if (origin === "bundled") {
      client.setQueryData(
        skillDetailOptions(user.activeOrganizationId, user.id, SKILL_ID)
          .queryKey,
        (current) => current && { ...current, origin },
      );
    } else {
      showWaitingProposal(client);
    }
    await screen.findByRole("tab", { name: overviewName });
    expect(
      screen.queryByRole("button", {
        name: `${messages.skillHistory.proposals} 1`,
      }),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.actions }),
    );
    const historyItem = await screen.findByRole("menuitem", {
      name: historyLabel,
    });
    const items = screen.getAllByRole("menuitem");
    expect(items.at(0)).toBe(
      screen.getByRole("menuitem", { name: proposalLabel }),
    );
    expect(items.at(1)).toBe(historyItem);
  },
);

test("the header shows only proposals waiting for this editor, also in full screen", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [skillAddress],
  });
  const { client } = mountWithEditor({ history, scope: "team" });
  await openTextOnPage();
  const incoming = showWaitingProposal(client);
  const label = { name: `${messages.skillHistory.proposals} 1` };
  const button = await screen.findByRole("button", label);
  expect(button.closest('[data-slot="skill-header-controls"]')).toBeTruthy();
  fireEvent.click(screen.getByRole("button", fullScreenButton.enter));
  await screen.findByRole("button", fullScreenButton.leave);
  fireEvent.click(screen.getByRole("button", label));
  await screen.findByText(incoming.summary);
});

test("deleting a proposal refreshes the list and forgets the detail until its link opens again", async () => {
  const link = `${skillAddress}?proposalId=${proposalFromNotes.id}`;
  const history = router.createMemoryHistory({ initialEntries: [link] });
  const reply = Promise.withResolvers<undefined>();
  const { calls, client } = mountWithEditor({
    holdDelete: reply.promise,
    history,
    proposal: proposalFromNotes,
  });
  client.setQueryData(sessionOptions.queryKey, {
    session: {
      ...MEMBER_SESSION.session,
      userId: user.id,
      activeOrganizationId: user.activeOrganizationId,
    },
    user: { ...MEMBER_SESSION.user, id: user.id },
  });
  const list = `/v1/skills/${SKILL_ID}/proposals`;
  const reads = (path: string) =>
    calls.filter(
      ({ method, pathname }) => method === "GET" && pathname === path,
    );
  const detail = `${list}/${proposalFromNotes.id}`;
  const detailKey = knowledgeKeys.skills.proposal(
    user.activeOrganizationId,
    user.id,
    SKILL_ID,
    proposalFromNotes.id,
  );
  fireEvent.click(
    await screen.findByRole("button", { name: messages.common.delete }),
  );
  const question = await screen.findByRole("alertdialog");
  expect(question.textContent).toContain('Delete "Asks for sources"?');
  const before = reads(list).length;
  fireEvent.click(
    within(question).getByRole("button", {
      name: messages.skillHistory.deleteProposal,
    }),
  );
  await waitFor(() =>
    expect(
      calls.some(
        ({ method, pathname }) => method === "DELETE" && pathname === detail,
      ),
    ).toBe(true),
  );
  // The live change can reach this tab before the HTTP response.
  act(() => {
    createRealtimeRefreshScheduler(client).refresh(detailKey, undefined, {
      owner: captureSessionQueryOwner(client),
    });
  });
  expect(client.getQueryState(detailKey)?.isInvalidated).toBe(true);
  reply.resolve(undefined);
  await waitFor(() => expect(history.location.search).toBe("?view=text"));
  await waitFor(() => expect(reads(list)).toHaveLength(before + 1));
  expect(reads(detail)).toHaveLength(1);
  expect(client.getQueryState(detailKey)).toBeUndefined();
  await act(async () => {
    history.push(link);
  });
  await screen.findByText(messages.errors.apiCodes.skillProposalNotFound);
  expect(reads(detail)).toHaveLength(2);
  expect(screen.queryByDisplayValue(proposalFromNotes.body)).toBeNull();
});

test("taking over a proposal leaves a later tab selection alone", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [`${skillAddress}?proposalId=${proposalFromNotes.id}`],
  });
  const reply = Promise.withResolvers<undefined>();
  const { patches } = mountWithEditor({
    history,
    proposal: proposalFromNotes,
    holdTakeOver: reply.promise,
  });
  fireEvent.click(
    await screen.findByRole("button", { name: messages.skillHistory.takeOver }),
  );
  await waitFor(() => expect(patches).toHaveLength(1));
  await openSettings();
  reply.resolve(undefined);
  await waitFor(() => expect(history.location.search).toBe("?view=settings"));
  expect(
    screen.getByRole("tab", { name: messages.common.settings, selected: true }),
  ).toBeTruthy();
});

test("Back from a proposal returns to the tab where it was opened", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [`${skillAddress}?view=settings`],
  });
  const { client } = mountWithEditor({ history, proposal: proposalFromNotes });
  await screen.findByRole("tab", {
    name: messages.common.settings,
    selected: true,
  });
  act(() => {
    client.setQueryData(
      knowledgeKeys.skills.proposals(
        user.activeOrganizationId,
        user.id,
        SKILL_ID,
      ),
      { items: [proposalFromNotes], nextCursor: null },
    );
  });
  await openReview();
  fireEvent.click(await screen.findByText(proposalFromNotes.summary));
  await screen.findByRole("button", { name: messages.skillHistory.takeOver });
  await act(async () => {
    history.back();
  });
  await screen.findByRole("tab", {
    name: messages.common.settings,
    selected: true,
  });
});

test("the skill name labels its tabs", async () => {
  mount({ opensText: false });
  await screen.findByRole("tablist", { name: "Clause review" });
});

test("taking a proposal over shows the draft with its text and publishes nothing", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [`${skillAddress}?proposalId=${proposalFromNotes.id}`],
  });
  const { patches, requests } = mountWithEditor({
    history,
    proposal: proposalFromNotes,
  });

  fireEvent.click(
    await screen.findByRole("button", { name: messages.skillHistory.takeOver }),
  );

  await screen.findByDisplayValue(proposalFromNotes.body);
  expect(history.location.search).toBe("?view=text");
  expect(patches.map(({ body }) => body)).toEqual([
    {
      expectedCopyVersion: "copy-1",
      proposal: { expectedUpdatedAt: SAVED_AT, id: proposalFromNotes.id },
    },
  ]);
  expect(requests).toEqual([]);
});

test("the last words typed into a proposal are saved before it is taken over", async () => {
  const typed = "Instructions with sources and dates";
  const history = router.createMemoryHistory({
    initialEntries: [`${skillAddress}?proposalId=${proposalFromNotes.id}`],
  });
  // The editor holds text it has not handed on yet.
  const TypingEditor = ({
    ref,
  }: Parameters<typeof markdown.MarkdownHybridEditor>[0]) => {
    useImperativeHandle(ref, () => ({
      captureForSave: () => typed,
      currentMarkdown: () => typed,
      resetMarkdown: () => undefined,
      revealRange: () => undefined,
    }));
    return <div />;
  };
  spies.push(
    spyOn(markdown, "MarkdownHybridEditor").mockImplementation(TypingEditor),
  );
  const { calls } = mount({ history, proposal: proposalFromNotes });

  fireEvent.click(
    await screen.findByRole("button", { name: messages.skillHistory.takeOver }),
  );

  await waitFor(() => expect(history.location.search).toBe("?view=text"));
  const writes = calls.filter(({ method }) => method === "PATCH");
  expect(writes.map(({ pathname }) => pathname)).toEqual([
    `/v1/skills/${SKILL_ID}/proposals/${proposalFromNotes.id}`,
    `/v1/skills/${SKILL_ID}`,
  ]);
  expect(writes.at(0)?.text).toContain(typed);
});

const overviewName = messages.workspaces.views.layouts.overview;
test.each(["monitor", "tests", "invalid"])(
  "a reader opening ?view=%s stays on the overview",
  async (view) => {
    const history = router.createMemoryHistory({
      initialEntries: [`${skillAddress}?view=${view}`],
    });
    mountWithEditor({ history, ownerUserId: "other" });
    await screen.findByRole("tab", { name: overviewName, selected: true });
    expect(
      screen.queryByRole("tab", {
        name: messages.knowledge.agentSkills.tabMonitor,
      }),
    ).toBeNull();
    expect(
      screen.queryByRole("tab", {
        name: messages.knowledge.agentSkills.blindTests.title,
      }),
    ).toBeNull();
    await selectView(messages.workspaces.properties.chipText);
    expect(
      screen.queryByRole("button", { name: messages.common.description }),
    ).toBeNull();
    expect(
      screen.queryByRole("tab", { name: messages.common.edit }),
    ).toBeNull();
  },
);

test("overview rows open their named panels and history restores each selection", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [skillAddress],
  });
  mountWithEditor({ history });
  const { overview, blindTests } = messages.knowledge.agentSkills;
  fireEvent.click(await screen.findByText(overview.testNone));
  await screen.findByRole("tab", { name: blindTests.title, selected: true });
  expect(history.location.search).toBe("?view=tests");
  await selectView(overviewName);
  expect(history.location.search).toBe("");
  fireEvent.click(await screen.findByText(overview.audiencePrivate));
  await screen.findByRole("tabpanel", { name: messages.common.settings });
  expect(history.location.search).toBe("?view=settings");
  await act(async () => {
    history.back();
  });
  await screen.findByRole("tabpanel", { name: overviewName });
  await act(async () => {
    history.forward();
  });
  await screen.findByRole("tabpanel", { name: messages.common.settings });
});

test("unsaved instructions survive navigation and a refused save until retry", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [`${skillAddress}?view=text`],
  });
  const { answer, patches, posts } = mountWithEditor({
    history,
    patchStatus: 500,
  });
  const edit = await screen.findByRole("tab", {
    name: messages.common.edit,
    selected: true,
  });
  const field = await screen.findByDisplayValue("Instructions");
  const body = "Preserve the rent review deadline.";
  fireEvent.change(field, { target: { value: body } });
  await openSettings();
  await act(async () => {
    history.back();
  });
  await screen.findByRole("tab", {
    name: messages.common.edit,
    selected: true,
  });
  expect(screen.getByDisplayValue(body)).toBe(field);
  await screen.findByText(notSaved("SKILL.md"));
  await act(async () => {
    history.forward();
  });
  await screen.findByRole("tab", {
    name: messages.common.settings,
    selected: true,
  });
  await selectView(messages.knowledge.agentSkills.tabMonitor);
  await selectView(messages.knowledge.agentSkills.blindTests.title);
  await selectView(overviewName);
  fireEvent.click(edit);
  await screen.findByRole("tab", {
    name: messages.common.edit,
    selected: true,
  });
  expect(screen.getByDisplayValue(body)).toBe(field);
  answer.patchStatus = 200;
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.tryAgain }),
  );
  await waitFor(() =>
    expect(Boolean(screen.queryByText(notSaved("SKILL.md")))).toBe(false),
  );
  expect(patches.map(({ body: patch }) => textIn(patch, "body"))).toEqual([
    body,
    body,
  ]);
  expect(posts).toEqual([]);
});

test("a direct monitoring link shows failed reads without an empty trend", async () => {
  const history = router.createMemoryHistory({
    initialEntries: [`${skillAddress}?view=monitor`],
  });
  const { client } = mount({ history });
  const { monitor, tabMonitor } = messages.knowledge.agentSkills;
  await screen.findByRole("tabpanel", { name: tabMonitor });
  await screen.findByText(monitor.emptyActivity);
  client.setQueryData(
    skillMonitorOptions(user.activeOrganizationId, user.id, SKILL_ID, 7)
      .queryKey,
    { ...UNUSED_SKILL, windowDays: 7, errorReads: 2 },
  );
  await screen.findByText(monitor.contextUsage);
  expect(screen.queryByText(monitor.engagement)).toBeNull();
  expect(screen.queryByText(monitor.emptyActivity)).toBeNull();
});

test.each([
  { uses: 0, users: 0, reads: 4 },
  { uses: 2, users: 1, reads: 0 },
])(
  "the use chart follows $uses uses and $users users with $reads reads",
  async ({ uses, users, reads }) => {
    const history = router.createMemoryHistory({
      initialEntries: [`${skillAddress}?view=monitor`],
    });
    const { client } = mount({ history });
    const { monitor } = messages.knowledge.agentSkills;
    await screen.findByText(monitor.emptyActivity);
    client.setQueryData(
      skillMonitorOptions(user.activeOrganizationId, user.id, SKILL_ID, 7)
        .queryKey,
      {
        ...UNUSED_SKILL,
        windowDays: 7,
        totalReads: reads,
        totalUses: uses,
        uniqueUsers: users,
        dailyTrend: [{ date: "2026-01-30", contextReads: 0, uses, users }],
      },
    );
    await screen.findByText(monitor.contextUsage);
    expect(Boolean(screen.queryByText(monitor.engagement))).toBe(uses > 0);
  },
);
