import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Result } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";
import { ok } from "node:assert";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import {
  isDisabledControl,
  pressWhenEnabled,
} from "@/__fixtures__/disabled-control";
import type { DocumentDesign } from "@/features/style-sets/style-set-picker-dialog";
import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization",
});
const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { OrganizationLetterheadRow } =
  await import("@/components/letterhead/organization-letterhead-row");
const { StyleSetPickerDialog } =
  await import("@/features/style-sets/style-set-picker-dialog");

afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const user = {
  activeOrganizationId: "org-1",
  email: "member@example.test",
  id: "member-1",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

const mount = (role: "owner" | "member" | "external") => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(roleOptions.queryKey, role);
  const creations: DocumentDesign[] = [];
  const renderPage = (
    picker: boolean,
    kind: "document" | "template" = "document",
  ) => (
    <QueryClientProvider client={client}>
      <AuthenticatedUserProvider user={user}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <TooltipProvider>
            <OrganizationLetterheadRow />
            {kind === "template" ? (
              <StyleSetPickerDialog
                kind="template"
                open={picker}
                onOpenChange={() => {}}
                title={messages.templates.newTemplate}
                initialName={messages.templates.untitledTemplate}
                onCreate={async () => true}
              />
            ) : (
              <StyleSetPickerDialog
                kind="document"
                open={picker}
                onOpenChange={() => {}}
                title={messages.styleSets.newDocument}
                initialName={messages.styleSets.untitledDocument}
                onCreate={async (_, __, design) => {
                  creations.push(design);
                  return true;
                }}
              />
            )}
          </TooltipProvider>
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>
  );
  const view = render(renderPage(false));
  return {
    client,
    creations,
    picker: (open: boolean) => view.rerender(renderPage(open)),
    templatePicker: () => view.rerender(renderPage(true, "template")),
  };
};

const fileButton = (name: string) => screen.getByRole("button", { name });
const selectAction = async (name: string) => {
  await waitFor(() =>
    expect(isDisabledControl(fileButton(messages.common.actions))).toBe(false),
  );
  fireEvent.keyDown(fileButton(messages.common.actions), {
    key: "ArrowDown",
    code: "ArrowDown",
  });
  fireEvent.click(await screen.findByRole("menuitem", { name }));
};

