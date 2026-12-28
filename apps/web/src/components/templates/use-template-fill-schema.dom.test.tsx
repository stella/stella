import type { ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, spyOn, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { api } from "@/lib/api";
import { observeDownloads } from "@/testing/browser-download.test-fixtures";
import {
  downloadDocxFixture,
  downloadedDocumentXml,
} from "@/testing/download-docx.test-fixtures";

GlobalRegistrator.register({ url: "http://localhost:3000/template-fill" });

const TEMPLATE_ID = "00000000-0000-4000-8000-000000000001";
const originalFetch = globalThis.fetch;
const discoveredTemplateIds: unknown[] = [];
let version = 1;
const sync = Promise.withResolvers<undefined>();
const syncStarted = Promise.withResolvers<undefined>();
const linkedClause = () => ({
  id: "link_1",
  clauseId: "clause_1",
  clauseVariantId: null,
  clauseVariantLabel: null,
  clauseVersionId: `version_${version}`,
  slotName: "terms",
  sortOrder: 0,
  insertedAt: "2026-01-01",
  clause: { id: "clause_1", title: "Terms", currentVersion: 2 },
  clauseVersion: { id: `version_${version}`, version },
  clauseVariant: null,
  isOutdated: version === 1,
  variantDeleted: false,
});
type FilledTemplate = NonNullable<
  Awaited<ReturnType<ReturnType<typeof api.templates>["fill"]["post"]>>["data"]
>;
/** A fill whose template asks no AI for anything. */
const FILLED = {
  download: {
    downloadUrl: "http://localhost:3001/filled.docx",
    fileName: "filled-Restored_Contract.docx",
    contentType: DOCX_MIME_TYPE,
    sizeBytes: 1,
    sha256: "a".repeat(64),
    expiresAt: "2099-01-01T00:00:00.000Z",
  },
  diagnostics: {
    unmatchedPlaceholders: [],
    aiFieldErrors: [],
    undecidedConditions: [],
    clauseWarnings: [],
    structureErrors: [],
    unusedValues: [],
    unrestoredFields: [],
  },
  ranOn: null,
} satisfies FilledTemplate;
const requests: string[] = [];
const submittedFills: unknown[] = [];
let filledDocument: ArrayBuffer | undefined;
let fillGate: Promise<Response | undefined> | undefined;
const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  requests.push(url.pathname);
  if (url.pathname === `/v1/templates/${TEMPLATE_ID}/fill`) {
    if (typeof init?.body !== "string") {
      throw new TypeError("Expected JSON fill body");
    }
    submittedFills.push(JSON.parse(init.body));
    const refusal = await fillGate;
    if (refusal) {
      return refusal.clone();
    }
    return Response.json(FILLED);
  }
  if (url.pathname.startsWith("/api/auth/")) {
    return Response.json(null);
  }
  if (url.pathname === `/v1/templates/${TEMPLATE_ID}/clauses`) {
    return Response.json({ links: [linkedClause()] });
  }
  if (url.pathname === `/v1/templates/${TEMPLATE_ID}/clause-slots`) {
    return Response.json({ slots: [] });
  }
  if (url.pathname === `/v1/templates/${TEMPLATE_ID}/clauses/sync`) {
    syncStarted.resolve(undefined);
    await sync.promise;
    version = 2;
    return Response.json({ syncedCount: 1 });
  }
  if (url.pathname === `/v1/templates/${TEMPLATE_ID}`) {
    return Response.json({
      fileName: "terms.docx",
      download: { downloadUrl: "http://localhost:3001/source.docx" },
      manifest: { version: 1, fields: [] },
    });
  }
  if (url.pathname === "/source.docx" || url.pathname === "/filled.docx") {
    const bytes =
      url.pathname === "/source.docx"
        ? await downloadDocxFixture("{{party}}")
        : filledDocument;
    if (!bytes) {
      throw new TypeError("Unexpected template download");
    }
    return new Response(bytes, { headers: { "content-type": DOCX_MIME_TYPE } });
  }
  if (url.pathname === "/v1/templates/discover") {
    const body = init?.body;
    if (!(body instanceof FormData) && typeof body !== "string") {
      throw new TypeError("expected a FormData or JSON request body");
    }
    const payload: { templateId?: unknown; file?: unknown } =
      body instanceof FormData
        ? { templateId: body.get("templateId"), file: body.get("file") }
        : JSON.parse(body);
    expect(payload.file).toBeUndefined();
    const templateId = payload.templateId;
    discoveredTemplateIds.push(templateId);
    // The template body has no variable; only stored-source discovery adds
    // the linked clause's declaration.
    return Response.json({
      fields:
        templateId === TEMPLATE_ID
          ? [
              {
                path: version === 1 ? "party" : "updatedParty",
                kind: "string",
                count: 1,
                label: version === 1 ? "Clause party" : "Updated clause party",
                required: true,
              },
            ]
          : [],
      conditions: [],
      structureErrors: [],
    });
  }
  throw new TypeError(`Unexpected template form request: ${url.pathname}`);
};
globalThis.fetch = Object.assign(fakeFetch, {
  preconnect: originalFetch.preconnect,
});

