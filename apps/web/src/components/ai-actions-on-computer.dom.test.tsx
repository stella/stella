import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { SKILL_STATES } from "@stll/api-contract";
import type {
  AIActionKind,
  OrganizationAIAvailability,
} from "@stll/api-contract/organization-ai-availability";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { aiUnavailableResponse } from "@/__fixtures__/ai-availability";
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";

/*
 * What a member without a cloud model can press: each control asks for its own
 * action, so it starts while their computer is ready to run that action, and
 * says what it said before while nothing can.
 */

GlobalRegistrator.register({ url: "http://localhost:3000/law/cz/cases" });

const originalFetch = globalThis.fetch;
let availability: OrganizationAIAvailability = aiUnavailableResponse();
/** The body the server answers the control's own action with. */
let actionAnswer: unknown = null;
const writes: string[] = [];
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/organization-settings/ai-availability")) {
      return Response.json(availability);
    }
    if (request.method !== "GET") {
      writes.push(pathname);
      return Response.json(actionAnswer);
    }
    if (pathname.endsWith("/organization/get-full-organization")) {
      return Response.json({ id: user.activeOrganizationId, members: [] });
    }
    if (pathname.endsWith(`/skills/${SKILL_ID}/comments`)) {
      return Response.json({ items: [NOTE], nextCursor: null });
    }
    if (pathname.endsWith(`/skills/${SKILL_ID}`)) {
      return Response.json(skillDetail);
    }
    return pathname.includes(`/skills/${SKILL_ID}/`)
      ? Response.json({ items: [] })
      : Response.json(null);
  },
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { professionalUseOptions, roleOptions } =
  await import("@/lib/auth-queries");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { ChatThreadTestRouter } = await import("@/lib/chat-thread-test-router");
const { detached } = await import("@/lib/detached");
const { skillDetailOptions } = await import("@/lib/knowledge/queries");
const { toSafeId } = await import("@/lib/safe-id");
const { useCaseLawRefine } =
  await import("@/features/case-law/use-case-law-refine");
const { TitlePageProposal } =
  await import("@/features/library/components/title-page-proposal");
const { ExistingFileOrganizerDialog } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/existing-file-organizer-dialog");
const { ProcuracaoDropZone } =
  await import("@/routes/_protected.contacts/-procuracao-extraction");
const { useTemplateFieldSuggestions } =
  await import("@/routes/knowledge/-components/use-template-field-suggestions");
const { SkillFileComposer } =
  await import("./ai-suggestions/skill-file-composer");
const { TemplatePrefillPanel } =
  await import("./templates/template-prefill-panel");
const { useSkillBodyReview } =
  await import("./inspector/skill-history/use-skill-body-review");
const { useSelectionCopyControl } = await import("./copy-control");
const { PublicLawRefine } = await import("./public-law-search");
const { SelectionChatButton } =
  await import("../routes/_protected.workspaces/$workspaceId/-components/row-actions");
const { CHAT_SELECTION_ACTION } =
  await import("@/components/chat/chat-selection-branch.logic");
const { ChatSelectionActions } =
  await import("@/features/chat/answer-edit/chat-selection-actions");
const { AIAvailabilityProvider, useAIKeyGate } =
  await import("./require-ai-key");

