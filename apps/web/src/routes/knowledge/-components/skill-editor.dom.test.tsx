import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import {
  MARKDOWN_MIME_TYPE,
  PDF_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import type { OrganizationAIAvailability } from "@stll/api-contract/organization-ai-availability";
import { ZipArchive } from "@stll/docx-core/zip";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import type { WebApiRoutes } from "@/lib/api-contract";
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
const { useImperativeHandle, useState } = await import("react");
const { contentDir } = await import("@stll/ui/use-content-dir");
const { stellaToast } = await import("@stll/ui/toast");
const { act, cleanup, fireEvent, render, renderHook, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AIAvailabilityProvider } = await import("@/components/require-ai-key");
const { aiAvailabilityOptions } =
  await import("@/lib/organization/ai-config-queries");
const { roleOptions } = await import("@/lib/auth-queries");
const { skillDetailOptions, skillProposalsOptions, skillRevisionsOptions } =
  await import("@/lib/knowledge/queries");
const { organizationOptions } = await import("@/lib/organization/queries");
const { toSafeId } = await import("@/lib/safe-id");
const { workspacesNavigationOptions } =
  await import("@/lib/workspaces/queries");
const markdown = await import("@stll/markdown-editor");
const { acknowledgeSkillFile, useSkillWrites } =
  await import("@/components/inspector/skill-history/use-skill-writes");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { SkillResourcePanel } =
  await import("@/components/inspector/skill-resource-panel");
const { SkillEditor } = await import("./skill-editor");
const { withSavedSkillText } = await import("./skill-open-files");

const SKILL_ID = "019a0000-0000-7000-8000-000000000101";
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

type Invocation = SkillDetail["invocation"];

const BOUND_MATTER_ID = toSafeId<"workspace">(
  "00000000-0000-7000-8000-0000000000a1",
);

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
    slug: "clause-review",
    name: "Clause review",
    description: "Checks clauses against the house rules.",
    version: null,
    license: null,
    compatibility: null,
    sourceUrl: null,
    contentHash: "hash",
    enabled: true,
    invocation,
    ...binding,
    body: "Instructions",
    command: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    resources: [],
  }) satisfies SkillDetail;

type PatchRequest = { method: string; pathname: string; body: unknown };

const AI_AVAILABLE: OrganizationAIAvailability = {
  available: true,
  instanceProvisioned: true,
  orgConfigured: false,
  unavailableReason: null,
  providerConfiguration: "allowed",
  deferredServiceTierAvailable: false,
  mockAnswers: false,
};

const clients: InstanceType<typeof QueryClient>[] = [];
const spies: { mockRestore: () => void }[] = [];

