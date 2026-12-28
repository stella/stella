import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import ar from "@/i18n/langs/ar.json";
import en from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register();
const { act, cleanup, fireEvent, render, screen, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { APIError } = await import("@/lib/errors/api");
const { correspondenceDropsOptions } =
  await import("@/lib/workspaces/queries/correspondence-drops");
const { CorrespondenceDrops } = await import("./correspondence-drops");

const catalogs = { en, ar };
const MATTER_ID = "synthetic-matter";
const SOURCE_DETAIL = "Synthetic response detail";

let client: InstanceType<typeof QueryClient>;
beforeEach(() => {
  client = new QueryClient({
    defaultOptions: {
      queries: { enabled: false, retry: false, gcTime: Infinity },
    },
  });
});
afterEach(() => {
  mock.restore();
  cleanup();
  client.clear();
});

type ShowOptions = {
  address?: string;
  locale?: string;
  messages?: typeof en | typeof ar;
};

const show = async ({
  address = "/",
  locale = "en",
  messages = en,
}: ShowOptions = {}) => {
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => <CorrespondenceDrops workspaceId={MATTER_ID} />,
    }),
    history: createMemoryHistory({ initialEntries: [address] }),
    isServer: false,
  });
  await router.load();
  render(
    <IntlProvider locale={locale} messages={messages} timeZone="UTC">
      <FormattingProvider locale={locale} timeZone="UTC">
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
};

const listTwo = (nextCursor: string | null = null) => {
  const drop = {
    sender: "member@example.test",
    receivedAt: "2026-12-01T09:00:00.000Z",
    setupHint: null,
  } as const;
  client.setQueryData(correspondenceDropsOptions(MATTER_ID).queryKey, {
    pages: [
      {
        items: [
          {
            ...drop,
            id: toSafeId<"correspondenceDropLog">("blocked"),
            reason: "attachment_rejected",
            attachmentName: "contract.docx",
          },
          {
            ...drop,
            id: toSafeId<"correspondenceDropLog">("unchecked"),
            reason: "check_unavailable",
            attachmentName: null,
          },
        ],
        nextCursor,
        limit: 25,
      },
    ],
    pageParams: [undefined],
  });
};

const failRead = (error: Error) => {
  client
    .getQueryCache()
    .build(client, {
      queryKey: correspondenceDropsOptions(MATTER_ID).queryKey,
    })
    .setState({ status: "error", fetchStatus: "idle", error });
};

test.each([
  [null, "Emails not filed 2"],
  ["next-page", "Emails not filed 2+"],
])(
  "the closed heading counts the emails, and each entry names its attachment (next page: %s)",
  async (nextCursor, heading) => {
    listTwo(nextCursor);
    await show();
    const trigger = await screen.findByRole("button", { name: heading });
    expect(screen.queryByText("contract.docx")).toBeNull();
    await act(async () => {
      fireEvent.click(trigger);
    });
    const [, blocked, unchecked] = await screen.findAllByRole("row");
    expect(blocked?.textContent).toContain("Attachment rejectedcontract.docx");
    expect(unchecked?.textContent).toEndWith("Could not be checked yet");
  },
);

test("a link to the list opens it and brings it into view once it is read", async () => {
  const scroll = spyOn(HTMLElement.prototype, "scrollIntoView");
  await show({ address: "/#unfiled-emails" });
  const heading = await screen.findByRole("button", {
    name: "Emails not filed",
  });
  expect(heading.getAttribute("aria-expanded")).toBe("true");
  scroll.mockClear();
  await act(async () => {
    listTwo();
  });
  expect(await screen.findByText("contract.docx")).toBeDefined();
  expect(scroll.mock.contexts).toEqual([
    document.querySelector("#unfiled-emails"),
  ]);
  fireEvent.click(heading);
  expect(heading.getAttribute("aria-expanded")).toBe("false");
});

test("on a phone the time stands under the sender instead of in a column", async () => {
  const matchMedia = window.matchMedia.bind(window);
  spyOn(window, "matchMedia").mockImplementation(() =>
    matchMedia("(max-width: 1px)"),
  );
  listTwo();
  await show({ address: "/#unfiled-emails" });
  const [head, blocked] = await screen.findAllByRole("row");
  expect(head?.textContent).toBe("SenderReason");
  expect(blocked?.textContent).toMatch(
    /^member@example\.test.*2026.*Attachment rejectedcontract\.docx$/u,
  );
});

for (const [locale, messages] of Object.entries(catalogs)) {
  for (const scenario of [
    {
      kind: "recognized validation",
      error: new APIError({
        code: "validation",
        status: 400,
        message: messages.errors.api.validation,
        rawMessage: SOURCE_DETAIL,
      }),
      expected: messages.errors.api.validation,
    },
    {
      kind: "server failure",
      error: new APIError({
        code: "unclassified_drop_failure",
        status: 500,
        message: SOURCE_DETAIL,
        rawMessage: SOURCE_DETAIL,
      }),
      expected: messages.common.loadFailed,
    },
  ]) {
    test(`correspondence reads show the safe ${scenario.kind} message in ${locale}`, async () => {
      failRead(scenario.error);
      await show({ locale, messages });
      const trigger = await screen.findByRole("button", {
        name: messages.notifications.preferences.kinds.inboundEmailRefused
          .title,
      });
      await act(async () => {
        fireEvent.click(trigger);
      });
      const alert = await screen.findByRole("alert");
      if (scenario.kind === "recognized validation") {
        expect(scenario.expected).not.toBe(messages.common.loadFailed);
      }
      expect(alert.textContent).toContain(scenario.expected);
      expect(alert.textContent).not.toContain(SOURCE_DETAIL);
      expect(
        isDisabledControl(
          within(alert).getByRole("button", { name: messages.common.retry }),
        ),
      ).toBe(false);
    });
  }
}
