import type { ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { QueryKey } from "@tanstack/react-query";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { SSO_SIGN_IN_REQUIRED_CODE } from "@stll/api-contract/sso-entry";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

import { createWebTestEnvironment } from "../../../tests/environment.test-fixtures";

GlobalRegistrator.register({ url: "https://app.example.test/workspaces" });
const testEnvironment = createWebTestEnvironment({ file: import.meta.path });
testEnvironment.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");
const { act, cleanup, render } = await import("@testing-library/react");
const { notifyManager, QueryClientProvider, QueryObserver } =
  await import("@tanstack/react-query");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FILE_CHAT_OVERLAY_ACTIVATION } =
  await import("@/components/ai-suggestions/file-viewer-with-ai-config");
const { EmailAttachmentsFacet } =
  await import("@/components/inspector/email-attachments-facet");
const { EmailHtmlViewer } =
  await import("@/components/inspector/email-html-viewer");
const { EMAIL_CHAT_HOST, EMAIL_CHAT_MODE } =
  await import("@/components/inspector/email-html-viewer.logic");
const { EntityMetadataPanel } =
  await import("@/components/inspector/entity-metadata-panel");
const { PartiesSection } =
  await import("@/components/workspaces/parties-section");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { emailHtmlPreviewOptions } = await import("@/lib/files/queries");
const { createAppQueryClient } = await import("@/lib/react-query");
const { dropEndedMatterAnswers } =
  await import("@/lib/workspaces/delete-matter-queries");
const { workspaceOptions } = await import("@/lib/workspaces/queries");
const { propertiesOptions } =
  await import("@/lib/workspaces/queries/properties");

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const WORKSPACE = id(1);
const ENTITY = id(2);
const PROPERTY = id(3);
const FIELD = id(4);
const SUBJECT = "Lease of the ground floor";
const ATTACHMENT = "floor-plan.pdf";
const CLIENT = "Test client";
const PROPERTY_NAME = "Notice period";
const noop = () => undefined;

/** What the server answers for each thing these views read. */
const answerTo = (pathname: string): unknown => {
  if (pathname.endsWith(`/v1/workspaces/${WORKSPACE}`)) {
    return {
      id: WORKSPACE,
      name: "Matter",
      client: { id: id(5), type: "person", displayName: CLIENT, color: null },
    };
  }
  if (pathname.endsWith(`/v1/workspaces/${WORKSPACE}/contacts`)) {
    return { contacts: [], overflow: false };
  }
  if (pathname.endsWith(`/v1/properties/${WORKSPACE}`)) {
    return [
      {
        id: PROPERTY,
        name: PROPERTY_NAME,
        createdAt: "2026-01-01T00:00:00.000Z",
        workspaceId: WORKSPACE,
        status: "fresh",
        kinds: null,
        content: { version: 1, type: "text" },
        tool: { version: 1, type: "manual-input" },
      },
    ];
  }
  if (pathname.endsWith(`/entity/${ENTITY}`)) {
    return {
      hasUnsavedCopies: false,
      entityId: ENTITY,
      kind: "document",
      name: "Lease",
      currentVersionId: id(6),
      currentVersionNumber: 1,
      currentVersionCreatedAt: "2026-01-01T00:00:00.000Z",
      currentVersionReference: null,
      extractionFileFieldId: null,
      emailFilingRefusal: null,
      fields: [
        {
          id: FIELD,
          propertyId: PROPERTY,
          content: { type: "text", version: 1, value: "Three months" },
        },
      ],
    };
  }
  if (pathname.includes("/email")) {
    return {
      attachments: [
        {
          charset: null,
          part: "attachment:0",
          fileName: ATTACHMENT,
          mediaType: "application/pdf",
          sizeBytes: 4210,
        },
      ],
      bcc: [],
      bodyFolds: [],
      bodyHtml: "<p>See the plan.</p>",
      certified: null,
      citationBlocks: [],
      cc: [],
      date: "Thu, 01 Jan 2026 10:00:00 +0000",
      from: "sender@example.test",
      source: {
        entityId: ENTITY,
        entityName: "Message",
        fieldId: FIELD,
        fileName: "message.eml",
        mimeType: "message/rfc822",
        pdfFileId: null,
        propertyId: PROPERTY,
      },
      subject: SUBJECT,
      to: ["reader@example.test"],
    };
  }
  return undefined;
};

afterEach(() => {
  cleanup();
  mock.restore();
});
afterAll(async () => await unregisterDomEnvironment());

type View = {
  name: string;
  content: ReactElement;
  queryKey: QueryKey;
  shows: string;
};

const email = { fieldId: FIELD, workspaceId: WORKSPACE };
const VIEWS: View[] = [
  {
    name: "email",
    content: (
      <EmailHtmlViewer {...email} entityId={ENTITY} onOpenAttachment={noop} />
    ),
    queryKey: emailHtmlPreviewOptions(email).queryKey,
    shows: SUBJECT,
  },
  {
    name: "email's attachments",
    content: (
      <EmailAttachmentsFacet
        {...email}
        chatHost={EMAIL_CHAT_HOST.parent}
        chatMode={EMAIL_CHAT_MODE.previewOnly}
        entityId={ENTITY}
        fileName="message.eml"
        onResetZoom={noop}
        onSelectedIdChange={noop}
        onZoom={noop}
        overlayActivation={FILE_CHAT_OVERLAY_ACTIVATION.active}
        scaleOffset={0}
        selectedId={null}
      />
    ),
    queryKey: emailHtmlPreviewOptions(email).queryKey,
    shows: ATTACHMENT,
  },
  {
    name: "document's metadata",
    content: <EntityMetadataPanel entityId={ENTITY} workspaceId={WORKSPACE} />,
    queryKey: propertiesOptions(WORKSPACE).queryKey,
    shows: PROPERTY_NAME,
  },
  {
    name: "matter's parties",
    content: <PartiesSection workspaceId={WORKSPACE} />,
    queryKey: workspaceOptions(WORKSPACE).queryKey,
    shows: CLIENT,
  },
];

