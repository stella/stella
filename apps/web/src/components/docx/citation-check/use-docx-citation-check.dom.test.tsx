import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { CITATION_CHECK_CLAIM_MAX_CHARS } from "@stll/api-contract/citation-check";
import { API_VALIDATION_ERROR_CODE } from "@stll/api-contract/error";
import {
  drainReactScheduler,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";
import { parseTimeZoneId } from "@stll/time";

import type { DocxEditorRef } from "@/components/docx/app-docx-editor";
import messages from "@/i18n/langs/en.json";
import type { OrganizationSettings } from "@/queries/organization-settings";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { act, cleanup, render, renderHook, screen } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { getAnalytics } = await import("@/lib/analytics/provider");
const { memberSessionFor } =
  await import("@/lib/account/auth-session.test-fixtures");
const { roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");
const { useExternalSyncEffect } = await import("@stll/ui/effects");
const { useCitationCheck } =
  await import("@/features/case-law/citation-check/use-citation-check");
const { createRecordedState } = await import("@/testing/recorded-state");
const { useDocxCitationCheck } = await import("./use-docx-citation-check");

const ORGANIZATION_ID = "citation-org";
const USER_ID = "citation-member";
const CITING_SENTENCE =
  "The limitation period runs anew, see sp. zn. 21 Cdo 1234/2020.";

const settings = (status: "enabled" | "hidden" | "undeclared") =>
  ({
    declaredFeatureIds: status === "undeclared" ? [] : ["citation-check"],
    capabilities:
      status === "undeclared" ? {} : { "citation-check": { status } },
    deploymentFeatures: { legalLists: false, invoiceLinks: false },
    documentProcessingMode: "off",
    matterNumberPattern: "{year}/{number}",
    documentNamePattern: null,
    matterNumberPadding: 3,
    matterNumberingEnabled: false,
    protectAiActivity: false,
    notificationDetailsHidden: false,
    citationStyle: null,
    myCitationStyle: null,
    practiceJurisdictions: [],
    promptCachingEnabled: true,
    aiInstructions: "",
    aiInstructionsMaxLength: 3000,
    managedAIResidency: "eu",
    memoryExtractionEnabled: false,
    localRunMaxApprovalMode: "full_auto",
    localRunNetwork: { mode: "open" },
    desktopAIActions: "preferred",
    timeMinimumUnitMinutes: 1,
    timeEditWindowDays: 30,
    timeLockedThroughMonth: null,
    timeNarrativeRequired: false,
    timeZone: parseTimeZoneId("UTC") ?? panic("UTC fixture must exist"),
    primaryJurisdictionTimeZone:
      parseTimeZoneId("UTC") ?? panic("UTC fixture must exist"),
    timeZoneSource: "organization",
  }) satisfies OrganizationSettings;

const clients: InstanceType<typeof QueryClient>[] = [];
const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  mock.restore();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

const renderCitationCheck = (status: "enabled" | "hidden" | "undeclared") => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  client.setQueryData(
    organizationSettingsOptions({
      organizationId: ORGANIZATION_ID,
      userId: USER_ID,
    }).queryKey,
    settings(status),
  );
  client.setQueryData(roleOptions.queryKey, "member");
  client.setQueryData(
    sessionOptions.queryKey,
    memberSessionFor({ userId: USER_ID, locale: "en" }),
  );
  const forwarded: string[] = [];
  const onSelectionTextChange = (selection: { text: string }) => {
    forwarded.push(selection.text);
  };
  const editorRef: { current: DocxEditorRef | null } = { current: null };
  const check =
    createRecordedState<ReturnType<typeof useDocxCitationCheck>>(
      "The citation check",
    );
  // Renders what the editor renders: the hook's props are read back, and its
  // card (the lazily loaded host) is mounted the way the editor mounts it.
  const Harness = () => {
    const citationCheck = useDocxCitationCheck({
      editorRef,
      onSelectionTextChange,
    });
    useExternalSyncEffect(() => {
      check.record(citationCheck);
    }, [citationCheck]);
    return <div>{citationCheck.card}</div>;
  };
  render(
    <QueryClientProvider client={client}>
      <AuthenticatedUserProvider
        user={{
          activeOrganizationId: ORGANIZATION_ID,
          id: USER_ID,
          email: "member@example.test",
          name: "Member",
          image: null,
          preferredName: null,
          timezoneId: "UTC",
          wordEditShortcut: null,
        }}
      >
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <Harness />
          </FormattingProvider>
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
  return { check, onSelectionTextChange, forwarded };
};

/**
 * The editor's selection callback once the check's host is mounted. The host
 * loads lazily; until it has, a selection is forwarded unchecked.
 */
const loadedSelection = async (
  check: ReturnType<typeof renderCitationCheck>["check"],
) => {
  await act(async () => {
    await import("@/components/docx/citation-check/citation-check-host");
    await drainReactScheduler();
  });
  return await check.read(
    ({ editorProps }) => editorProps.onSelectionTextChange,
  );
};

const expectEditorUntouched = async (status: "hidden" | "undeclared") => {
  globalThis.fetch = Object.assign(
    async () =>
      await Promise.resolve(panic("A disabled citation check sent a request")),
    { preconnect: originalFetch.preconnect },
  );
  const { check, onSelectionTextChange, forwarded } =
    renderCitationCheck(status);
  const { editorProps, card } = await check.read((state) => state);
  // The editor's own callback comes back as is, so a selection cannot arm
  // the settle timer or reach the check endpoint.
  expect(editorProps.onSelectionTextChange).toBe(onSelectionTextChange);
  expect(editorProps.customContextMenuItems).toBeUndefined();
  expect(editorProps.onCustomContextAction).toBeUndefined();
  expect(card).toBeNull();
  editorProps.onSelectionTextChange({
    from: 0,
    to: CITING_SENTENCE.length,
    text: CITING_SENTENCE,
  });
  expect(forwarded).toEqual([CITING_SENTENCE]);
};

test("a hidden feature leaves the editor's selection callback alone and requests nothing", async () => {
  await expectEditorUntouched("hidden");
});

test("an undeclared feature leaves the editor's selection callback alone and requests nothing", async () => {
  await expectEditorUntouched("undeclared");
});

test("with the feature enabled a selection naming a decision offers the check and still reaches the editor", async () => {
  const { check, forwarded } = renderCitationCheck("enabled");
  const select = await loadedSelection(check);
  await check.after(
    () => {
      act(() => {
        select({
          from: 0,
          to: CITING_SENTENCE.length,
          text: CITING_SENTENCE,
        });
      });
    },
    ({ editorProps }) => {
      expect(
        editorProps.customContextMenuItems?.map((item) => item.id),
      ).toEqual(["stella.check-citation"]);
      return true;
    },
  );
  expect(forwarded).toEqual([CITING_SENTENCE]);
});

const answerChecksWith = (answer: unknown, status: number) => {
  const requests: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(new Request(input, init).url);
      return await Promise.resolve(Response.json(answer, { status }));
    },
    { preconnect: originalFetch.preconnect },
  );
  return requests;
};

