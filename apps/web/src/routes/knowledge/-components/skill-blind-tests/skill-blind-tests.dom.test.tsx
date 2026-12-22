import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { CHAT_CLOUD_RUN_TARGET } from "@stll/api-contract/chat-run-target";
import type { ChatRunTarget } from "@stll/api-contract/chat-run-target";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import type { OrganizationAIAvailability } from "@stll/api-contract/organization-ai-availability";
import { SKILL_BLIND_TEST_LIMITS } from "@stll/api-contract/skill-blind-test";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import {
  aiAvailableResponse,
  aiUnavailableResponse,
} from "@/__fixtures__/ai-availability";
import englishMessages from "@/i18n/langs/en.json";
import type { SkillBlindTestSummary } from "@/lib/knowledge/skill-blind-test-queries";

import { documentsBesideOutcome } from "./skill-blind-tests.logic";
import type { BlindTestActions } from "./use-blind-test-actions";

GlobalRegistrator.register({ url: "http://localhost:3000/knowledge" });
const { cleanup, fireEvent, render, screen, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { QueryClient, QueryClientProvider, useMutation } =
  await import("@tanstack/react-query");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { MatterDocumentPicker } =
  await import("@/components/workspaces/matter-document-picker");
const { workspaceFilesOptions } =
  await import("@/lib/workspaces/queries/entities");
const { toSafeId } = await import("@/lib/safe-id");
const { aiAvailabilityOptions } =
  await import("@/lib/organization/ai-config-queries");
const { rememberRunTarget } =
  await import("@/features/chat/run-on-preference-store");
const { BlindTestResults } = await import("./blind-test-results");
const { skillBlindTestsOptions } =
  await import("@/lib/knowledge/skill-blind-test-queries");
const { SkillBlindTests, TestRow } = await import("./skill-blind-tests");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

const TEXTS = englishMessages.knowledge.agentSkills.blindTests;
type Decide = BlindTestActions["decide"];

const MATTER_ID = "matter";

const file = (name: string, uploadedAt: string) => ({
  entityId: toSafeId<"entity">(name),
  fieldId: toSafeId<"field">(`${name}-field`),
  fileName: `${name}.pdf`,
  mimeType: PDF_MIME_TYPE,
  name,
  parentId: null,
  sizeBytes: 1,
  uploadedAt,
});
const FILES = [
  file("Contract", "2026-01-10T09:00:00.000Z"),
  file("Judgment", "2026-03-10T09:00:00.000Z"),
  file("Client letter", "2026-03-12T09:00:00.000Z"),
];

const LIST_KEY = skillBlindTestsOptions("org", "user", "skill").queryKey;

const NO_TESTS: { tests: SkillBlindTestSummary[]; truncated: boolean } = {
  tests: [],
  truncated: false,
};

type Seeded = {
  availability?: OrganizationAIAvailability;
  listed?: typeof NO_TESTS;
};

const renderWithFiles = (
  children: React.ReactNode,
  { availability = aiAvailableResponse(), listed = NO_TESTS }: Seeded = {},
) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } },
  });
  queryClient.setQueryData(workspaceFilesOptions(MATTER_ID).queryKey, FILES);
  queryClient.setQueryData(LIST_KEY, listed);
  queryClient.setQueryData(
    aiAvailabilityOptions({ organizationId: "org" }).queryKey,
    availability,
  );
  return render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          {children}
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
};