const user = {
  activeOrganizationId: "org_1",
  email: "member@example.test",
  id: MEMBER_SESSION.session.userId,
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

const SKILL_ID = "019a0000-0000-7000-8000-000000000101";
const FILE_PATH = "notes.txt";
const FILE_TEXT = "Original notes";
const skillDetail = {
  id: toSafeId<"agentSkill">(SKILL_ID),
  scope: "team" as const,
  origin: "authored" as const,
  userId: user.id,
  citesLaw: false,
  lawSuggestionWaitsUntil: null,
  editAccess: "content" as const,
  slug: "test-skill",
  name: "Test skill",
  description: "Test instructions",
  version: null,
  license: null,
  compatibility: null,
  sourceUrl: null,
  contentHash: "hash",
  publication: "published" as const,
  draft: null,
  enabled: true,
  icon: "cap" as const,
  invocation: "auto" as const,
  boundClientId: null,
  boundWorkspaceId: null,
  body: "Instructions",
  command: null,
  copyVersion: "copy-1",
  updatedAt: "2026-01-01T00:00:00.000Z",
  updatedBy: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  resources: [
    {
      id: toSafeId<"agentSkillResource">(
        "019a0000-0000-7000-8000-000000000102",
      ),
      path: FILE_PATH,
      content: FILE_TEXT,
      sizeBytes: FILE_TEXT.length,
    },
  ],
};

const NOTE = {
  id: "019a0000-0000-7000-8000-000000000103",
  anchorText: "Instructions",
  authorId: user.id,
  body: "Name the court",
  createdAt: "2026-01-02T00:00:00.000Z",
  proposalId: null,
  resolvedAt: null,
};

const CaseLawRefine = () => {
  const refine = useCaseLawRefine({
    country: "cz",
    query: "kauce",
    strict: false,
    onRefined: () => undefined,
    onAutoRefined: () => undefined,
  });
  return (
    <PublicLawRefine
      disabled={false}
      isPending={refine.isPending}
      onRefine={refine.onRefine}
    />
  );
};

const PRESS = "Start";

const PROPOSAL = { id: "019a0000-0000-7000-8000-000000000104" };

/** The skill page's own hook, behind a plain button once its note is read. */
const SkillReview = ({ write }: { write: "propose" | "suggest" }) => {
  const review = useSkillBodyReview({
    body: skillDetail.body,
    onRestoreBody: () => undefined,
    skillId: SKILL_ID,
  });
  return review.notes.length === 0 ? null : (
    <button
      onClick={() => {
        detached(
          write === "propose"
            ? review.proposeFromNotes(review.notes)
            : review.suggestImprovements(),
          "test.skill-review",
        );
      }}
      type="button"
    >
      {PRESS}
    </button>
  );
};

/** The template studio offers its suggestions only where this hook has them. */
const TemplateSuggestions = () => {
  const suggest = useTemplateFieldSuggestions();
  return suggest === null ? null : (
    <button
      onClick={() => {
        detached(suggest({ text: "Place of signing: Brno" }), "test.suggest");
      }}
      type="button"
    >
      {PRESS}
    </button>
  );
};

type Control = {
  kind: AIActionKind;
  render: () => ReactNode;
  /** What a member reads on the control. */
  button: string;
  /** Opens the panel the control is in, by the button named here. */
  panel?: string;
  /** Fills in what the control needs before it can be pressed. */
  prepare?: () => void;
  /** The server's action the press starts, and what it answers. */
  path: string;
  answer: unknown;
  /**
   * What a member sees while nothing can run the action: the control is not
   * there, or a press says why.
   */
  withoutAI: "hidden" | "says_why";
};

const SKILL_FILE_LABEL = messages.knowledge.agentSkills.fileInstruction.replace(
  "{name}",
  () => FILE_PATH,
);
const CONTROLS: readonly Control[] = [
  {
    kind: "library.read-title-page",
    render: () => (
      <TitlePageProposal
        file={new File(["%PDF"], "book.pdf", { type: "application/pdf" })}
        onUse={() => undefined}
      />
    ),
    button: messages.internalLibrary.contributors.readTitlePage,
    path: "/library/title-pages/extract",
    answer: { contributors: [], publicationPlace: "Brno" },
    withoutAI: "hidden",
  },
  {
    kind: "case-law.search-refine",
    render: () => <CaseLawRefine />,
    button: messages.search.aiRefine,
    path: "/case/decisions/search/refine",
    answer: { query: "bail" },
    withoutAI: "hidden",
  },
  {
    kind: "skills.rewrite-resource",
    render: () => (
      <SkillFileComposer
        file={{
          skillId: SKILL_ID,
          path: FILE_PATH,
          content: FILE_TEXT,
          state: "draft",
        }}
      />
    ),
    button: messages.chat.sendPrompt,
    prepare: () => {
      fireEvent.change(
        screen.getByRole("textbox", { name: SKILL_FILE_LABEL }),
        {
          target: { value: "Shorten it" },
        },
      );
    },
    path: `/skills/${SKILL_ID}/resources/rewrite`,
    answer: { changes: [], expectedCopyVersion: "copy-1", summary: "" },
    withoutAI: "says_why",
  },
  {
    kind: "skills.propose-from-comments",
    render: () => <SkillReview write="propose" />,
    button: PRESS,
    path: `/skills/${SKILL_ID}/proposals/from-comments`,
    answer: PROPOSAL,
    withoutAI: "says_why",
  },
  {
    kind: "skills.suggest-improvements",
    render: () => <SkillReview write="suggest" />,
    button: PRESS,
    path: `/skills/${SKILL_ID}/proposals/suggest-improvements`,
    answer: PROPOSAL,
    withoutAI: "says_why",
  },
  {
    kind: "templates.suggest-fields",
    render: () => <TemplateSuggestions />,
    button: PRESS,
    path: "/templates/suggest-fields",
    answer: { suggestions: [] },
    withoutAI: "hidden",
  },
  {
    kind: "templates.prefill",
    render: () => (
      <TemplatePrefillPanel
        onApply={() => 0}
        templateId="019a0000-0000-7000-8000-000000000105"
      />
    ),
    panel: messages.templates.prefillTitle,
    button: messages.templates.prefillRun,
    prepare: () => {
      fireEvent.click(
        screen.getByRole("button", {
          name: messages.templates.prefillPasteText,
        }),
      );
      fireEvent.change(
        screen.getByRole("textbox", { name: messages.chat.pastedText.title }),
        {
          target: { value: "Fictional Law Office" },
        },
      );
    },
    path: "/prefill",
    answer: { fields: [] },
    withoutAI: "hidden",
  },
  {
    kind: "entities.suggest-placements",
    render: () => (
      <ExistingFileOrganizerDialog
        existingFolders={[]}
        files={[
          {
            entityId: "019a0000-0000-7000-8000-000000000106",
            originalName: "scan 1.pdf",
            parentId: null,
            mimeType: "application/pdf",
          },
        ]}
        onOpenChange={() => undefined}
        open
        workspaceId="019a0000-0000-7000-8000-000000000107"
      />
    ),
    button: messages.workspaces.importOrganizer.generateAi,
    path: "/organize-suggestions",
    answer: { suggestions: [], deleteFolders: [], coverage: [] },
    withoutAI: "hidden",
  },
];

const GATE = "gate";
/** Says when the page knows whether the action can start. */
const Gate = ({ kind }: { kind: AIActionKind }) => (
  <output data-testid={GATE}>{useAIKeyGate(kind).availability}</output>
);

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(async () => {
  await act(async () => cleanup());
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  writes.length = 0;
  availability = aiUnavailableResponse();
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const mount = async (control: Control, role: "admin" | "member") => {
  actionAnswer = control.answer;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  client.setQueryData(roleOptions.queryKey, role);
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  client.setQueryData(professionalUseOptions(user.id).queryKey, {
    status: "accepted",
    statementVersion: "2026-10",
    termsVersion: "2026-10",
    acceptedAt: "2026-10-01T00:00:00.000Z",
  });
  for (const state of SKILL_STATES) {
    client.setQueryData(
      skillDetailOptions(user.activeOrganizationId, user.id, SKILL_ID, state)
        .queryKey,
      skillDetail,
    );
  }
  render(
    <AnalyticsContext value={noopAnalytics}>
      <ChatThreadTestRouter>
        <QueryClientProvider client={client}>
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            <FormattingProvider locale="en" timeZone="UTC">
              <AuthenticatedUserProvider user={user}>
                <AIAvailabilityProvider>
                  <Gate kind={control.kind} />
                  {control.render()}
                </AIAvailabilityProvider>
              </AuthenticatedUserProvider>
            </FormattingProvider>
          </IntlProvider>
        </QueryClientProvider>
      </ChatThreadTestRouter>
    </AnalyticsContext>,
  );
  await waitFor(() =>
    expect(screen.getByTestId(GATE).textContent).not.toBe("pending"),
  );
};

const keyDialog = () =>
  screen.queryByRole("heading", { name: messages.ai.keyRequired.title });
const actionWrites = (control: Control) =>
  writes.filter((pathname) => pathname.endsWith(control.path));

test.each(CONTROLS)(
  "$kind starts on the member's computer without a cloud model",
  async (control) => {
    availability = aiUnavailableResponse({
      computer: { status: "ready" },
      providerConfiguration: "permission_required",
    });
    await mount(control, "member");
    if (control.panel !== undefined) {
      fireEvent.click(
        await screen.findByRole("button", { name: control.panel }),
      );
    }
    const button = await screen.findByRole("button", { name: control.button });
    control.prepare?.();
    fireEvent.click(button);

    await waitFor(() => expect(actionWrites(control)).toHaveLength(1));
    expect(keyDialog()).toBeNull();
  },
);

test.each(CONTROLS)(
  "$kind stays as it was while nothing can run it",
  async (control) => {
    availability = aiUnavailableResponse({
      providerConfiguration: "permission_required",
    });
    const toast = spyOn(stellaToast, "add").mockReturnValue("toast-1");
    try {
      await mount(control, "member");
      if (control.withoutAI === "hidden") {
        expect(
          screen.queryByRole("button", {
            name: control.panel ?? control.button,
          }),
        ).toBe(null);
      } else {
        const button = await screen.findByRole("button", {
          name: control.button,
        });
        control.prepare?.();
        fireEvent.click(button);
        await waitFor(() =>
          expect(toast).toHaveBeenCalledWith({
            title: messages.ai.keyRequired.permissionRequired,
            type: "info",
          }),
        );
      }
      expect(actionWrites(control)).toHaveLength(0);
      expect(keyDialog()).toBeNull();
    } finally {
      toast.mockRestore();
    }
  },
);

test.each(CONTROLS.filter(({ withoutAI }) => withoutAI === "says_why"))(
  "$kind still offers an administrator to connect a provider",
  async (control) => {
    await mount(control, "admin");
    const button = await screen.findByRole("button", { name: control.button });
    control.prepare?.();
    fireEvent.click(button);

    await waitFor(() => expect(keyDialog()).not.toBeNull());
    expect(actionWrites(control)).toHaveLength(0);
  },
);

const PassageActions = ({ onOpen }: { onOpen: () => void }) => (
  <ChatSelectionActions
    actions={[
      CHAT_SELECTION_ACTION.askInNewChat,
      CHAT_SELECTION_ACTION.quoteInReply,
    ]}
    askInNewChat={onOpen}
    copy={useSelectionCopyControl({
      ownsSelection: () => false,
      rootRef: { current: null },
    })}
    copyText=""
    quoteInReply={onOpen}
  />
);

/** Controls that only open a chat; the chat says where its turns run. */
const CHAT_OPENERS: readonly {
  button: string;
  render: (open: () => void) => ReactNode;
}[] = [
  {
    button: messages.common.ask,
    render: (open) => <SelectionChatButton onChatAbout={open} />,
  },
  ...[
    messages.chat.selection.askInNewChat,
    messages.chat.selection.quoteInReply,
  ].map((button) => ({
    button,
    render: (open: () => void) => <PassageActions onOpen={open} />,
  })),
];

const COMPUTERS = [
  { status: "ready", offered: true },
  { status: "offline", offered: true },
  { status: "none", offered: false },
] as const;

test.each(
  CHAT_OPENERS.flatMap((opener) =>
    COMPUTERS.map((computer) => ({
      ...opener,
      ...computer,
    })),
  ),
)(
  "$button is offered as a chat is, with the member's computer $status",
  async ({ button, offered, render: renderOpener, status }) => {
    availability = aiUnavailableResponse({
      computer: { status },
      providerConfiguration: "permission_required",
    });
    let opened = 0;
    await mount(
      {
        kind: "chat.send",
        render: (): ReactNode =>
          renderOpener(() => {
            opened += 1;
          }),
        button,
        path: "",
        answer: null,
        withoutAI: "hidden",
      },
      "member",
    );
    const control = screen.queryByRole("button", { name: button });
    expect(control !== null).toBe(offered);
    if (control !== null) {
      fireEvent.click(control);
    }
    expect(opened).toBe(offered ? 1 : 0);
  },
);

test("a power of attorney can be dropped where the member's computer reads it, and nowhere to start while nothing can", async () => {
  const control = {
    kind: "contacts.extract-power-of-attorney",
    render: () => (
      <ProcuracaoDropZone isExtracting={false} onFile={() => undefined} />
    ),
    button: messages.contacts.extractProcuracao.dropZone,
    path: "/contacts/extract-from-procuracao",
    answer: null,
    withoutAI: "hidden",
  } as const satisfies Control;
  const dropZone = () =>
    screen.queryByRole("button", {
      name: (name) => name.startsWith(control.button),
    });
  availability = aiUnavailableResponse({
    computer: { status: "ready" },
    providerConfiguration: "permission_required",
  });
  await mount(control, "member");
  await waitFor(() => expect(dropZone()).not.toBeNull());

  await act(async () => cleanup());
  availability = aiUnavailableResponse({
    providerConfiguration: "permission_required",
  });
  await mount(control, "member");
  expect(dropZone()).toBeNull();
});
