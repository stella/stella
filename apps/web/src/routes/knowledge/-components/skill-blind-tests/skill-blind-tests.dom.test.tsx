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
import type { WorkspaceNavigationItem } from "@/lib/memory-api";

import { documentsBesideOutcome } from "./skill-blind-tests.logic";
import type { BlindTestActions } from "./use-blind-test-actions";

GlobalRegistrator.register({ url: "http://localhost:3000/knowledge" });
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { QueryClient, QueryClientProvider, useMutation } =
  await import("@tanstack/react-query");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { MatterDocumentPicker } =
  await import("@/components/workspaces/matter-document-picker");
const { workspaceFilesOptions } =
  await import("@/lib/workspaces/queries/entities");
const { workspacesWithArchivedOptions } =
  await import("@/lib/workspaces/queries");
const { toSafeId } = await import("@/lib/safe-id");
const { aiAvailabilityOptions } =
  await import("@/lib/organization/ai-config-queries");
const { BlindTestResults } = await import("./blind-test-results");
const { skillBlindTestsOptions } =
  await import("@/lib/knowledge/skill-blind-test-queries");
const { SkillBlindTests, TestRow } = await import("./skill-blind-tests");

// What a test does not seed keeps loading.
const previousFetch = globalThis.fetch;
const answerEveryRequest = (answer: () => Promise<Response>) => {
  globalThis.fetch = Object.assign(answer, { preconnect: () => undefined });
};
beforeEach(() => {
  answerEveryRequest(
    async () => await Promise.withResolvers<Response>().promise,
  );
});
afterEach(() => {
  cleanup();
  globalThis.fetch = previousFetch;
});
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

const MATTERS_KEY = workspacesWithArchivedOptions({
  organizationId: "org",
  userId: "user",
}).queryKey;
const MATTER = {
  client: null,
  clientId: null,
  color: null,
  defaultViewId: null,
  id: toSafeId<"workspace">(MATTER_ID),
  lastActivityAt: new Date("2026-03-14T09:00:00.000Z"),
  name: "Machine delivery",
  reference: "M-1",
  status: "active",
} satisfies WorkspaceNavigationItem;

const NO_TESTS: { tests: SkillBlindTestSummary[]; truncated: boolean } = {
  tests: [],
  truncated: false,
};

type Seeded = {
  /** Null while it is still being read. */
  availability?: OrganizationAIAvailability | null;
  /** Null while it is still being read. */
  listed?: typeof NO_TESTS | null;
};

const renderWithFiles = (
  children: React.ReactNode,
  { availability = aiAvailableResponse(), listed = NO_TESTS }: Seeded = {},
) => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  queryClient.setQueryData(workspaceFilesOptions(MATTER_ID).queryKey, FILES);
  queryClient.setQueryData(MATTERS_KEY, {
    workspaces: [MATTER],
  });
  if (listed !== null) {
    queryClient.setQueryData(LIST_KEY, listed);
  }
  if (availability !== null) {
    queryClient.setQueryData(
      aiAvailabilityOptions({ organizationId: "org", userId: "user" }).queryKey,
      availability,
    );
  }
  render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          {children}
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return queryClient;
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

type DecisionChange = Parameters<Decide["mutate"]>[0];

type ResultsWithPlainAnswerProps = Pick<
  React.ComponentProps<typeof BlindTestResults>,
  "decisions"
> & { onDecide?: (change: DecisionChange) => void };

const ResultsWithPlainAnswer = ({
  decisions,
  onDecide,
}: ResultsWithPlainAnswerProps) => {
  const decide = useMutation({
    mutationFn: async (change: DecisionChange) => {
      onDecide?.(change);
      return await Promise.resolve({ decisions: {} });
    },
  });
  return (
    <BlindTestResults
      contaminations={[]}
      decide={decide}
      decisions={decisions}
      results={{
        extras: [],
        plainAnswer: { filesOpened: [], text: "The claim succeeds." },
        results: ["The claim is dismissed.", "The appeal is late."].map(
          (text, index) => ({
            cause: null,
            point: {
              id: `p${String(index + 1)}`,
              kind: "conclusion",
              quote: null,
              text,
            },
            withSkill: { quote: null, verdict: "found" },
            withoutSkill: { quote: "The claim succeeds.", verdict: "found" },
          }),
        ),
        skillAnswer: { filesOpened: [], text: "The claim is dismissed." },
      }}
    />
  );
};