describe("the documents the skill gets", () => {
  test("what came after the outcome stands apart, unticked, and can be ticked", () => {
    const onChange = mock((_ids: string[]) => undefined);
    renderWithFiles(
      <MatterDocumentPicker
        excludedEntityId="Judgment"
        later={{ thanEntityId: "Judgment", note: TEXTS.laterDocuments }}
        onChange={onChange}
        pickedEntityIds={documentsBesideOutcome({
          documentIds: ["Contract", "Judgment", "Client letter"],
          files: FILES,
          outcomeId: "Judgment",
        })}
        workspaceId={MATTER_ID}
      />,
    );
    const later = screen.getByRole("group", { name: TEXTS.laterDocuments });
    const letter = within(later).getByRole("checkbox", {
      name: "Client letter",
    });
    expect(letter.getAttribute("aria-checked")).toBe("false");
    expect(within(later).queryAllByRole("checkbox")).toHaveLength(1);
    expect(
      screen
        .getByRole("checkbox", { name: "Contract" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    fireEvent.click(letter);
    expect(onChange).toHaveBeenCalledWith(["Contract", "Client letter"]);
  });

  test("the hint does not promise that the result is unknown to the skill", () => {
    expect(TEXTS.outcomeHint).toContain("not given to the skill");
    expect(TEXTS.outcomeHint).toContain("may still mention the result");
  });
});

const ResultsWithPassage = () => {
  const decide = useMutation({
    mutationFn: async (_decision: Parameters<Decide["mutate"]>[0]) =>
      await Promise.resolve({ decisions: {} }),
  });
  return (
    <BlindTestResults
      contaminations={["skill_shares_passage"]}
      decide={decide}
      decisions={{}}
      results={{
        extras: [],
        plainAnswer: null,
        results: [],
        skillAnswer: { filesOpened: [], text: "The claim is dismissed." },
      }}
    />
  );
};

const LISTED_TEST = {
  contaminations: ["skill_shares_passage"],
  createdAt: "2026-03-14T09:00:00.000Z",
  documentCount: 2,
  errorCode: null,
  expiresAt: "2026-04-14T09:00:00.000Z",
  finishedAt: "2026-03-14T09:10:00.000Z",
  id: toSafeId<"skillBlindTest">("test"),
  score: { total: 4, withSkill: 3, withoutSkill: 2 },
  skillContentHash: "0".repeat(64),
  skillId: toSafeId<"agentSkill">("skill"),
  status: "completed",
  workspaceId: toSafeId<"workspace">(MATTER_ID),
  workspaceName: "Matter",
} satisfies SkillBlindTestSummary;

describe("a result that may not be blind", () => {
  test("says so beside its score", () => {
    renderWithFiles(<ResultsWithPassage />);
    expect(screen.getByText(TEXTS.skillSharesPassage)).toBeTruthy();
  });

  test("says so in the list", () => {
    renderWithFiles(<TestRow onOpen={() => undefined} test={LISTED_TEST} />);
    expect(screen.getByText(TEXTS.skillSharesPassage)).toBeTruthy();
  });
});

describe("the list of tests", () => {
  const NOTE = TEXTS.onlyNewest.replace("{count, number}", () =>
    String(SKILL_BLIND_TEST_LIMITS.listed),
  );

  test.each([true, false])("older tests left out: %p", (truncated) => {
    renderWithFiles(
      <SkillBlindTests organizationId="org" skillId="skill" userId="user" />,
      { listed: { tests: [LISTED_TEST], truncated } },
    );
    expect(screen.queryAllByText(NOTE)).toHaveLength(truncated ? 1 : 0);
  });
});

describe("where a test runs", () => {
  const COMPUTER: ChatRunTarget = {
    kind: "local",
    harness: "codex",
    model: "gpt-5-codex",
    approvals: "ask",
    reasoningEffort: null,
  };
  // The matter picker of the form keeps loading.
  const previousFetch = globalThis.fetch;
  beforeEach(() => {
    globalThis.fetch = Object.assign(
      async () => await Promise.withResolvers<Response>().promise,
      { preconnect: () => undefined },
    );
  });
  afterEach(() => {
    globalThis.fetch = previousFetch;
  });

  const openStartForm = (availability: OrganizationAIAvailability) => {
    renderWithFiles(
      <SkillBlindTests organizationId="org" skillId="skill" userId="user" />,
      { availability },
    );
    fireEvent.click(screen.getByRole("button", { name: TEXTS.newTest }));
  };

  test.each([
    {
      availability: { ...aiAvailableResponse(), orgConfigured: true },
      says: "your organization's key",
    },
    { availability: aiAvailableResponse(), says: "provided by stella" },
    { availability: aiUnavailableResponse(), says: "in the cloud" },
  ])(
    "a member on their own computer reads: $says",
    ({ availability, says }) => {
      rememberRunTarget("org", COMPUTER);
      openStartForm(availability);
      const note = screen.getByText(/does not run on your computer/u);
      expect(note.textContent).toContain(says);
    },
  );

  test("a member who chose the cloud reads nothing about it", () => {
    rememberRunTarget("org", CHAT_CLOUD_RUN_TARGET);
    openStartForm(aiAvailableResponse());
    expect(screen.queryByText(/your computer/u)).toBeNull();
  });
});