const customize = async () => {
  const button = await screen.findByRole("button", {
    name: messages.common.customize,
  });
  expect(button.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(button);
};

const selectFile = (name: string) => {
  const input = document.querySelector('input[type="file"]');
  ok(input instanceof HTMLInputElement);
  fireEvent.change(input, {
    target: { files: [new File(["fixture"], name, { type: DOCX_MIME_TYPE })] },
  });
};

test("a stale replacement reloads the setting; each new blank starts opted in until removal", async () => {
  let configured = false;
  let revision = "initial";
  const saved: string[] = [];
  const reads: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === "/api/auth/get-session") {
        return Response.json({
          session: {
            userId: user.id,
            activeOrganizationId: user.activeOrganizationId,
          },
          user,
        });
      }
      if (path === "/v1/style-sets") {
        return Response.json({ items: [] });
      }
      if (path === "/v1/organization-settings/document-designs") {
        return Response.json({ configured, designs: [], letterheads: [] });
      }
      if (path === "/v1/style-sets/preview-design") {
        return Response.json({ message: "Unavailable" }, { status: 503 });
      }
      if (path !== "/v1/organization-settings/letterhead") {
        throw new TypeError("Unexpected settings request");
      }
      if (request.method === "GET") {
        reads.push(revision);
        return Response.json({ configured, revision });
      }
      if (request.method === "POST") {
        const body = init?.body;
        ok(body instanceof FormData);
        if (body.get("revision") !== revision) {
          return Response.json(
            { code: "version_conflict", message: "Setting changed" },
            { status: 409 },
          );
        }
        const file = body.get("file");
        ok(file instanceof File);
        saved.push(file.name);
        revision = file.name;
        configured = true;
      } else {
        expect(request.method).toBe("DELETE");
        expect(await request.json()).toEqual({ revision });
        configured = false;
        revision = "removed";
      }
      return Response.json({ configured });
    },
    { preconnect: originalFetch.preconnect },
  );
  const { client, picker, templatePicker, creations } = mount("owner");
  // The signed-in frame has read the session; a save refreshes for its owner.
  await act(async () => await client.query(sessionOptions));
  const { actions, chooseFile, letterhead, remove } = messages.common;
  const replace = async () => {
    await selectAction(letterhead.replace);
    const dialog = within(await screen.findByRole("dialog"));
    await dialog.findByText(letterhead.description);
    await pressWhenEnabled(() =>
      dialog.getByRole("button", { name: chooseFile }),
    );
  };
  fireEvent.click(await screen.findByRole("button", { name: chooseFile }));
  selectFile("first.docx");
  await waitFor(() => expect(reads).toContain("first.docx"));
  await replace();
  revision = "other-admin";
  selectFile("stale.docx");
  await waitFor(() => expect(reads).toContain("other-admin"));
  expect(saved).toEqual(["first.docx"]);
  await replace();
  selectFile("replacement.docx");
  await waitFor(() => expect(reads).toContain("replacement.docx"));
  expect(saved).toEqual(["first.docx", "replacement.docx"]);

  for (const optOut of [true, false]) {
    picker(true);
    await customize();
    const control = await screen.findByRole("switch", { name: letterhead.use });
    expect(control.getAttribute("aria-checked")).toBe("true");
    if (optOut) {
      fireEvent.click(control);
      await waitFor(() =>
        expect(control.getAttribute("aria-checked")).toBe("false"),
      );
    }
    fireEvent.click(fileButton(messages.styleSets.create));
    await waitFor(() =>
      expect(creations.at(-1)?.stationery.type).toBe(
        optOut ? "none" : "organization",
      ),
    );
    picker(false);
  }
  expect(creations).toEqual([
    { stationery: { type: "none" } },
    { stationery: { type: "organization" } },
  ]);
  await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  await waitFor(() =>
    expect(isDisabledControl(fileButton(actions))).toBe(false),
  );
  templatePicker();
  const template = within(await screen.findByRole("dialog"));
  expect(template.queryByRole("switch", { name: letterhead.use })).toBeNull();
  expect(
    isDisabledControl(
      template.getByRole("button", { name: messages.styleSets.create }),
    ),
  ).toBe(false);
  picker(false);
  await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  await selectAction(remove);
  const dialog = within(await screen.findByRole("alertdialog"));
  fireEvent.change(dialog.getByRole("textbox"), {
    target: { value: letterhead.title },
  });
  fireEvent.click(dialog.getByRole("button", { name: remove }));
  await waitFor(() => expect(reads).toContain("removed"));
  await screen.findByRole("button", { name: chooseFile });
  picker(true);
  await screen.findByRole("button", { name: messages.styleSets.create });
  await customize();
  expect(screen.queryByRole("switch", { name: letterhead.use })).toBeNull();
  cleanup();
  client.clear();
});

test("members see status without administration and external collaborators never fetch it", async () => {
  let reads = 0;
  globalThis.fetch = Object.assign(
    async () => {
      reads += 1;
      return Response.json({ configured: true, revision: "member" });
    },
    { preconnect: originalFetch.preconnect },
  );
  const { client } = mount("member");
  await screen.findByText(messages.styleSets.defaultBadge);
  expect(
    screen.queryByRole("button", { name: messages.common.remove }),
  ).toBeNull();
  expect(
    screen.queryByRole("button", { name: messages.common.actions }),
  ).toBeNull();
  cleanup();
  client.clear();
  const external = mount("external");
  expect(screen.queryByText(messages.common.letterhead.title)).toBeNull();
  expect(reads).toBe(1);
  cleanup();
  external.client.clear();
});