const USAGE_REFUSAL = {
  code: "usage_limit_exceeded",
  message: "Refused",
  reason: "usage_limit_exceeded",
  required: 1,
  available: 0,
};

/** Selects the text and picks "Check citation" from the context menu. */
const checkSelection = async (text: string) => {
  const { check } = renderCitationCheck("enabled");
  const range = { from: 0, to: text.length };
  const select = await loadedSelection(check);
  const choose = await check.after(
    () => {
      act(() => {
        select({ ...range, text });
      });
    },
    ({ editorProps }) => editorProps.onCustomContextAction,
  );
  await act(async () => {
    choose("stella.check-citation", range);
    await Promise.resolve();
  });
};

test("a selection's check refused for usage shows the usage limit and is no failure", async () => {
  const requests = answerChecksWith(USAGE_REFUSAL, 402);
  const capture = spyOn(getAnalytics(), "captureError");
  await checkSelection(CITING_SENTENCE);

  expect(await screen.findByText("AI usage limit reached")).toBeDefined();
  expect(
    screen.queryByText("The citation check did not complete. Try again."),
  ).toBeNull();
  expect(requests).toHaveLength(1);
  expect(capture).not.toHaveBeenCalled();
});

const selectionOfLength = (length: number) =>
  CITING_SENTENCE.padEnd(length, " and so on");

test("a selection longer than a check judges asks for a shorter one and sends nothing", async () => {
  const requests = answerChecksWith(USAGE_REFUSAL, 402);
  const capture = spyOn(getAnalytics(), "captureError");
  await checkSelection(selectionOfLength(CITATION_CHECK_CLAIM_MAX_CHARS + 1));

  expect(
    await screen.findByText(
      "The selected text is too long to check. Select at most 2,000 characters.",
    ),
  ).toBeDefined();
  expect(requests).toEqual([]);
  expect(capture).not.toHaveBeenCalled();
});

test("a selection as long as a check judges is sent", async () => {
  const requests = answerChecksWith(USAGE_REFUSAL, 402);
  await checkSelection(selectionOfLength(CITATION_CHECK_CLAIM_MAX_CHARS));

  expect(await screen.findByText("AI usage limit reached")).toBeDefined();
  expect(requests).toHaveLength(1);
});

test("a selection the endpoint does not accept is final and reported once", async () => {
  const requests = answerChecksWith(
    { code: API_VALIDATION_ERROR_CODE, message: "Invalid request" },
    422,
  );
  const capture = spyOn(getAnalytics(), "captureError");
  await checkSelection(CITING_SENTENCE);

  expect(
    await screen.findByText("This citation cannot be checked."),
  ).toBeDefined();
  expect(
    screen.queryByText("The citation check did not complete. Try again."),
  ).toBeNull();
  expect(requests).toHaveLength(1);
  expect(capture).toHaveBeenCalledTimes(1);
});

test("a settled paragraph's check refused for usage stays quiet", async () => {
  const requests = answerChecksWith(USAGE_REFUSAL, 402);
  const capture = spyOn(getAnalytics(), "captureError");
  const { result } = renderHook(() => useCitationCheck());
  await act(
    async () =>
      await result.current.runSettledParagraph({
        blockId: null,
        paragraphText: CITING_SENTENCE,
      }),
  );

  expect(requests).toHaveLength(1);
  expect(result.current.state).toEqual({ results: [], pending: null });
  expect(capture).not.toHaveBeenCalled();
});