type Outcome =
  "answered" | "offline" | "waiting" | { status: number; code?: string };
/** A read and its outcome, or the view closed and opened again. */
type Step =
  | { type: "read"; outcome: Outcome; shown: boolean }
  | { type: "reopen"; shown: boolean }
  /** The matter closes to the reader while a page suspends on the answer. */
  | { type: "matter-ends" };

const reads = (outcome: Outcome, shown: boolean): Step => ({
  type: "read",
  outcome,
  shown,
});
const reopens = (shown: boolean): Step => ({ type: "reopen", shown });

const REFUSED = { status: 403, code: "permission_denied" };
const NO_ROLE = { status: 403, code: "forbidden" };
const ACCOUNT_RESTRICTED = { status: 403, code: "account_access_unavailable" };
const GONE = { status: 404 };
const SERVER_ERROR = { status: 500 };
const SIGN_IN_STEP = { status: 403, code: SSO_SIGN_IN_REQUIRED_CODE };
const LATER_READS: { later: string; steps: Step[] }[] = [
  {
    later: "stays through a lost connection, a server error, a sign-in step",
    steps: [
      reads("offline", true),
      reads(SERVER_ERROR, true),
      reads(SIGN_IN_STEP, true),
      reopens(true),
    ],
  },
  {
    later: "goes with a refusal and comes back only with an answer",
    steps: [
      reads(REFUSED, false),
      reads(SERVER_ERROR, false),
      reopens(false),
      reads("offline", false),
      reads("answered", true),
      reads("offline", true),
      reads(NO_ROLE, false),
      reads("answered", true),
      reads(ACCOUNT_RESTRICTED, false),
    ],
  },
  {
    later: "goes when it is not found and comes back only with an answer",
    steps: [
      reads(GONE, false),
      reads("offline", false),
      reads(SIGN_IN_STEP, false),
      reopens(false),
      reads("answered", true),
    ],
  },
  {
    later: "goes when its matter ends and stays away through a lost connection",
    steps: [{ type: "matter-ends" }, reads("offline", false)],
  },
];

test.each(
  VIEWS.flatMap((view) => LATER_READS.map((read) => ({ ...view, ...read }))),
)("the $name $later", async ({ content, queryKey, shows, steps }) => {
  let outcome: Outcome = "answered";
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        if (outcome === "waiting") {
          return await Promise.withResolvers<Response>().promise;
        }
        if (outcome === "offline") {
          throw new TypeError("Failed to fetch");
        }
        if (outcome !== "answered") {
          const { status, code } = outcome;
          return Response.json({ code, message: "Refused" }, { status });
        }
        const { pathname } = new URL(
          input instanceof Request ? input.url : String(input),
        );
        const answer = answerTo(pathname);
        return answer === undefined
          ? await Promise.withResolvers<Response>().promise
          : Response.json(answer);
      },
      { preconnect: noop },
    ),
  );
  const client = createAppQueryClient();
  client.setDefaultOptions({
    queries: { ...client.getDefaultOptions().queries, retryDelay: 0 },
  });
  const open = async () => {
    const router = createRouter({
      routeTree: createRootRoute({ component: () => content }),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();
    return render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider
              user={{
                activeOrganizationId: id(20),
                id: id(21),
                email: "reader@example.test",
                image: null,
                name: "Reader",
                preferredName: null,
                timezoneId: "UTC",
                wordEditShortcut: null,
              }}
            >
              <RouterProvider router={router} />
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
  };
  let view = await open();
  await view.findByText(shows);

  // The views hear of a change in a later task, in this same queue.
  const viewsAreTold = async () => {
    const told = Promise.withResolvers<undefined>();
    notifyManager.schedule(() => told.resolve(undefined));
    await told.promise;
  };
  const follow = async (step: Step) => {
    if (step.type === "reopen") {
      view.unmount();
      outcome = "waiting";
      view = await open();
      expect(view.queryAllByText(shows).length).toBe(step.shown ? 1 : 0);
      return;
    }
    if (step.type === "matter-ends") {
      new QueryObserver(client, {
        queryKey,
        enabled: false,
        suspense: true,
      }).subscribe(noop);
      await act(async () => {
        dropEndedMatterAnswers(client, WORKSPACE);
        await viewsAreTold();
      });
      expect(client.getQueryData(queryKey)).toBeDefined();
      expect(view.queryAllByText(shows).length).toBe(0);
      return;
    }
    outcome = step.outcome;
    await act(async () => {
      await client.refetchQueries({ queryKey, exact: true });
      await viewsAreTold();
    });
    expect(client.getQueryState(queryKey)?.status).toBe(
      step.outcome === "answered" ? "success" : "error",
    );
    // Pages that suspend on the same answer go on with it.
    expect(client.getQueryData(queryKey)).toBeDefined();
    expect(view.queryAllByText(shows).length).toBe(step.shown ? 1 : 0);
  };
  for (const step of steps) {
    await follow(step);
  }
});
