import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

import type { SkillReview, SkillReviewChanges } from "./skill-review.logic";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { useMountEffect } = await import("@stll/ui/effects");
const { useState } = await import("react");
const { SkillDraftReview } = await import("./skill-draft-review");
const { toSafeId } = await import("@/lib/safe-id");
const { createRecordedState } = await import("@/testing/recorded-state");

const SKILL_ID = "019a0000-0000-7000-8000-000000000101";
const user = {
  activeOrganizationId: "organization",
  email: "member@example.test",
  id: "user",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const details = {
  command: null,
  compatibility: null,
  description: "Checks clauses.",
  invocation: "auto" as const,
  license: null,
  metadata: {},
  name: "Clause review",
  slug: "clause-review",
  version: null,
};
const changes = {
  billingFiles: [],
  conflict: false,
  details: { after: details, before: details, fields: [], version: "1" },
  editors: [],
  files: [],
  instructions: {
    after: "Read it twice.",
    before: "Read it.",
    changedLines: { additions: 1, deletions: 1 },
    version: "1",
  },
  scheduledChange: false,
} satisfies SkillReviewChanges;
const reviewOf = (copyVersion: string, shown: SkillReviewChanges) =>
  ({
    changes: shown,
    id: toSafeId<"agentSkill">(SKILL_ID),
    name: "Clause review",
    origin: "authored",
    publication: "published",
    scope: "private",
    copyVersion,
    updatedAt: "2026-01-01T00:00:00.000Z",
    editAccess: "content",
  }) satisfies SkillReview;
const { agentSkills } = messages.knowledge;

const cleanups: (() => void)[] = [];
afterEach(async () => {
  await act(async () => cleanup());
  for (const undo of cleanups.splice(0)) {
    undo();
  }
});
afterAll(async () => await unregisterDomEnvironment());

const mount = async (shown: SkillReviewChanges) => {
  const published: unknown[] = [];
  const fetched = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.url.endsWith("/publish")) {
          published.push(await request.json());
          return Response.json({ id: SKILL_ID, copyVersion: "copy-9" });
        }
        return Response.json(null);
      },
      { preconnect: () => undefined },
    ),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  cleanups.push(
    () => fetched.mockRestore(),
    () => client.clear(),
  );
  let onPublished = 0;
  const page =
    createRecordedState<(review: ReturnType<typeof reviewOf>) => void>(
      "The page",
    );
  const Page = () => {
    const [review, setReview] = useState(() => reviewOf("copy-1", shown));
    useMountEffect(() => {
      page.record(setReview);
    });
    return (
      <SkillDraftReview
        changes={review.changes}
        onPublished={async () => {
          onPublished += 1;
          await Promise.resolve();
        }}
        onPublishing={() => undefined}
        origin="skill"
        review={review}
      />
    );
  };
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/"] }),
    routeTree: createRootRoute({ component: Page }),
  });
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <AuthenticatedUserProvider user={user}>
          <QueryClientProvider client={client}>
            <RouterProvider router={router} />
          </QueryClientProvider>
        </AuthenticatedUserProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
  const setReview = await page.read((replace) => replace);
  return {
    publish: await screen.findByRole("button", {
      name: agentSkills.publishing.publish,
    }),
    published,
    replace: async (review: ReturnType<typeof reviewOf>) =>
      await act(async () => setReview(review)),
    timesPublished: () => onPublished,
  };
};

test("the summary distinguishes a deleted file from a move with the same name", async () => {
  const removed = toSafeId<"agentSkillResource">(
    "019a0000-0000-7000-8000-000000000102",
  );
  const moved = toSafeId<"agentSkillResource">(
    "019a0000-0000-7000-8000-000000000103",
  );
  const file = { changedLines: null, chars: 5, isText: true, version: "1" };
  const side = { mediaType: null, sizeBytes: 5 };
  await mount({
    ...changes,
    files: [
      {
        ...file,
        id: removed,
        change: "deleted",
        path: "references/terms.md",
        publishedPath: null,
        before: { ...side, resourceId: removed },
        after: null,
      },
      {
        ...file,
        id: moved,
        change: "renamed",
        path: "templates/terms.md",
        publishedPath: "templates/old.md",
        before: { ...side, resourceId: moved },
        after: { ...side, resourceId: moved },
      },
    ],
  });
  const deletion = screen.getByText("references/terms.md").closest("li");
  const rename = screen.getByText("templates/terms.md").closest("li");
  expect(deletion?.textContent).toContain(messages.folio.deleted);
  expect(rename?.textContent).toContain(agentSkills.publishing.fileRenamed);
  expect(rename?.textContent).toContain("templates/old.md");
});

test("a conflict is decided on the page, which also names whose changes go out", async () => {
  const { publish, published, timesPublished } = await mount({
    ...changes,
    conflict: true,
    editors: [
      { id: user.id, image: null, name: "Own Name" },
      { id: "colleague", image: null, name: "Jo Colleague" },
    ],
  });
  expect(screen.getByText(agentSkills.publishing.conflict)).toBeDefined();
  expect(
    screen.getByRole("button", { name: agentSkills.publishing.keepPublished }),
  ).toBeDefined();
  expect(
    screen.getByText(
      agentSkills.publishing.colleagueChanges.replace(
        "{names}",
        "Jo Colleague",
      ),
    ),
  ).toBeDefined();
  fireEvent.click(publish);
  await waitFor(() => expect(timesPublished()).toBe(1));
  expect(published).toEqual([
    { conflict: "keep_draft", expectedCopyVersion: "copy-1" },
  ]);
});

test("a renamed skill shows the address it gets with its new name", async () => {
  await mount({
    ...changes,
    details: {
      after: { ...details, name: "Lease review", slug: "lease-review" },
      before: details,
      fields: ["name", "slug"],
      version: "1",
    },
  });
  expect(screen.getByText(messages.common.urlIdentifier)).toBeDefined();
  expect(document.body.textContent).toContain("lease-review");
});

test("a draft that changed under the review is looked at before it is published", async () => {
  const { publish, published, replace } = await mount(changes);
  await replace(
    reviewOf("copy-2", {
      ...changes,
      instructions: {
        ...changes.instructions,
        after: "Skip it.",
        version: "2",
      },
    }),
  );
  expect(
    screen.getByText(agentSkills.review.changedMeanwhile, {
      selector: "[role=status] *",
    }),
  ).toBeDefined();
  fireEvent.click(publish);
  expect(published).toEqual([]);
  fireEvent.click(
    screen.getByRole("button", { name: agentSkills.review.reviewNew }),
  );
  fireEvent.click(publish);
  await waitFor(() =>
    expect(published).toEqual([
      { conflict: "refuse", expectedCopyVersion: "copy-2" },
    ]),
  );
});