afterEach(async () => {
  // Spies created in a test stay attached if it fails before restoring them.
  mock.restore();
  await act(async () => {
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
const reviewBase = "2026-01-01T00:00:00.000Z";
const moved = "references/notice.md";
const reviewed = [
  {
    path: resource.path,
    to: moved,
    content: "Merged notes",
    expectedUpdatedAt: reviewBase,
  },
  {
    path: "references/other.md",
    to: null,
    content: null,
    expectedUpdatedAt: reviewBase,
  },
  {
    path: "SKILL.md",
    to: "SKILL.md",
    content: "See [notes](references/notice.md)",
    expectedUpdatedAt: reviewBase,
  },
];
type MountOptions = {
  resourcePanel?: boolean;
  tabVersion?: string;
  withFile?: boolean;
  withPair?: boolean;
  withOriginal?: boolean;

  /** Owner of the private skill; another user cannot edit it. */
  ownerUserId?: string;
  /** HTTP status the PATCH answers with. */
  patchStatus?: number;
  holdDescription?: Promise<undefined>;
  holdDetailRead?: Promise<undefined>;
  descriptionResponse?: "lost";
  resourceConflict?: boolean;
  /** SKILL.md as a move saves it, with the links rewritten. */
  movedBody?: string;
  holdMove?: Promise<undefined>;
  body?: string;
  /** What the skill is bound to. */
  binding?: Binding;
  aiAvailability?: OrganizationAIAvailability;
};

/** The skill after a PATCH that names a new SKILL.md, on its next version. */
const withPatchedBody = (skill: SkillDetail, patch: unknown): SkillDetail =>
  typeof patch === "object" &&
  patch !== null &&
  "body" in patch &&
  typeof patch.body === "string"
    ? {
        ...skill,
        body: patch.body,
        updatedAt: new Date(Date.parse(skill.updatedAt) + 1000).toISOString(),
      }
    : skill;

const mount = ({
  resourcePanel = false,
  tabVersion = reviewBase,
  withFile = false,
  withPair = false,
  withOriginal = false,
  ownerUserId = user.id,
  patchStatus = 200,
  holdDescription,
  holdDetailRead,
  descriptionResponse,
  resourceConflict = false,
  movedBody,
  holdMove,
  body: storedBody = "Instructions",
  binding = UNBOUND,
  aiAvailability = AI_AVAILABLE,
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
    aiAvailabilityOptions({ organizationId: user.activeOrganizationId })
      .queryKey,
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
    body: storedBody,
    resources: withFile ? [resource] : [],
  };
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
  client.setQueryData(organizationOptions(user.activeOrganizationId).queryKey, {
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    id: user.activeOrganizationId,
    invitations: [],
    members: [],
    name: "Harbrook Partners",
    slug: "harbrook-partners",
  });
  const patches: PatchRequest[] = [];
  const posts: string[] = [];
  const boundary = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const pathname = new URL(request.url).pathname;
        if (request.method === "POST") {
          posts.push(pathname);
        }
        if (
          pathname === `/v1/skills/${SKILL_ID}/revisions` ||
          pathname === `/v1/skills/${SKILL_ID}/proposals`
        ) {
          return Response.json({ items: [] });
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
        if (pathname === `/v1/skills/${SKILL_ID}/export`) {
          downloads.push(new URL(request.url).searchParams.get("format") ?? "");
          return Response.json({
            download: {
              downloadUrl: "http://localhost:3001/v1/exports/package.zip",
            },
          });
        }
        if (pathname === `/v1/skills/${SKILL_ID}/resources/download`) {
          downloads.push(
            new URL(request.url).searchParams.get("resourceId") ?? "",
          );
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
                expectedUpdatedAt: form.get("expectedUpdatedAt"),
              }
            : await request.json();
          requests.push({ method: request.method, pathname, body });
          if (pathname.endsWith("/rewrite")) {
            return Response.json({
              updatedAt: reviewBase,
              changes: resourcePanel ? reviewed : reviewed.slice(2),
            });
          }
          if (resourceConflict) {
            return Response.json(
              { message: "Refused", code: "version_conflict" },
              { status: 409 },
            );
          }
          if (
            typeof body === "object" &&
            body !== null &&
            "content" in body &&
            typeof body.content === "string"
          ) {
            current = {
              ...current,
              resources: [{ ...resource, content: body.content }],
            };
          }
          if (
            typeof body === "object" &&
            body !== null &&
            "newPath" in body &&
            typeof body.newPath === "string"
          ) {
            await holdMove;
            current = {
              ...current,
              body: movedBody ?? current.body,
              resources: [
                {
                  ...(current.resources.at(0) ?? resource),
                  path: body.newPath,
                },
              ],
            };
          }
          current = {
            ...current,
            updatedAt: new Date(
              Date.parse(current.updatedAt) + 1000,
            ).toISOString(),
          };
          return Response.json({
            ...current.resources[0],
            skillId: SKILL_ID,
            updatedAt: current.updatedAt,
            ...(movedBody !== undefined && pathname.endsWith("/rename")
              ? { rewrites: { body: movedBody, resources: [] } }
              : {}),
          });
        }
        if (pathname === `/v1/skills/${SKILL_ID}`) {
          if (request.method === "PATCH") {
            const body: unknown = await request.json();
            patches.push({ method: request.method, pathname, body });
            if (patchStatus !== 200) {
              return Response.json(
                {
                  message: "Refused",
                  ...(patchStatus === 409 ? { code: "version_conflict" } : {}),
                },
                { status: patchStatus },
              );
            }
            current = withPatchedBody(current, body);
            if (
              typeof body === "object" &&
              body !== null &&
              "invocation" in body &&
              (body.invocation === "auto" || body.invocation === "manual")
            ) {
              current = { ...current, invocation: body.invocation };
            }
            if (
              typeof body === "object" &&
              body !== null &&
              "description" in body &&
              typeof body.description === "string"
            ) {
              current = {
                ...current,
                description: body.description,
                updatedAt: new Date(
                  Date.parse(current.updatedAt) + 1000,
                ).toISOString(),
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
            return Response.json(current);
          }
        }
        // Lists the editor's neighbours read (catalogue, skills) stay empty.
        return Response.json(null);
      },
      { preconnect: () => undefined },
    ),
  );
  spies.push(boundary);
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <AuthenticatedUserProvider user={user}>
          <QueryClientProvider client={client}>
            <AIAvailabilityProvider>
              {resourcePanel ? (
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
                    content: resource.content,
                    updatedAt: tabVersion,
                  }}
                />
              ) : (
                <SkillEditor skillId={SKILL_ID} />
              )}
            </AIAvailabilityProvider>
          </QueryClientProvider>
        </AuthenticatedUserProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
  const editRemotely = (changes: Partial<SkillDetail>) => {
    current = { ...current, ...changes };
  };
  return { patches, posts, requests, downloads, client, editRemotely };
};

const openViewSelect = async () => {
  const trigger = screen.getByRole("combobox", {
    name: messages.organization.aiConfig.configure,
  });
  await act(async () => {
    fireEvent.mouseDown(trigger, { button: 0 });
  });
};

const selectView = async (name: string) => {
  await openViewSelect();
  const option = await screen.findByRole("option", { name });
  await act(async () => {
    fireEvent.pointerDown(option, { button: 0, pointerType: "mouse" });
    fireEvent.pointerUp(option, { button: 0, pointerType: "mouse" });
    fireEvent.click(option, { button: 0, detail: 1 });
  });
};

const openSettings = async () =>
  selectView(messages.knowledge.agentSkills.howItRuns);
const openConfigure = async () =>
  selectView(messages.organization.aiConfig.configure);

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

test("file acknowledgements can precede the body response they follow", async () => {
  const { result } = renderHook(() => useSkillWrites(SKILL_ID, "t0"));
  await result.current(async (base) => {
    expect(base).toBe("t0");
    acknowledgeSkillFile({
      skillId: SKILL_ID,
      expectedUpdatedAt: "t1",
      updatedAt: "t2",
    });
    return { updatedAt: "t1" };
  });
  await result.current(async (base) => {
    expect(base).toBe("t2");
    return null;
  });
});

test("out-of-order file saves wait for their predecessor across editor saves", async () => {
  const { result } = renderHook(() => useSkillWrites(SKILL_ID, "t0"));
  acknowledgeSkillFile({
    skillId: SKILL_ID,
    expectedUpdatedAt: "t2",
    updatedAt: "t3",
  });
  await result.current(async (base) => {
    expect(base).toBe("t0");
    return { updatedAt: "t1" };
  });
  acknowledgeSkillFile({
    skillId: SKILL_ID,
    expectedUpdatedAt: "t1",
    updatedAt: "t2",
  });
  await result.current(async (base) => {
    expect(base).toBe("t3");
    return null;
  });
});

test("only file saves based on this editor advance its write timestamp", async () => {
  const { patches } = mount();
  acknowledgeSkillFile({
    skillId: SKILL_ID,
    expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.001Z",
  });
  acknowledgeSkillFile({
    skillId: SKILL_ID,
    expectedUpdatedAt: "2026-01-01T00:00:00.002Z",
    updatedAt: "2026-01-01T00:00:00.003Z",
  });
  await openSettings();
  await choose(messages.knowledge.agentSkills.invocationManual);
  await waitFor(() => {
    expect(patches.at(0)?.body).toMatchObject({
      expectedUpdatedAt: "2026-01-01T00:00:00.001Z",
    });
  });
});

test("the invocation control shows the skill's current setting", async () => {
  mount();
  await openSettings();
  expect(invocationControl().textContent).toContain(
    messages.knowledge.agentSkills.invocationAuto,
  );
  expect(
    screen.getByText(messages.knowledge.agentSkills.invocationAutoHelp),
  ).toBeTruthy();
  expect(invocationControl().hasAttribute("disabled")).toBe(false);
});

test("choosing only when invoked saves the manual invocation", async () => {
  const { patches } = mount();
  await openSettings();
  await choose(messages.knowledge.agentSkills.invocationManual);
  await waitFor(() => {
    expect(patches).toEqual([
      {
        method: "PATCH",
        pathname: `/v1/skills/${SKILL_ID}`,
        body: {
          invocation: "manual",
          expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
        },
      },
    ]);
  });
  await waitFor(() => {
    expect(invocationControl().textContent).toContain(
      messages.knowledge.agentSkills.invocationManual,
    );
  });
  expect(
    screen.getByText(messages.knowledge.agentSkills.invocationManualHelp),
  ).toBeTruthy();
});

test("a refused invocation change snaps back to the saved setting", async () => {
  const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
  spies.push(toast);
  const { patches } = mount({ patchStatus: 500 });
  await openSettings();
  await choose(messages.knowledge.agentSkills.invocationManual);
  await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
  expect(patches).toHaveLength(1);
  await waitFor(() => {
    expect(invocationControl().textContent).toContain(
      messages.knowledge.agentSkills.invocationAuto,
    );
  });
});

test("the invocation control is disabled for someone who cannot edit the skill", async () => {
  const { patches } = mount({ ownerUserId: "someone-else" });
  await openSettings();
  expect(invocationControl().hasAttribute("disabled")).toBe(true);
  expect(patches).toEqual([]);
});

test("an unbound private skill reads as available only to its author", async () => {
  mount();
  await openSettings();
  expect(
    screen.getByText(messages.knowledge.agentSkills.availabilityLabel),
  ).toBeTruthy();
  // Once as the scope chip, once as where the skill is available.
  expect(
    screen.getAllByText(messages.knowledge.skills.form.scopePrivate),
  ).toHaveLength(2);
  expect(
    screen.getByText(messages.knowledge.agentSkills.availabilityFixedHelp),
  ).toBeTruthy();
});

test("a skill bound to a matter names that matter", async () => {
  mount({
    binding: { boundClientId: null, boundWorkspaceId: BOUND_MATTER_ID },
  });
  await openSettings();
  expect(screen.getByText("Novák v. Horák")).toBeTruthy();
});

test("shows inline Instructions, Context section, Preview button, Suggest improvements, and Monitor option for the skill owner", async () => {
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
      name: messages.common.preview,
    }),
  ).toBeTruthy();
  expect(
    screen.getByRole("button", {
      name: messages.skillHistory.suggestImprovements,
    }),
  ).toBeTruthy();
  await openViewSelect();
  expect(
    await screen.findByRole("option", {
      name: messages.knowledge.agentSkills.tabMonitor,
    }),
  ).toBeTruthy();
});

