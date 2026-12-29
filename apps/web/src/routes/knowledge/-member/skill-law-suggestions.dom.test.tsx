import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { SkillEditAccess } from "@stll/api-contract";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { pressWhenEnabled } from "@/__fixtures__/disabled-control";
import {
  lawSuggestionsApi,
  MEMBER,
} from "@/features/law-suggestions/law-suggestions-api.test-fixtures";
import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/knowledge/tools/skills/skill",
});
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const originalFetch = globalThis.fetch;
const idleFetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});
// Auth initializes during imports; each test owns the network after that.
globalThis.fetch = idleFetch;

const { cleanup, render, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { SKILL_TITLE_SLOT, SkillFileCardHeader } =
  await import("@/routes/knowledge/-components/skill-page-shape");
const { SkillLawSuggestions } = await import("./skill-law-suggestions");

const SKILL = "00000000-0000-4000-8000-000000000204";
const FILE_TITLE = "SKILL.md";
const SKILL_TITLE = "Reviews a commercial lease";
const { title } = messages.lawSuggestionsOnComputer;

afterEach(() => {
  cleanup();
  globalThis.fetch = idleFetch;
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

type ServedSkill = {
  editAccess?: SkillEditAccess;
  /** Undefined as from an API that does not say it yet. */
  citesLaw?: boolean | undefined;
  lawSuggestionWaitsUntil?: string | null | undefined;
};

type ServeOptions = Omit<
  NonNullable<Parameters<typeof lawSuggestionsApi>[0]>,
  "other"
> & { skill?: ServedSkill };

const serve = ({ skill, ...options }: ServeOptions = {}) => {
  let skillReads = 0;
  const api = lawSuggestionsApi({
    ...options,
    other: (pathname) => {
      if (!pathname.endsWith(`/skills/${SKILL}`)) {
        return undefined;
      }
      skillReads += 1;
      return Response.json({
        id: SKILL,
        editAccess: "content",
        citesLaw: true,
        lawSuggestionWaitsUntil: null,
        ...skill,
      });
    },
  });
  globalThis.fetch = api.fetch;
  return { server: api.server, skillReads: () => skillReads };
};

/** One tab: its own query cache over the same server. */
const openTab = (page: "file" | "overview" = "overview") => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const container = document.createElement("div");
  document.body.append(container);
  const ui = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider user={MEMBER}>
            <SkillLawSuggestions
              organizationId={MEMBER.activeOrganizationId}
              skillId={SKILL}
            />
            {page === "overview" ? (
              <h1 data-slot={SKILL_TITLE_SLOT} tabIndex={-1}>
                {SKILL_TITLE}
              </h1>
            ) : (
              <SkillFileCardHeader action={null}>
                {FILE_TITLE}
              </SkillFileCardHeader>
            )}
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
    { container },
  );
  const settled = async () =>
    await waitFor(() => {
      expect(client.isFetching()).toBe(0);
      expect(client.getQueryCache().getAll().length).toBeGreaterThan(0);
    });
  return { ...within(container), settled, unmount: ui.unmount };
};

test.each([
  { answer: "agreed", button: messages.common.turnOn },
  { answer: "declined", button: messages.common.notNow },
] as const)(
  "a member asked once stays $answer after a reload and in a second tab",
  async ({ answer, button }) => {
    const { server } = serve();
    const tab = openTab();
    await tab.findByText(title);

    await pressWhenEnabled(() => tab.getByRole("button", { name: button }));
    await waitFor(() => expect(tab.queryByText(title) === null).toBe(true));
    expect(server.state.answer).toBe(answer);

    tab.unmount();
    for (const next of [openTab(), openTab()]) {
      await next.settled();
      expect(next.queryByText(title)).toBeNull();
    }
    expect(server.writes).toHaveLength(1);
  },
);

test("a tab that still asks shows the answer given in another", async () => {
  const { server } = serve();
  const first = openTab();
  const second = openTab();
  await first.findByText(title);
  await second.findByText(title);

  await pressWhenEnabled(() =>
    first.getByRole("button", { name: messages.common.notNow }),
  );
  await waitFor(() => expect(first.queryByText(title) === null).toBe(true));
  await pressWhenEnabled(() =>
    second.getByRole("button", { name: messages.common.turnOn }),
  );
  await waitFor(() => expect(second.queryByText(title) === null).toBe(true));
  expect(server.state.answer).toBe("declined");
});

test.each<{ name: string; options: ServeOptions }>([
  {
    name: "a member who may not edit the skill",
    options: { skill: { editAccess: "none" } },
  },
  {
    name: "a member who may only turn the skill on",
    options: { skill: { editAccess: "enablement" } },
  },
  {
    name: "a skill without a law",
    options: { skill: { citesLaw: false } },
  },
  {
    name: "an organization that turned suggestions off",
    options: { state: { organization: "off" } },
  },
  {
    name: "an organization that keeps AI off members' computers",
    options: { state: { agentsOnComputer: "organization_off" } },
  },
  {
    name: "a member without agents on their computer",
    options: { state: { agentsOnComputer: "off" } },
  },
  { name: "a failed read", options: { reads: "broken" } },
  { name: "an API without the routes", options: { reads: "missing" } },
  {
    name: "an API that does not say whether the skill cites a law",
    options: {
      skill: { citesLaw: undefined, lawSuggestionWaitsUntil: undefined },
    },
  },
])("nothing is asked for $name", async ({ options }) => {
  const { skillReads } = serve(options);
  const tab = openTab();
  await tab.settled();
  expect(skillReads()).toBe(1);
  expect(tab.queryByText(title)).toBeNull();
  expect(tab.queryByRole("alert")).toBeNull();
  expect(tab.queryByText(/is waiting for/u)).toBeNull();
});

test("the page says until when a suggestion waits for a computer", async () => {
  serve({
    skill: { lawSuggestionWaitsUntil: "2126-11-04T08:00:00.000Z" },
    state: { answer: "agreed", revision: "stored" },
  });
  const tab = openTab();
  await tab.findByText(
    /^The suggestion is waiting for a member's computer until Nov 4, 2126\D+8:00/u,
  );
  expect(tab.queryByText(title)).toBeNull();
});

test("a wait whose time has passed is not shown", async () => {
  serve({
    skill: { lawSuggestionWaitsUntil: "2026-11-04T08:00:00.000Z" },
    state: { answer: "agreed", revision: "stored" },
  });
  const tab = openTab();
  await tab.settled();
  await waitFor(() =>
    expect(tab.queryByText(/is waiting for/u) === null).toBe(true),
  );
});

test.each([
  { button: messages.common.turnOn, page: "overview", next: SKILL_TITLE },
  { button: messages.common.notNow, page: "overview", next: SKILL_TITLE },
  { button: messages.common.notNow, page: "file", next: FILE_TITLE },
] as const)(
  "after $button the keyboard is on the title of the $page",
  async ({ button, next, page }) => {
    serve();
    const tab = openTab(page);
    const findButton = () => tab.getByRole("button", { name: button });
    await tab.findByText(title);
    findButton().focus();

    await pressWhenEnabled(findButton);
    await waitFor(() =>
      expect(document.activeElement === tab.getByText(next)).toBe(true),
    );
  },
);
