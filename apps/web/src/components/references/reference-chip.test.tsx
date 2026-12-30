import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import { createTestState } from "@stll/test-state";

import messages from "@/i18n/langs/en.json";
import { AuthenticatedUserProvider } from "@/lib/authenticated-user-context";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";
import { ChatThreadTestRouter } from "@/lib/chat-thread-test-router";

const state = createTestState({ file: import.meta.path, config: {} });
state.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");

const { StreamdownMentionLink } =
  await import("@/components/chat/streamdown-mention-link");
const { ReferenceChip, ReferenceRenderScope } =
  await import("@/components/references/reference-chip");
const { organizationKeys } = await import("@/lib/organization/queries");
const { seedReferenceHints } =
  await import("@/components/references/reference-hints");
const { mentionAttrsToHref, mentionTagAttrs, referenceFromMentionAttrs } =
  await import("@/components/references/reference.logic");

const MATTER_ID = "0dc54d0c-10d7-501d-897e-e801dbd0998c";
const TASK_ID = "c09ec856-d945-5ecc-82e3-bb5382165f34";
const LABEL = "Call the counterparty";

/** The task as the composer inserted it (a drill-down from the thread's own
 * matter, so the persisted href carries no matter). */
const COMPOSER_ATTRS = {
  id: TASK_ID,
  label: LABEL,
  category: "entity",
  kind: "task",
  mimeType: null,
  matterId: MATTER_ID,
  sourceWorkspaceId: null,
};

const render = (queryClient: QueryClient, children: ReactNode) =>
  renderToStaticMarkup(
    <ChatThreadTestRouter>
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <ReferenceRenderScope workspaceId={MATTER_ID}>
            {children}
          </ReferenceRenderScope>
        </IntlProvider>
      </QueryClientProvider>
    </ChatThreadTestRouter>,
  );

/** The pill's content (glyph and label), without the element that differs
 * between a clickable and a static chip. A clickable chip is a plain Button
 * around the pill, so its content sits one span deeper. The label's hint id
 * comes from its place in the rendered tree, so it is left out, and so is
 * whether the label is a hint trigger: a chip with a tooltip of its own
 * answers the pointer itself, one without shows a cut label. */
const chipContent = (html: string): string => {
  const match =
    /^<(?<tag>span|button)[^>]*data-reference-type="entity"[^>]*>(?<inner>.*)<\/\k<tag>>$/su.exec(
      html,
    );
  const inner = match?.groups?.["inner"];
  if (inner === undefined) {
    throw new Error(`Not a reference chip: ${html}`);
  }
  if (match?.groups?.["tag"] !== "button") {
    return withoutGeneratedIds(inner);
  }
  const pill = /^<span[^>]*>(?<body>.*)<\/span>$/su.exec(inner)?.groups?.[
    "body"
  ];
  if (pill === undefined) {
    throw new Error(`Not a pill inside a chip button: ${inner}`);
  }
  return withoutGeneratedIds(pill);
};

const withoutGeneratedIds = (html: string): string =>
  html
    .replaceAll(/ id="base-ui-[^"]*"/gu, "")
    .replaceAll(' data-base-ui-tooltip-trigger=""', "");

const sessionClient = () => {
  const queryClient = new QueryClient();
  // What the composer's submit records before the message leaves.
  seedReferenceHints(queryClient, {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [{ type: "mention", attrs: COMPOSER_ATTRS }],
      },
    ],
  });
  return queryClient;
};

const tagAttr = (name: string): string | null =>
  ({
    "data-id": TASK_ID,
    "data-label": LABEL,
    "data-category": "entity",
    "data-kind": "task",
    "data-matter-id": MATTER_ID,
  })[name] ?? null;