test("hides the Monitor option for someone who cannot manage the skill", async () => {
  mount({ ownerUserId: "someone-else" });
  await openViewSelect();
  expect(
    screen.queryByRole("option", {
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
  fireEvent.click(
    screen.getByRole("button", {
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
  fireEvent.click(
    screen.getByRole("button", {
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
  const { downloads } = mount({ withFile: true });
  using saved = observeDownloads();
  await openFileMenu();
  fireEvent.click(
    screen.getByRole("menuitem", { name: messages.common.download }),
  );
  const file = await waitFor(() => saved.singleBlob("příloha.md"));
  expect(await file.text()).toBe(resource.content);
  expect(downloads).toEqual([resource.id]);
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
          expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
        },
      },
    ]),
  );
  await waitFor(() =>
    expect(useInspectorTabsStore.getState().tabs).toContainEqual(
      expect.objectContaining({
        type: "skill-resource",
        resourcePath: resource.path,
        editorGeneration: 1,
        updatedAt: "2026-01-01T00:00:01.000Z",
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
            expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
          },
        },
      ]),
    );
  },
);

test("a mixed drop uses each saved timestamp in disk order", async () => {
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
        expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        path: "references/metody/file.pdf",
        expectedUpdatedAt: "2026-01-01T00:00:01.000Z",
      },
      {
        path: "references/metody/note-2.md",
        content: "last",
        expectedUpdatedAt: "2026-01-01T00:00:02.000Z",
      },
    ]),
  );
});