const { act, cleanup, render, waitFor, fireEvent, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { letterheadOptions } = await import("@/queries/organization-settings");
const { stellaToast } = await import("@stll/ui/toast");
const { TemplateForm } = await import("./template-form");
const { ClauseDriftPopover } =
  await import("@/routes/knowledge/-components/template-studio-inspector");
const { useTemplateFillSchema } = await import("./use-template-fill-schema");

afterAll(async () => {
  cleanup();
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const renderFillPage = (children: ReactElement) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(sessionOptions.queryKey, {
    ...MEMBER_SESSION,
    session: { ...MEMBER_SESSION.session, activeOrganizationId: "org-1" },
  });
  queryClient.setQueryData(roleOptions.queryKey, "member");
  queryClient.setQueryData(
    letterheadOptions({ organizationId: "org-1", userId: "user-1" }).queryKey,
    { configured: true, revision: "a".repeat(64) },
  );
  const rootRoute = router.createRootRoute({ component: () => children });
  const appRouter = router.createRouter({
    routeTree: rootRoute,
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <AuthenticatedUserProvider
        user={{
          activeOrganizationId: "org-1",
          email: "member@example.test",
          id: "user-1",
          image: null,
          name: "Member",
          preferredName: null,
          timezoneId: "UTC",
          wordEditShortcut: null,
        }}
      >
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <router.RouterProvider router={appRouter} />
          </FormattingProvider>
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
  return { view, queryClient };
};

test("saved-template discovery supplies a required clause-only input to the mounted fill form", async () => {
  const values: Record<string, unknown>[] = [];
  const FillPage = () => {
    const schema = useTemplateFillSchema(TEMPLATE_ID);
    if (schema.state !== "ready") {
      return <span>{schema.state}</span>;
    }
    return (
      <>
        <ClauseDriftPopover
          outdated={[linkedClause()]}
          templateId={TEMPLATE_ID}
        />
        <TemplateForm
          fields={schema.schema.fields}
          conditions={schema.schema.conditions}
          structureErrors={schema.schema.structureErrors}
          fileName={schema.fileName}
          templateId={TEMPLATE_ID}
          onBack={() => undefined}
          onDone={() => undefined}
          onValuesChange={(value) => {
            values.push(value);
          }}
        />
      </>
    );
  };
  const { view, queryClient } = renderFillPage(<FillPage />);
  try {
    await waitFor(() =>
      expect(
        view.getByRole("textbox", { name: /Clause party/u }),
      ).toBeDefined(),
    );
    const input = view.getByRole("textbox", { name: /Clause party/u });
    if (!(input instanceof HTMLTextAreaElement)) {
      throw new TypeError("Expected clause-only text area");
    }
    expect(view.container.textContent).toContain("Clause party");
    expect(discoveredTemplateIds).toEqual([TEMPLATE_ID]);
    expect(requests).toContain("/v1/templates/discover");
    fireEvent.change(input, { target: { value: "Acme" } });
    await waitFor(() => expect(values.at(-1)?.["party"]).toBe("Acme"));
    expect(requests).not.toContain("/source.docx");
    fireEvent.click(view.getByRole("button", { name: /update/iu }));
    await waitFor(() =>
      expect(
        view.getByRole("button", { name: messages.clauses.syncAllOutdated }),
      ).toBeDefined(),
    );
    fireEvent.click(
      view.getByRole("button", { name: messages.clauses.syncAllOutdated }),
    );
    await syncStarted.promise;
    expect(view.getByRole("textbox", { name: /Clause party/u })).toBeDefined();
    sync.resolve(undefined);
    await waitFor(() =>
      expect(
        view.getByRole("textbox", { name: /Updated clause party/u }),
      ).toBeDefined(),
    );
    expect(discoveredTemplateIds.length).toBeGreaterThan(1);
    const discoveries = queryClient
      .getQueryCache()
      .findAll()
      .filter(
        (query) =>
          query.queryKey.at(-2) === "fill-discover" &&
          query.queryKey.at(-1) !== "",
      );
    expect(
      new Set(discoveries.map((query) => query.queryKey.at(-1))).size,
    ).toBe(2);
    expect(view.queryByRole("textbox", { name: /^Clause party/u })).toBeNull();
  } finally {
    view.unmount();
    queryClient.clear();
  }
});

test("a required field that is left empty is marked until it is filled", async () => {
  const { view, queryClient } = renderFillPage(
    <TemplateForm
      conditions={[]}
      fields={[
        {
          path: "party",
          kind: "string",
          label: "Party",
          required: true,
          count: 1,
        },
        {
          path: "amount",
          kind: "string",
          inputType: "number",
          label: "Amount",
          required: true,
          count: 1,
        },
        { path: "note", kind: "string", label: "Note", count: 1 },
      ]}
      fileName="Restored_Contract.docx"
      structureErrors={[]}
      templateId={TEMPLATE_ID}
      onBack={() => undefined}
      onDone={() => undefined}
    />,
  );
  const field = (label: string) =>
    view.getByLabelText(new RegExp(`^${label}`, "u"));
  const marked = (label: string) =>
    field(label).getAttribute("aria-invalid") === "true";
  try {
    const party = await view.findByRole("textbox", { name: /^Party/u });
    const names = ["Party", "Amount", "Note"];
    expect(names.map(marked)).toEqual([false, false, false]);
    for (const name of names) {
      fireEvent.blur(field(name));
    }
    await waitFor(() => expect(names.map(marked)).toEqual([true, true, false]));
    fireEvent.change(party, { target: { value: "The tenant" } });
    await waitFor(() =>
      expect(names.map(marked)).toEqual([false, true, false]),
    );
  } finally {
    view.unmount();
    queryClient.clear();
  }
});

test("submitting restored values copies nested paths and preserves existing numeric and repeat values", async () => {
  submittedFills.length = 0;
  filledDocument = await downloadDocxFixture("Main, Prague");
  using saved = observeDownloads();
  const downloads: string[] = [];
  const restoredAddress = { city: "Prague" };
  const segments = Array.from(
    { length: 1024 },
    (_, index) => `section${index}`,
  );
  const deepPath = [...segments, "title"].join(".");
  const initialValues = {
    address: restoredAddress,
    "address.street": "Main",
    amount: " 12.5 ",
    scientific: "1e3",
    unbounded: "Infinity",
    approved: false,
    hidden: "not sent",
    show_hidden: false,
    "__array_signers.people": [0],
    "signers.people[0].address.city": "Brno",
    "signers.people[0].amount": "3",
    [deepPath]: "Deep clause",
    "section.": "not sent",
  };
  const { view, queryClient } = renderFillPage(
    <TemplateForm
      conditions={[]}
      fields={[
        { path: "address", kind: "string", count: 1 },
        { path: "address.street", kind: "string", count: 1 },
        { path: "amount", kind: "string", inputType: "number", count: 1 },
        { path: "scientific", kind: "string", inputType: "number", count: 1 },
        { path: "unbounded", kind: "string", inputType: "number", count: 1 },
        { path: "approved", kind: "boolean", count: 1 },
        {
          path: "hidden",
          kind: "string",
          visibleWhen: "show_hidden",
          count: 1,
        },
        {
          path: "signers.people",
          kind: "array",
          count: 1,
          itemFields: [
            { path: "address.city", kind: "string", count: 1 },
            { path: "amount", kind: "string", inputType: "number", count: 1 },
          ],
        },
        { path: deepPath, kind: "string", count: 1 },
        { path: "section.", kind: "string", count: 1 },
      ]}
      fileName="Restored_Contract.docx"
      initialValues={initialValues}
      onBack={() => undefined}
      onDone={(filename) => {
        downloads.push(filename);
      }}
      structureErrors={[]}
      templateId={TEMPLATE_ID}
    />,
  );
  try {
    fireEvent.click(
      await view.findByRole("button", { name: messages.common.download }),
    );
    fireEvent.click(
      await view.findByRole("menuitem", {
        name: messages.templates.downloadDocx,
      }),
    );
    // A restored object value displays as an empty scalar; keep the real
    // optional-field confirmation in the submission path.
    fireEvent.click(
      await view.findByRole("button", {
        name: messages.templates.downloadAnyway,
      }),
    );
    await waitFor(() =>
      expect(downloads).toEqual(["filled-Restored_Contract.docx"]),
    );
    expect(requests).toContain("/filled.docx");
    expect(
      await downloadedDocumentXml(
        saved.singleBlob("filled-Restored_Contract.docx"),
      ),
    ).toContain("Main, Prague");
    expect(submittedFills).toHaveLength(1);
    expect(restoredAddress).toEqual({ city: "Prague" });
    const submitted = submittedFills.at(0);
    expect(submitted).toMatchObject({
      values: {
        address: { city: "Prague", street: "Main" },
        amount: 12.5,
        scientific: 1000,
        // JSON transport preserves the existing Number("Infinity") serialization.
        unbounded: null,
        approved: false,
        "signers.people": [{ "address.city": "Brno", amount: 3 }],
      },
    });
    if (
      typeof submitted !== "object" ||
      submitted === null ||
      !("values" in submitted)
    ) {
      throw new TypeError("Expected submitted fill values");
    }
    let current: unknown = submitted.values;
    expect(current).not.toHaveProperty("hidden");
    expect(current).not.toHaveProperty("section");
    for (const segment of [...segments, "title"]) {
      if (typeof current !== "object" || current === null) {
        throw new TypeError("Submitted path ended before its field value");
      }
      current = Reflect.get(current, segment);
    }
    expect(current).toBe("Deep clause");
    expect(initialValues[deepPath]).toBe("Deep clause");
  } finally {
    filledDocument = undefined;
    submittedFills.length = 0;
    view.unmount();
    queryClient.clear();
  }
});

test("template generation holds the submitted fields through refusal and downloads one corrected document after retry", async () => {
  submittedFills.length = 0;
  const completed: string[] = [];
  using downloads = observeDownloads();
  const held = Promise.withResolvers<Response>();
  const retry = Promise.withResolvers<undefined>();
  filledDocument = await downloadDocxFixture("Corrected party");
  fillGate = held.promise;
  const { view, queryClient } = renderFillPage(
    <TemplateForm
      conditions={[]}
      fields={[
        {
          path: "party",
          kind: "string",
          label: "Party",
          required: true,
          count: 1,
        },
      ]}
      fileName="Restored_Contract.docx"
      structureErrors={[]}
      templateId={TEMPLATE_ID}
      onBack={() => undefined}
      onDone={(filename) => {
        completed.push(filename);
      }}
    />,
  );
  try {
    const field = () => view.getByRole("textbox", { name: /^Party/u });
    const input = await view.findByRole("textbox", { name: /^Party/u });
    const form = input.closest("form");
    if (!form) {
      throw new TypeError("Expected fill form");
    }
    fireEvent.change(input, { target: { value: "First party" } });
    fireEvent.click(
      await view.findByRole("button", { name: messages.common.download }),
    );
    fireEvent.click(
      await view.findByRole("menuitem", {
        name: messages.templates.downloadDocx,
      }),
    );
    await waitFor(() => expect(submittedFills).toHaveLength(1));
    expect(submittedFills.at(0)).toMatchObject({
      applyLetterhead: true,
      values: { party: "First party" },
    });
    await waitFor(() => expect(view.queryByRole("menu") === null).toBe(true));
    // Each group has its own fieldset inside the submission lock.
    expect(input.closest("fieldset[disabled][inert]")).not.toBeNull();
    fireEvent.submit(form);
    await act(async () => {
      held.resolve(
        Response.json({ message: "Generation refused" }, { status: 422 }),
      );
      await held.promise;
    });
    await waitFor(() =>
      expect(
        field().closest("fieldset[disabled],fieldset[inert]") === null,
      ).toBe(true),
    );
    expect(submittedFills).toHaveLength(1);
    expect(view.getByDisplayValue("First party")).toBe(field());
    expect(completed).toEqual([]);
    expect(downloads.clicks).toEqual([]);
    const letterhead = view.getByRole("switch", {
      name: messages.common.letterhead.template,
    });
    fireEvent.click(letterhead);
    await waitFor(() =>
      expect(letterhead.getAttribute("aria-checked")).toBe("false"),
    );
    fillGate = retry.promise;
    fireEvent.change(field(), { target: { value: "Corrected party" } });
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    await waitFor(() => expect(submittedFills).toHaveLength(2));
    expect(submittedFills.at(1)).toMatchObject({
      applyLetterhead: false,
      values: { party: "Corrected party" },
    });
    expect(input.closest("fieldset[disabled][inert]")).not.toBeNull();
    await act(async () => {
      retry.resolve(undefined);
      await retry.promise;
    });
    await waitFor(() =>
      expect(completed).toEqual(["filled-Restored_Contract.docx"]),
    );
    expect(submittedFills).toHaveLength(2);
    const file = downloads.singleBlob("filled-Restored_Contract.docx");
    expect(file.type).toBe(DOCX_MIME_TYPE);
    const xml = await downloadedDocumentXml(file);
    expect(xml).toContain("Corrected party");
    expect(xml).not.toContain("{{party}}");
    expect(field().closest("fieldset[disabled],fieldset[inert]") === null).toBe(
      true,
    );
  } finally {
    held.resolve(
      Response.json({ message: "Generation refused" }, { status: 422 }),
    );
    retry.resolve(undefined);
    fillGate = undefined;
    filledDocument = undefined;
    submittedFills.length = 0;
    view.unmount();
    queryClient.clear();
  }
});

test("a template form closes its own validation notice on valid submit without closing another form's notice", async () => {
  submittedFills.length = 0;
  using _downloads = observeDownloads();
  filledDocument = await downloadDocxFixture("Valid party");
  const addSpy = spyOn(stellaToast, "add");
  const closeSpy = spyOn(stellaToast, "close");
  const fieldDef = [
    {
      path: "party",
      kind: "string" as const,
      label: "Party",
      required: true,
      count: 1,
    },
  ];
  const { view, queryClient } = renderFillPage(
    <div>
      <section aria-label="Form A">
        <TemplateForm
          conditions={[]}
          fields={fieldDef}
          fileName="Form_A.docx"
          structureErrors={[]}
          templateId={TEMPLATE_ID}
          onBack={() => undefined}
          onDone={() => undefined}
        />
      </section>
      <section aria-label="Form B">
        <TemplateForm
          conditions={[]}
          fields={fieldDef}
          fileName="Form_B.docx"
          structureErrors={[]}
          templateId={TEMPLATE_ID}
          onBack={() => undefined}
          onDone={() => undefined}
        />
      </section>
    </div>,
  );
  try {
    const sectionA = await view.findByRole("region", { name: "Form A" });
    const sectionB = await view.findByRole("region", { name: "Form B" });
    const formA = sectionA.querySelector("form");
    const formB = sectionB.querySelector("form");
    if (!formA || !formB) {
      throw new Error("Expected both template forms to render");
    }

    // Form A fails validation and opens its validation notice.
    act(() => {
      fireEvent.submit(formA);
    });
    const addedA = addSpy.mock.calls.find(
      ([opts]) => opts.title === messages.templates.validationErrors,
    )?.[0];
    expect(addedA?.id).toBeDefined();
    const formAToastId = addedA?.id;

    // Form B submits validly: it closes only its own toast ID, never Form A's.
    const inputB = within(sectionB).getByRole("textbox", { name: /^Party/u });
    fireEvent.change(inputB, { target: { value: "Valid party" } });
    act(() => {
      fireEvent.submit(formB);
    });
    await waitFor(() => expect(submittedFills).toHaveLength(1));
    expect(closeSpy).toHaveBeenCalled();
    expect(closeSpy.mock.calls.map(([id]) => id)).not.toContain(formAToastId);

    // Once Form A is filled and submitted, Form A closes its own notice.
    const inputA = within(sectionA).getByRole("textbox", { name: /^Party/u });
    fireEvent.change(inputA, { target: { value: "Valid party" } });
    act(() => {
      fireEvent.submit(formA);
    });
    await waitFor(() => expect(submittedFills).toHaveLength(2));
    expect(closeSpy.mock.calls.map(([id]) => id)).toContain(formAToastId);
  } finally {
    addSpy.mockRestore();
    closeSpy.mockRestore();
    filledDocument = undefined;
    submittedFills.length = 0;
    view.unmount();
    queryClient.clear();
  }
});

test("a date draft blocks both the download menu and moving a template to a matter", async () => {
  submittedFills.length = 0;
  using downloads = observeDownloads();
  filledDocument = await downloadDocxFixture("2026-02-28");
  const { view, queryClient } = renderFillPage(
    <TemplateForm
      conditions={[]}
      fields={[
        {
          path: "start",
          kind: "string",
          inputType: "date",
          label: "Start date",
          required: true,
          count: 1,
        },
      ]}
      initialValues={{ start: "2026-02-03" }}
      fileName="Restored_Contract.docx"
      structureErrors={[]}
      templateId={TEMPLATE_ID}
      saveTarget={{ kind: "chooseMatter", onCreated: () => undefined }}
      onBack={() => undefined}
      onDone={() => undefined}
    />,
  );
  try {
    const input = await view.findByRole("textbox", { name: /^Start date/u });
    const download = async () => {
      fireEvent.click(
        await view.findByRole("button", { name: messages.common.download }),
      );
      fireEvent.click(
        await view.findByRole("menuitem", {
          name: messages.templates.downloadDocx,
        }),
      );
      await waitFor(() => expect(view.queryByRole("menu") === null).toBe(true));
    };
    fireEvent.change(input, { target: { value: "2026-02-31" } });
    fireEvent.blur(input);
    await download();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    fireEvent.click(
      view.getByRole("button", { name: messages.templates.moveToMatter }),
    );
    expect(
      view.queryByRole("dialog", { name: messages.templates.moveToMatter }),
    ).toBeNull();
    expect(submittedFills).toEqual([]);
    expect(downloads.clicks).toEqual([]);
    fireEvent.change(input, { target: { value: "2026-02-28" } });
    fireEvent.blur(input);
    await download();
    await waitFor(() => expect(downloads.clicks).toHaveLength(1));
    expect(submittedFills).toEqual([
      expect.objectContaining({ values: { start: "2026-02-28" } }),
    ]);
  } finally {
    view.unmount();
    queryClient.clear();
    filledDocument = undefined;
    submittedFills.length = 0;
  }
});