test("chat reopens the same output on retry, re-applies on edit and refuses an outdated stamp", async () => {
  const { createDraftLetterhead } = await import("./draft-letterhead");
  const { ZipArchive } = await import("@stll/docx-core/zip");
  const { createDocx, createEmptyDocument } = await import("@stll/folio-core");
  const donor = new ZipArchive();
  const word = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const rel =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const relationships =
    "http://schemas.openxmlformats.org/package/2006/relationships";
  donor.set(
    "[Content_Types].xml",
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/></Types>',
  );
  donor.set(
    "_rels/.rels",
    `<Relationships xmlns="${relationships}"><Relationship Id="root" Type="${rel}/officeDocument" Target="word/document.xml"/></Relationships>`,
  );
  donor.set(
    "word/document.xml",
    `<w:document xmlns:w="${word}" xmlns:r="${rel}"><w:body><w:p/><w:sectPr><w:headerReference w:type="default" r:id="header"/></w:sectPr></w:body></w:document>`,
  );
  donor.set(
    "word/_rels/document.xml.rels",
    `<Relationships xmlns="${relationships}"><Relationship Id="header" Type="${rel}/header" Target="header1.xml"/></Relationships>`,
  );
  donor.set(
    "word/header1.xml",
    `<w:hdr xmlns:w="${word}"><w:p><w:r><w:t>Office</w:t></w:r></w:p></w:hdr>`,
  );
  const docxBase64 = Buffer.from(await donor.generate()).toString("base64");
  const requests: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input);
      requests.push(url.pathname);
      if (url.searchParams.get("revision") !== "current") {
        return Response.json(
          { code: "version_conflict", message: "Setting changed" },
          { status: 409 },
        );
      }
      return Response.json({ docxBase64 });
    },
    { preconnect: originalFetch.preconnect },
  );
  const queryClient = new QueryClient();
  const caller = {
    queryClient,
    organizationId: user.activeOrganizationId,
    userId: user.id,
  };
  expect(createDraftLetterhead({ ...caller, revision: null })).toBeNull();
  const prepare = createDraftLetterhead({ ...caller, revision: "current" });
  ok(prepare);
  const draft = await createDocx(
    createEmptyDocument({ initialText: "First paragraph" }),
  );
  const first = (await prepare(draft)).unwrap();
  expect((await prepare(draft.slice(0))).unwrap()).toEqual(first);
  expect(requests).toEqual(["/v1/organization-settings/letterhead/content"]);
  const edited = (
    await prepare(
      await createDocx(
        createEmptyDocument({ initialText: "Revised paragraph" }),
      ),
    )
  ).unwrap();
  const reopened = await ZipArchive.read(first);
  expect(await reopened.entry("word/header1.xml")?.text()).toContain("Office");
  expect(await reopened.entry("word/document.xml")?.text()).toContain(
    "First paragraph",
  );
  expect(
    await (await ZipArchive.read(edited)).entry("word/document.xml")?.text(),
  ).toContain("Revised paragraph");
  expect(requests).toHaveLength(2);
  const stale = createDraftLetterhead({ ...caller, revision: "stale" });
  ok(stale);
  const refusal = await Result.tryPromise(async () => await stale(draft));
  ok(Result.isError(refusal));
  expect(refusal.error.cause).toMatchObject({ status: 409 });
  queryClient.clear();
});

test("failed status reads block implicit application and let the author explicitly opt out", async () => {
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === "/v1/style-sets") {
        return Response.json({ items: [] });
      }
      return Response.json({ message: "Unavailable" }, { status: 503 });
    },
    { preconnect: originalFetch.preconnect },
  );
  const { client, picker, creations } = mount("member");
  picker(true);
  const withoutDesign = await screen.findByRole("button", {
    name: messages.styleSets.compose.withoutDesign,
  });
  expect(
    screen.queryByRole("button", { name: messages.styleSets.create }),
  ).toBeNull();
  expect(creations).toEqual([]);
  fireEvent.click(withoutDesign);
  fireEvent.click(
    await screen.findByRole("button", { name: messages.styleSets.create }),
  );
  await waitFor(() =>
    expect(creations).toEqual([{ stationery: { type: "none" } }]),
  );
  cleanup();
  client.clear();
});