test("a move after replacement uses the replacement timestamp", async () => {
  const { requests } = mount({ withFile: true });
  fireEvent.click(fileButton());
  drag(fileButton(), new File(["new"], "příloha.md"))();
  fireEvent.click(await screen.findByRole("button", { name: uploadLabel }));
  await waitFor(() =>
    expect(useInspectorTabsStore.getState().tabs).toContainEqual(
      expect.objectContaining({ editorGeneration: 1, content: "new" }),
    ),
  );
  drag(screen.getByRole("button", { name: "references" }))();
  await waitFor(() =>
    expect(requests.at(1)?.body).toEqual({
      oldPath: resource.path,
      newPath: "references/příloha.md",
      expectedUpdatedAt: "2026-01-01T00:00:01.000Z",
    }),
  );
  await waitFor(() =>
    expect(useInspectorTabsStore.getState().tabs).toContainEqual(
      expect.objectContaining({
        resourcePath: "references/příloha.md",
        content: "new",
        updatedAt: "2026-01-01T00:00:02.000Z",
      }),
    ),
  );
});

test.each(["replace", "move", "drop"])(
  "a stale %s leaves the inspector intact and stops the batch",
  async (action) => {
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
      expect(screen.getByRole("alert").textContent).toContain(
        messages.errors.apiCodes.versionConflict,
      ),
    );
    expect(requests).toHaveLength(1);
    expect(useInspectorTabsStore.getState().tabs).toContainEqual(
      expect.objectContaining({
        resourcePath: resource.path,
        content: "old",
        updatedAt: "2026-01-01T00:00:00.000Z",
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
          expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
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
          expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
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
          expectedUpdatedAt: "2026-01-01T00:00:01.000Z",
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
      { body: { body: draft, expectedUpdatedAt: reviewBase } },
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
  expect(screen.queryByDisplayValue(draft)).toBeNull();
  move.resolve(undefined);
  await waitFor(() =>
    expect(patches).toMatchObject([
      { body: { body: draft, expectedUpdatedAt: reviewBase } },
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
          expectedUpdatedAt: reviewBase,
        },
      },
      {
        body: {
          body: "Instructions. Check dates. Sign.",
          expectedUpdatedAt: "2026-01-01T00:00:01.000Z",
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
  fireEvent.click(fileButton());
  expect(useInspectorTabsStore.getState().tabs).toContainEqual(
    expect.objectContaining({
      type: "skill-resource",
      resourcePath: "references/příloha.md",
      updatedAt: "2026-01-01T00:00:01.000Z",
    }),
  );
  read.resolve(undefined);
});

test("a save names a version only for the text it was made on", () => {
  const skill = {
    body: "Old",
    updatedAt: "2026-01-01T00:00:01.000Z",
    resources: [
      { path: "a.md", content: "[b](b.md)" },
      { path: "b.md", content: "B" },
    ],
  };
  const saved = {
    base: skill.updatedAt,
    updatedAt: "2026-01-01T00:00:02.000Z",
    body: "New",
    moves: [{ oldPath: "b.md", newPath: "c.md" }],
    resources: [{ path: "a.md", content: "[b](c.md)" }],
  };
  const next = {
    body: "New",
    updatedAt: saved.updatedAt,
    resources: [
      { path: "a.md", content: "[b](c.md)" },
      { path: "c.md", content: "B" },
    ],
  };
  expect(withSavedSkillText(skill, saved)).toEqual(next);
  // Another file changed before this save and is not in the cache yet.
  const behind = { ...skill, updatedAt: "2026-01-01T00:00:00.000Z" };
  expect(withSavedSkillText(behind, saved)).toEqual({
    ...next,
    updatedAt: behind.updatedAt,
  });
  const newer = { ...skill, updatedAt: "2026-01-01T00:00:03.000Z" };
  expect(withSavedSkillText(newer, saved)).toBe(newer);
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
  const input = screen.getByRole("textbox", {
    name: messages.common.description,
  });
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
    const input = screen.getByRole("textbox", {
      name: messages.common.description,
    });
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
        description: remote,
        updatedAt: "2026-01-01T00:00:02.000Z",
      });
      await client.refetchQueries({ queryKey });
      await screen.findByDisplayValue("Remote title");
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
  const input = screen.getByRole("textbox", {
    name: messages.common.description,
  });
  const name = screen.getByRole("textbox", { name: messages.common.name });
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
    fireEvent.change(name, { target: { value: "New title" } });
    fireEvent.blur(name);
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
    fireEvent.change(input, { target: { value: original } });
    editRemotely({
      body: "Another author's instructions",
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
    expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
  });
  expect(screen.getByDisplayValue(original)).toBe(input);
});

test("a lost response rereads the applied edit without replacing a newer revert", async () => {
  const hold = Promise.withResolvers<undefined>();
  const { client, patches } = mount({
    holdDescription: hold.promise,
    descriptionResponse: "lost",
  });
  const input = screen.getByRole("textbox", {
    name: messages.common.description,
  });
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
    expectedUpdatedAt: "2026-01-01T00:00:01.000Z",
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
    const input = screen.getByRole("textbox", {
      name: messages.common.description,
    });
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
      expectedUpdatedAt: "2026-01-01T00:00:01.000Z",
    });
    expect(client.getQueryData(key)?.description).toBe(original);
    expect(screen.getByDisplayValue(original)).toBe(input);
  },
);

test("a stale save leaves the typed description available for reconciliation", async () => {
  const { patches } = mount({ patchStatus: 409 });
  const input = screen.getByRole("textbox", {
    name: messages.common.description,
  });
  const text = "Apply the negotiated notice period.";
  fireEvent.change(input, { target: { value: text } });
  fireEvent.blur(input);
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toContain(
      messages.errors.apiCodes.versionConflict,
    ),
  );
  expect(patches.at(0)?.body).toEqual({
    description: text,
    expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
  });
  expect(screen.getByDisplayValue(text)).toBe(input);
});