describe("a view on the answer without the skill", () => {
  const plainScore = (found: number) =>
    TEXTS.scoreWithoutSkill
      .replace("{found}", () => String(found))
      .replace("{total}", () => "2");

  const openWords = () => {
    for (const trigger of screen.getAllByRole("button", {
      name: TEXTS.compareWords,
    })) {
      fireEvent.click(trigger);
    }
  };

  test("has a name that says which answer and which point it is about", () => {
    renderWithFiles(<ResultsWithPlainAnswer decisions={{}} />);
    openWords();
    for (const name of [
      `${TEXTS.disagree} The claim is dismissed.`,
      `${TEXTS.disagree} ${TEXTS.withoutSkill} The claim is dismissed.`,
      `${TEXTS.disagree} The appeal is late.`,
      `${TEXTS.disagree} ${TEXTS.withoutSkill} The appeal is late.`,
    ]) {
      // One control only answers to each full name.
      expect(screen.getAllByRole("button", { name })).toHaveLength(1);
    }
  });

  test("is taken in its own words and says which answer it is about", async () => {
    const decided = mock((_change: DecisionChange) => undefined);
    renderWithFiles(
      <ResultsWithPlainAnswer decisions={{}} onDecide={decided} />,
    );
    expect(screen.getByText(plainScore(2))).toBeTruthy();
    openWords();
    fireEvent.click(
      screen.getByRole("button", {
        name: `${TEXTS.disagree} ${TEXTS.withoutSkill} The claim is dismissed.`,
      }),
    );
    const items = await screen.findAllByRole("menuitem");
    expect(items.map(({ textContent }) => textContent)).toEqual([
      TEXTS.decisionMissed,
    ]);
    fireEvent.click(screen.getByRole("menuitem"));
    await waitFor(() => {
      expect(decided).toHaveBeenCalledWith({
        answer: "withoutSkill",
        pointId: "p1",
        decision: "missed",
      });
    });
  });

  test("changes the line of that answer only", () => {
    renderWithFiles(
      <ResultsWithPlainAnswer decisions={{ "p1:withoutSkill": "missed" }} />,
    );
    expect(screen.getByText(plainScore(1))).toBeTruthy();
    expect(
      screen.getByText(
        TEXTS.scoreWithSkill
          .replace("{found}", () => "2")
          .replace("{total}", () => "2"),
      ),
    ).toBeTruthy();
  });
});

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
      {
        listed: { tests: [LISTED_TEST], truncated },
      },
    );
    expect(screen.queryAllByText(NOTE)).toHaveLength(truncated ? 1 : 0);
  });
});