describe("a mention chip across a message's life", () => {
  test("static references remain content inside another control", () => {
    const queryClient = sessionClient();
    for (const reference of [
      { type: "skill", slug: "draft", label: LABEL },
      { type: "matter", matterId: MATTER_ID, label: LABEL },
    ] as const) {
      const html = render(
        queryClient,
        <ReferenceChip interactive={false} reference={reference} />,
      );
      expect(html).toStartWith("<span");
      expect(html).not.toContain("<button");
      expect(html).not.toContain('tabindex="0"');
      expect(html).not.toContain(" title=");
      expect(html).toContain(`aria-label="${LABEL}"`);
    }
  });

  test("looks the same in the composer, just sent, streamed back, and reloaded", () => {
    const queryClient = sessionClient();
    const composerReference = referenceFromMentionAttrs(COMPOSER_ATTRS);
    if (composerReference === null) {
      throw new Error("Expected a composer reference");
    }
    const optimisticHref = mentionAttrsToHref(mentionTagAttrs(tagAttr));
    if (optimisticHref === null) {
      throw new Error("Expected an optimistic href");
    }
    const persistedHref = `#stella-entity=${TASK_ID}`;

    const composer = render(
      queryClient,
      <ReferenceChip interactive={false} reference={composerReference} />,
    );
    const justSent = render(
      queryClient,
      <StreamdownMentionLink href={optimisticHref} interactive={false}>
        {LABEL}
      </StreamdownMentionLink>,
    );
    const reloadedMessage = render(
      queryClient,
      <StreamdownMentionLink href={persistedHref} interactive={false}>
        {LABEL}
      </StreamdownMentionLink>,
    );
    const streamedAnswer = render(
      queryClient,
      <StreamdownMentionLink
        href={`#stella-entity=${MATTER_ID}:${TASK_ID}`}
        interactive
      >
        {LABEL}
      </StreamdownMentionLink>,
    );

    expect(optimisticHref).toBe(persistedHref);
    const expected = chipContent(composer);
    expect(chipContent(justSent)).toBe(expected);
    expect(chipContent(reloadedMessage)).toBe(expected);
    expect(chipContent(streamedAnswer)).toBe(expected);
    // The task glyph, not the loading placeholder.
    expect(expected).toContain("lucide-list-todo");
    expect(expected).not.toContain("lucide-circle-dashed");
    expect(expected).toContain(LABEL);
  });

  test("without the session's hint, a persisted mention waits on the entity read", () => {
    const html = render(
      new QueryClient(),
      <StreamdownMentionLink
        href={`#stella-entity=${MATTER_ID}:${TASK_ID}`}
        interactive={false}
      >
        {LABEL}
      </StreamdownMentionLink>,
    );
    expect(chipContent(html)).toContain('data-slot="loader"');
  });

  test("an unresolvable mention renders as its plain label", () => {
    const html = render(
      new QueryClient(),
      <StreamdownMentionLink href="#stella-unresolved-ref" interactive>
        {LABEL}
      </StreamdownMentionLink>,
    );
    expect(html).toBe(`<span>${LABEL}</span>`);
  });
});

const PERSON_ID = "user-eva";
const PERSON_NAME = "Eva Schmidt";
const VIEWER = {
  activeOrganizationId: "organization-1",
  email: "viewer@example.test",
  id: "user-viewer",
  image: null,
  name: "Viewer",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
} satisfies AuthenticatedUser;

const renderPerson = (image: string | null, interactive = false) => {
  const queryClient = new QueryClient();
  queryClient.setQueryData(
    organizationKeys.byOrganization(VIEWER.activeOrganizationId),
    { members: [{ userId: PERSON_ID, user: { name: PERSON_NAME, image } }] },
  );
  return render(
    queryClient,
    <AuthenticatedUserProvider user={VIEWER}>
      <ReferenceChip
        interactive={interactive}
        reference={{ type: "user", userId: PERSON_ID, label: PERSON_NAME }}
      />
    </AuthenticatedUserProvider>,
  );
};

describe("a person's chip", () => {
  test.each([null, ""])("is the name alone without a photo (%p)", (image) => {
    const html = renderPerson(image);
    expect(html).toContain('data-reference-type="user"');
    expect(html).toContain(PERSON_NAME);
    expect(html).not.toContain('data-slot="avatar"');
  });

  test("carries the photo when there is one", () => {
    const html = renderPerson("https://example.test/eva.png");
    expect(html).toContain(PERSON_NAME);
    expect(html).toContain('data-slot="avatar"');
  });
});

const expectStaticChip = (html: string, type: string) => {
  expect(html).toContain(`data-reference-type="${type}"`);
  expect(html).not.toMatch(/<button|<a |tabindex="0"|aria-haspopup/iu);
};

test("a colleague in a sent message keeps the photo without a destination", () => {
  const html = renderPerson("https://example.test/eva.png", true);
  expectStaticChip(html, "user");
  expect(html).toContain(PERSON_NAME);
  expect(html).toContain('data-slot="avatar"');
});

for (const reference of [
  { type: "registry", registry: "ares", label: "ARES" },
  { type: "connector", connector: "legal-search", label: "Legal search" },
  {
    type: "corpus",
    scope: { corpus: "case_law", country: "CZE" },
    label: "Case law",
  },
] as const) {
  test(`a sent ${reference.type} scope keeps its keyboard tooltip`, () => {
    const html = render(
      new QueryClient(),
      <ReferenceChip interactive reference={reference} />,
    );
    expect(html).toContain(`data-reference-type="${reference.type}"`);
    expect(html).toContain("<button");
    expect(html).toContain('data-slot="tooltip-trigger"');
    expect(html).not.toContain("aria-haspopup");
    expect(html).toContain(reference.label);
  });
}
