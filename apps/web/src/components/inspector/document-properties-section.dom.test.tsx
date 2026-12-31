import { useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const { stellaToast } = await import("@stll/ui/toast");
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { documentPropertiesOptions } = await import("@/lib/files/queries");
const { toSafeId } = await import("@/lib/safe-id");
const { DocumentPropertiesSection } =
  await import("./document-properties-section");

const workspaceId = "019a0000-0000-7000-8000-000000000301";
const fieldId = "019a0000-0000-7000-8000-000000000302";
const clients: InstanceType<typeof QueryClient>[] = [];

const FoldedSection = (file: { fileFieldId: string; workspaceId: string }) => (
  <DocumentPropertiesSection
    {...file}
    openState={useState(false)}
    unusual={[]}
  />
);

const inputElement = (element: HTMLElement) =>
  element instanceof HTMLInputElement
    ? element
    : panic("The field is not an input");

const openSection = (view: ReturnType<typeof render>) =>
  fireEvent.click(
    view.getByRole("button", {
      name: new RegExp(
        messages.inspector.metadata.documentProperties.heading,
        "u",
      ),
    }),
  );

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) {
    client.clear();
  }
  mock.restore();
});
afterAll(unregisterDomEnvironment);

test("a refused save keeps the typed author, and leaving the field again saves it", async () => {
  const shown = spyOn(stellaToast, "add");
  const saves: unknown[] = [];
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: Parameters<typeof globalThis.fetch>[1],
      ) => {
        const request = new Request(input, init);
        if (request.method === "PATCH") {
          saves.push(await request.json());
          return saves.length === 1
            ? Response.json(
                { code: "edit_session_open", message: "Conflict" },
                { status: 409 },
              )
            : Response.json({});
        }
        return Response.json({
          status: "available",
          editable: true,
          properties: [
            {
              key: "author",
              value: {
                type: "text",
                value: saves.length > 1 ? "Rosa Villalba" : "Former author",
              },
            },
          ],
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <QueryClientProvider client={client}>
          <FoldedSection fileFieldId={fieldId} workspaceId={workspaceId} />
        </QueryClientProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
  openSection(view);
  const author = async () =>
    inputElement(await view.findByLabelText(messages.common.author));

  fireEvent.change(await author(), { target: { value: "Rosa Villalba" } });
  fireEvent.blur(await author());
  await waitFor(() =>
    expect(shown).toHaveBeenCalledWith(
      expect.objectContaining({ type: "error" }),
    ),
  );
  expect((await author()).value).toBe("Rosa Villalba");

  fireEvent.blur(await author());
  await waitFor(() => expect(saves).toHaveLength(2));
  expect(saves).toEqual([
    { author: "Rosa Villalba" },
    { author: "Rosa Villalba" },
  ]);
});

test("a draft kept for one file is neither shown nor saved in the next", async () => {
  const nextFieldId = "019a0000-0000-7000-8000-000000000303";
  const shown = spyOn(stellaToast, "add");
  const saves: string[] = [];
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: Parameters<typeof globalThis.fetch>[1],
      ) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        if (request.method === "PATCH") {
          saves.push(pathname);
          return Response.json({ message: "Conflict" }, { status: 409 });
        }
        return Response.json({
          status: "available",
          editable: true,
          properties: [
            {
              key: "author",
              value: {
                type: "text",
                value: pathname.includes(nextFieldId)
                  ? "Second author"
                  : "First author",
              },
            },
          ],
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  // Both files are cached, so the switch keeps the section on screen.
  await Promise.all(
    [fieldId, nextFieldId].map(
      async (id) =>
        await client.query(
          documentPropertiesOptions({
            fieldId: toSafeId<"field">(id),
            workspaceId: toSafeId<"workspace">(workspaceId),
          }),
        ),
    ),
  );
  const tree = (id: string) => (
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <QueryClientProvider client={client}>
          <FoldedSection fileFieldId={id} workspaceId={workspaceId} />
        </QueryClientProvider>
      </FormattingProvider>
    </IntlProvider>
  );
  const view = render(tree(fieldId));
  openSection(view);
  const author = () =>
    inputElement(view.getByLabelText(messages.common.author));

  fireEvent.change(author(), { target: { value: "Typed for the first" } });
  fireEvent.blur(author());
  await waitFor(() =>
    expect(shown).toHaveBeenCalledWith(
      expect.objectContaining({ type: "error" }),
    ),
  );
  expect(author().value).toBe("Typed for the first");

  view.rerender(tree(nextFieldId));
  expect(author().value).toBe("Second author");
  fireEvent.blur(author());
  expect(saves).toHaveLength(1);
  expect(saves.at(0)).toContain(fieldId);
});

const renderSection = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  return {
    client,
    view: render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <QueryClientProvider client={client}>
            <FoldedSection fileFieldId={fieldId} workspaceId={workspaceId} />
          </QueryClientProvider>
        </FormattingProvider>
      </IntlProvider>,
    ),
  };
};

const answerWith = (answer: () => Response) =>
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => await Promise.resolve(answer()), {
      preconnect: globalThis.fetch.preconnect,
    }),
  );

test("a file nobody could read says so while folded", async () => {
  answerWith(() => Response.json({ status: "password-protected" }));
  const { view } = renderSection();
  await view.findByText(messages.inspector.metadata.foldNotRead);
});

test("a failed read offers another try without opening anything", async () => {
  answerWith(() => Response.json({ message: "Down" }, { status: 500 }));
  const { view } = renderSection();
  await view.findByRole("button", { name: messages.common.retry });
});

test("an untouched field follows the file and saves nothing", async () => {
  let author = "Former author";
  const requests = answerWith(() =>
    Response.json({
      status: "available",
      editable: true,
      properties: [{ key: "author", value: { type: "text", value: author } }],
    }),
  );
  const { client, view } = renderSection();
  openSection(view);
  const field = async () =>
    inputElement(await view.findByLabelText(messages.common.author));
  expect((await field()).value).toBe("Former author");

  author = "Rosa Villalba";
  await client.invalidateQueries();
  await waitFor(async () =>
    expect((await field()).value).toBe("Rosa Villalba"),
  );
  const reads = requests.mock.calls.length;
  fireEvent.blur(await field());
  expect(requests.mock.calls).toHaveLength(reads);
});

test("a refused refresh keeps the rows and offers another try", async () => {
  let down = false;
  answerWith(() =>
    down
      ? Response.json({ message: "Down" }, { status: 500 })
      : Response.json({
          status: "available",
          editable: true,
          properties: [
            { key: "author", value: { type: "text", value: "Former author" } },
          ],
        }),
  );
  const { client, view } = renderSection();
  openSection(view);
  const author = async () =>
    inputElement(await view.findByLabelText(messages.common.author));
  fireEvent.change(await author(), { target: { value: "Rosa Villalba" } });

  down = true;
  await client.invalidateQueries();
  await view.findByRole("button", { name: messages.common.retry });
  expect((await author()).value).toBe("Rosa Villalba");
});

test("a value typed back leaves nothing to save over a newer one", async () => {
  let stored = "Former author";
  answerWith(() =>
    Response.json({
      status: "available",
      editable: true,
      properties: [{ key: "author", value: { type: "text", value: stored } }],
    }),
  );
  const { client, view } = renderSection();
  openSection(view);
  const author = async () =>
    inputElement(await view.findByLabelText(messages.common.author));
  fireEvent.change(await author(), { target: { value: "Former authorX" } });
  fireEvent.change(await author(), { target: { value: "Former author" } });

  stored = "New author";
  await client.invalidateQueries();
  await waitFor(async () => expect((await author()).value).toBe("New author"));
});