test("an autosave conflict keeps the local instructions through a remount", async () => {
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
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain(
        messages.errors.apiCodes.versionConflict,
      ),
    );
    expect(patches.at(0)?.body).toEqual({
      body: text,
      expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(screen.getByDisplayValue(text)).toBeTruthy();
    await openSettings();
    expect(screen.queryByDisplayValue(text)).toBeNull();
    await selectView(messages.organization.aiConfig.configure);
    expect(await screen.findByDisplayValue(text)).toBeTruthy();
  } finally {
    editor.mockRestore();
  }
});

const instruct = async (options: MountOptions) => {
  // Load the real lazy chat host before the DOM wait starts on a cold process.
  await import("@/components/ai-suggestions/file-viewer-with-ai.impl");
  const editor = spyOn(markdown, "MarkdownHybridEditor").mockImplementation(
    ({ baseline, markdown: value }) => (
      <div data-before={baseline}>{value}</div>
    ),
  );
  spies.push(editor);
  const state = mount({ ...options, withFile: true });
  const path = options.resourcePanel ? resource.path : "SKILL.md";
  const input = await screen.findByPlaceholderText(
    messages.knowledge.agentSkills.fileInstruction.replace(
      "{name}",
      () => path,
    ),
  );
  fireEvent.change(input, { target: { value: "Merge notes" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await screen.findByText(messages.knowledge.agentSkills.reviewFiles);
  expect(state.requests.map(({ body }) => body)).toEqual([
    { path, prompt: "Merge notes", preview: { expectedUpdatedAt: reviewBase } },
  ]);
  expect(
    screen.getByText("See [notes](references/notice.md)").dataset["before"],
  ).toBe("Instructions");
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
  expect(screen.getByText("Merged notes").dataset["before"]).toBe("old");
  fireEvent.click(screen.getByText(messages.common.accept));
  await waitFor(() =>
    expect(Boolean(screen.queryByRole("dialog"))).toBe(false),
  );
  expect(requests.slice(1)).toEqual([
    {
      method: "POST",
      pathname: `/v1/skills/${SKILL_ID}/resources/changes`,
      body: { expectedUpdatedAt: reviewBase, changes: reviewed },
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

test("file instructions respect mounted drafts and release them when the editor closes", async () => {
  const { useSkillFileBuffer, matchesSkillBuffers, adoptReviewedBody } =
    await import("@/components/inspector/skill-history/skill-file-buffers");
  const adopted = mock((_text: string, _updatedAt: string) => undefined);
  const hook = renderHook(() =>
    useSkillFileBuffer(SKILL_ID, "SKILL.md", "Draft", adopted),
  );
  const before = new Map([["SKILL.md", "Stored"]]);
  const paths = new Set(["SKILL.md"]);
  expect(matchesSkillBuffers(SKILL_ID, before, paths)).toBe(false);
  expect(matchesSkillBuffers("other", before, paths)).toBe(true);
  expect(matchesSkillBuffers(SKILL_ID, before, new Set([resource.path]))).toBe(
    true,
  );
  adoptReviewedBody("other", "Changed", "t1");
  expect(adopted).not.toHaveBeenCalled();
  adoptReviewedBody(SKILL_ID, "Changed", "t2");
  expect(adopted).toHaveBeenCalledWith("Changed", "t2");
  hook.unmount();
  adoptReviewedBody(SKILL_ID, "Later", "t3");
  expect(adopted).toHaveBeenCalledTimes(1);
  expect(matchesSkillBuffers(SKILL_ID, before, paths)).toBe(true);
});

test("file instructions reject a newer tab paired with stale sibling detail before sending", async () => {
  await import("@/components/ai-suggestions/file-viewer-with-ai.impl");
  const { requests } = mount({
    resourcePanel: true,
    withFile: true,
    tabVersion: "2026-01-02T00:00:00.000Z",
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

test("file instructions compare raw drafts including frontmatter", async () => {
  const { useSkillFileBuffer, matchesSkillBuffers } =
    await import("@/components/inspector/skill-history/skill-file-buffers");
  const path = "references/config.txt";
  const stored = "---\nkey: value\n---\n\nbody";
  const before = new Map([[path, stored]]);
  const hook = renderHook(
    (source: string) => useSkillFileBuffer(SKILL_ID, path, source),
    { initialProps: stored },
  );
  expect(matchesSkillBuffers(SKILL_ID, before, new Set([path]))).toBe(true);
  hook.rerender("body");
  expect(matchesSkillBuffers(SKILL_ID, before, new Set([path]))).toBe(false);
  hook.unmount();
});
