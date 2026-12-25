import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { ImportSkillDialog } = await import("./import-skill-dialog");

const tSkills = messages.knowledge.agentSkills;
const SOURCE_URL = "https://skills.example/notice-review/SKILL.md";
const INTEGRITY = { type: "sha256", value: "a".repeat(64) };

const clients: InstanceType<typeof QueryClient>[] = [];
const spies: { mockRestore: () => void }[] = [];

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) {
    client.clear();
  }
  for (const spy of spies.splice(0)) {
    spy.mockRestore();
  }
});
afterAll(async () => await unregisterDomEnvironment());

/** The API as the dialog meets it: only the upload takes a key. */
const mount = ({ failures = 1 } = {}) => {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  clients.push(client);
  const sent: { path: string; key: string | null }[] = [];
  let uploads = 0;
  spies.push(
    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          const path = new URL(request.url).pathname;
          const key = request.headers.get("Idempotency-Key");
          sent.push({ path, key });
          switch (path) {
            case "/v1/skills/discover-url":
              return Response.json({
                commitSha: null,
                invalidSkillCount: 0,
                repositoryUrl: null,
                skills: [
                  {
                    compatibility: null,
                    description: "Check a notice.",
                    integrity: INTEGRITY,
                    license: null,
                    name: "Notice review",
                    path: null,
                    sourceUrl: SOURCE_URL,
                    version: null,
                  },
                ],
              });
            case "/v1/skills/import-urls":
              return key === null
                ? Response.json({
                    failed: [],
                    installed: [
                      {
                        id: "019a0000-0000-7000-8000-000000000101",
                        skippedFiles: [],
                        sourceUrl: SOURCE_URL,
                      },
                    ],
                  })
                : Response.json(
                    { message: "This route takes no key." },
                    { status: 400 },
                  );
            case "/v1/skills/upload":
              uploads += 1;
              return uploads <= failures
                ? Response.json({ message: "Try again." }, { status: 503 })
                : Response.json({
                    id: "019a0000-0000-7000-8000-000000000102",
                    name: "Notice review",
                    skippedFiles: [],
                  });
            default:
              return Response.json(null);
          }
        },
        { preconnect: () => undefined },
      ),
    ),
  );
  const imported: true[] = [];
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <QueryClientProvider client={client}>
          <ImportSkillDialog
            canManageTeam={false}
            onImported={() => {
              imported.push(true);
            }}
            onOpenChange={() => undefined}
            open
          />
        </QueryClientProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
  return { imported, sent };
};

test("skills found at an address are imported without a key", async () => {
  const { imported, sent } = mount();
  fireEvent.change(screen.getByRole("textbox", { name: tSkills.importSkill }), {
    target: { value: SOURCE_URL },
  });
  fireEvent.click(screen.getByRole("button", { name: tSkills.discoverSkills }));
  fireEvent.click(
    await screen.findByRole("button", {
      name: tSkills.importSelected.replace("{count}", "1"),
    }),
  );
  await waitFor(() => expect(imported).toHaveLength(1));
  expect(sent.filter(({ path }) => path.endsWith("/import-urls"))).toEqual([
    { path: "/v1/skills/import-urls", key: null },
  ]);
});

const uploadsOf = (sent: ReturnType<typeof mount>["sent"]) =>
  sent.filter(({ path }) => path.endsWith("/upload"));

const PACK_NAME = "notice-review.zip";

const openPicker = () => {
  fireEvent.click(screen.getByRole("button", { name: tSkills.uploadPack }));
  const input = [...document.querySelectorAll('input[type="file"]')].at(-1);
  return input instanceof HTMLInputElement
    ? input
    : expect.unreachable("The file picker did not open");
};

/** Every pick is a new File, as in a browser. */
const pickPack = (
  input: HTMLInputElement,
  { content, name = PACK_NAME }: { content: string; name?: string },
) => {
  Object.defineProperty(input, "files", {
    value: [new File([content], name, { type: "application/zip" })],
  });
  fireEvent.change(input);
};

const choosePack = (content: string) => pickPack(openPicker(), { content });

const retryButton = async (name = PACK_NAME) =>
  await screen.findByRole("button", {
    name: `${messages.common.retry}: ${name}`,
  });

test.each([
  {
    again: "sent with the offered button",
    resend: async () => fireEvent.click(await retryButton()),
  },
  { again: "picked once more", resend: () => choosePack("pack") },
])("a pack $again after a failure keeps its key", async ({ resend }) => {
  const { imported, sent } = mount();
  choosePack("pack");
  await retryButton();
  await resend();
  await waitFor(() => expect(imported).toHaveLength(1));
  const keys = uploadsOf(sent).map(({ key }) => key);
  expect(keys).toHaveLength(2);
  expect(keys.at(0)).toBeString();
  expect(keys.at(1)).toBe(keys.at(0) ?? "");
});

test("another pack of the same name and size gets a key of its own", async () => {
  const { imported, sent } = mount();
  choosePack("pack");
  await retryButton();
  choosePack("kcap");
  await waitFor(() => expect(imported).toHaveLength(1));
  const keys = uploadsOf(sent).map(({ key }) => key);
  expect(keys).toHaveLength(2);
  expect(new Set(keys).size).toBe(2);
});

test("two packs that fail at once are both offered again with their keys", async () => {
  const { imported, sent } = mount({ failures: 2 });
  const first = openPicker();
  const second = openPicker();
  expect(second).not.toBe(first);
  act(() => {
    pickPack(first, { content: "one", name: "first.zip" });
    pickPack(second, { content: "two", name: "second.zip" });
  });
  await waitFor(() => expect(uploadsOf(sent)).toHaveLength(2));

  fireEvent.click(await retryButton("second.zip"));
  await waitFor(() => expect(imported).toHaveLength(1));
  fireEvent.click(await retryButton("first.zip"));
  await waitFor(() => expect(imported).toHaveLength(2));

  const keys = uploadsOf(sent).map(({ key }) => key);
  expect(keys).toHaveLength(4);
  // The second pack is offered first, so its key is the first to repeat.
  expect(keys.slice(2)).toEqual(keys.slice(0, 2).toReversed());
  expect(keys[1]).not.toBe(keys[0]);
});