describe("a skill without a test", () => {
  const view = (
    <SkillBlindTests organizationId="org" skillId="skill" userId="user" />
  );
  const button = (name: string) => screen.queryAllByRole("button", { name });
  const startButtons = () => button(TEXTS.start);
  const isWaiting = (label: string) =>
    screen.getByLabelText(label).getAttribute("aria-disabled") === "true";

  test("opens on the form, with nothing to go back to", () => {
    renderWithFiles(view);
    expect(startButtons()).toHaveLength(1);
    expect(screen.queryAllByText(TEXTS.intro)).toHaveLength(1);
    expect(button(TEXTS.newTest)).toHaveLength(0);
    expect(button(englishMessages.common.cancel)).toHaveLength(0);
  });

  test("shows every step before a matter is chosen, and why it cannot start", () => {
    renderWithFiles(view);
    expect(isWaiting(englishMessages.common.matter)).toBe(false);
    expect(isWaiting(TEXTS.outcome)).toBe(true);
    expect(isWaiting(TEXTS.documents)).toBe(true);
    expect(screen.queryAllByRole("listitem")).toHaveLength(3);
    const start = screen.getByRole("button", {
      description: TEXTS.startNeeds,
      name: TEXTS.start,
    });
    expect(start.getAttribute("aria-disabled")).toBe("true");
  });

  test.each([
    { hint: TEXTS.outcomeHint, label: TEXTS.outcome },
    {
      hint: TEXTS.documentsHint.replace("{count, number}", () =>
        String(SKILL_BLIND_TEST_LIMITS.documents),
      ),
      label: TEXTS.documents,
    },
  ])("the waiting step $label can be reached and says why", (step) => {
    renderWithFiles(view);
    const field = screen.getByRole("textbox", {
      description: `${englishMessages.common.selectAMatter} ${step.hint}`,
      name: step.label,
    });
    act(() => {
      field.focus();
    });
    expect(document.activeElement === field).toBe(true);
    expect(field.hasAttribute("readonly")).toBe(true);
  });

  test("while the list is read there is no form yet", () => {
    renderWithFiles(view, { listed: null });
    expect(screen.queryAllByRole("status")).toHaveLength(1);
    expect(startButtons()).toHaveLength(0);
    expect(button(TEXTS.newTest)).toHaveLength(0);
  });

  test("a failed read says so and shows no form", async () => {
    answerEveryRequest(
      async () => await Promise.resolve(new Response("", { status: 500 })),
    );
    renderWithFiles(view, { listed: null });
    await waitFor(() => {
      expect(screen.queryAllByRole("alert").length).toBe(1);
    });
    expect(startButtons()).toHaveLength(0);
    expect(button(TEXTS.newTest)).toHaveLength(0);
  });

  test("a form begun stays when the list turns out to hold a test", async () => {
    const queryClient = renderWithFiles(view);
    const matterField = screen.getByLabelText(englishMessages.common.matter);
    act(() => {
      matterField.focus();
      fireEvent.keyDown(matterField, { key: "ArrowDown" });
    });
    fireEvent.click(
      await screen.findByRole("option", { name: /Machine delivery/u }),
    );
    act(() => {
      queryClient.setQueryData(LIST_KEY, {
        tests: [LISTED_TEST],
        truncated: false,
      });
    });
    await waitFor(() => {
      expect(button(englishMessages.common.cancel).length).toBe(1);
    });
    expect(startButtons()).toHaveLength(1);
    expect(isWaiting(TEXTS.outcome)).toBe(false);
  });

  test("with a test the list stands under its heading, beside New test", () => {
    renderWithFiles(view, {
      listed: { tests: [LISTED_TEST], truncated: false },
    });
    const heading = screen.getByRole("heading", { name: TEXTS.title });
    expect(heading.parentElement?.textContent).toBe(
      `${TEXTS.title}${TEXTS.newTest}`,
    );
    expect(startButtons()).toHaveLength(0);
  });
});

describe("where a test runs", () => {
  const openStartForm = (availability: OrganizationAIAvailability | null) => {
    renderWithFiles(
      <SkillBlindTests organizationId="org" skillId="skill" userId="user" />,
      {
        availability,
      },
    );
  };

  test.each([
    {
      availability: { ...aiAvailableResponse(), orgConfigured: true },
      says: "your organization's key",
    },
    { availability: aiAvailableResponse(), says: "provided by stella" },
  ])("every author reads before the start: $says", ({ availability, says }) => {
    openStartForm(availability);
    const note = screen.getByText(/The test runs in the cloud/u);
    expect(note.textContent).toContain(says);
    expect(note.closest("[aria-hidden]")).toBeNull();
  });

  test("without a model nothing is said; the start refuses", () => {
    openStartForm(aiUnavailableResponse());
    expect(screen.queryByText(/The test runs in the cloud/u)).toBeNull();
  });

  test("while it is read its place is held, and nothing is claimed", () => {
    openStartForm(null);
    const held = screen.getByText(/The test runs in the cloud/u);
    expect(held.closest("[aria-hidden]")?.className).toBe("invisible");
  });
});