test("preview examples never become document text and a saved design contains only choices", async () => {
  const { compose } = messages.styleSets;
  const previews: unknown[] = [];
  const saved: unknown[] = [];
  const id = "8f61449c-0995-4290-9c2c-dd01dfe1c59f";
  const name = "External exhibits";
  const options = {
    styleSetId: null,
    stationery: { type: "none" },
    body: "blank",
    cover: false,
    contents: true,
    annex: true,
  };
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      switch (path) {
        case "/api/auth/get-session":
          return Response.json({
            session: {
              userId: user.id,
              activeOrganizationId: user.activeOrganizationId,
            },
            user,
          });
        case "/v1/organization-settings/letterhead":
          return Response.json({ configured: false, revision: "initial" });
        case "/v1/style-sets":
          return Response.json({ items: [] });
        case "/v1/organization-settings/document-designs":
          if (request.method === "POST") {
            saved.push(await request.json());
            return Response.json({ id });
          }
          return Response.json({
            configured: false,
            letterheads: [],
            designs:
              saved.length === 0
                ? []
                : [{ id, name, options, isDefault: true }],
          });
        case "/v1/style-sets/preview-design":
          previews.push(await request.json());
          return Response.json({ message: "Unavailable" }, { status: 503 });
        default:
          throw new TypeError("Unexpected design request");
      }
    },
    { preconnect: originalFetch.preconnect },
  );
  const first = mount("owner");
  first.picker(true);
  const example = await screen.findByRole("checkbox", {
    name: compose.example,
  });
  await waitFor(() => expect(previews.length).toBeGreaterThan(0));
  expect(previews.at(-1)).not.toHaveProperty("starter");
  fireEvent.click(example);
  await waitFor(() =>
    expect(previews.at(-1)).toMatchObject({
      starter: { body: { paragraph: messages.styleSets.editor.previewBody } },
    }),
  );
  fireEvent.click(fileButton(messages.styleSets.create));
  await waitFor(() =>
    expect(first.creations).toEqual([{ stationery: { type: "none" } }]),
  );
  first.picker(false);
  first.picker(true);
  await customize();
  const annex = await screen.findByRole("checkbox", { name: compose.annex });
  fireEvent.click(annex);
  fireEvent.click(screen.getByRole("checkbox", { name: compose.contents }));
  await waitFor(() =>
    expect(previews.at(-1)).toMatchObject({
      starter: {
        annex: { label: compose.annex },
        contents: { heading: compose.contents },
      },
    }),
  );
  fireEvent.click(fileButton(compose.saveDesign));
  fireEvent.change(
    await screen.findByRole("textbox", { name: compose.designName }),
    {
      target: { value: name },
    },
  );
  fireEvent.click(
    screen.getByRole("checkbox", { name: compose.organizationDefault }),
  );
  fireEvent.click(fileButton(messages.common.save));
  await waitFor(() =>
    expect(saved).toEqual([{ name, options, isDefault: true }]),
  );
  await screen.findByRole("button", { name: messages.common.customize });
  cleanup();
  first.client.clear();

  const second = mount("member");
  second.picker(true);
  await screen.findByRole("button", { name: messages.common.customize });
  expect(screen.queryByRole("checkbox", { name: compose.annex })).toBeNull();
  expect(
    screen.getByRole("combobox", { name: compose.combination }).textContent,
  ).toContain(name);
  expect(screen.queryByRole("button", { name: compose.saveDesign })).toBeNull();
  fireEvent.click(fileButton(messages.styleSets.create));
  await waitFor(() => expect(second.creations).toHaveLength(1));
  expect(second.creations[0]).toMatchObject({
    stationery: options.stationery,
    starter: {
      annex: { label: compose.annex },
      contents: { heading: compose.contents },
    },
  });
  expect(second.creations[0]?.starter?.body).toBeUndefined();
  cleanup();
  second.client.clear();
});

test("a removal another administrator beat closes, and the next one asks about the stored letterhead", async () => {
  let revision = "shown";
  const removed: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === "/api/auth/get-session") {
        return Response.json({
          session: {
            userId: user.id,
            activeOrganizationId: user.activeOrganizationId,
          },
          user,
        });
      }
      if (path !== "/v1/organization-settings/letterhead") {
        return Response.json({ message: "Unavailable" }, { status: 503 });
      }
      if (request.method === "GET") {
        return Response.json({
          configured: revision !== "removed",
          revision,
        });
      }
      const body: unknown = await request.json();
      removed.push(body);
      if (!Bun.deepEquals(body, { revision })) {
        return Response.json(
          { code: "version_conflict", message: "Setting changed" },
          { status: 409 },
        );
      }
      revision = "removed";
      return Response.json({ configured: false });
    },
    { preconnect: originalFetch.preconnect },
  );
  const { client } = mount("owner");
  await act(async () => await client.query(sessionOptions));
  const { letterhead, remove } = messages.common;
  const confirmRemoval = async () => {
    await selectAction(remove);
    const dialog = within(await screen.findByRole("alertdialog"));
    fireEvent.change(dialog.getByRole("textbox"), {
      target: { value: letterhead.title },
    });
    fireEvent.click(dialog.getByRole("button", { name: remove }));
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog") === null).toBe(true),
    );
  };
  await screen.findByRole("button", { name: messages.common.actions });
  revision = "other-admin";
  await confirmRemoval();
  await confirmRemoval();
  expect(removed).toEqual([{ revision: "shown" }, { revision: "other-admin" }]);
  await screen.findByRole("button", { name: messages.common.chooseFile });
  cleanup();
  client.clear();
});
