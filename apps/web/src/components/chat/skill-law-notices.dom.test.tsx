import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { ChatMessageMetadata } from "@/components/chat/chat-ui-tools-types";
import ar from "@/i18n/langs/ar.json";
import en from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const { cleanup, render } = await import("@testing-library/react");
const {
  RouterContextProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { SkillLawNotices } = await import("./skill-law-notices");

afterEach(cleanup);
afterAll(async () => unregisterDomEnvironment());

const change = {
  signalId: toSafeId<"signal">("01990000-0000-7000-8000-000000000203"),
  provision: "§ 204/1 o. s. ř.",
  inForce: "2027-01-01",
  review: null,
};
const review = {
  skillId: toSafeId<"agentSkill">("01990000-0000-7000-8000-000000000204"),
  proposalId: toSafeId<"agentSkillProposal">(
    "01990000-0000-7000-8000-000000000205",
  ),
};

const showNotices = (
  notices: ChatMessageMetadata["skillLawNotices"],
  locale: "en" | "ar" = "en",
) => {
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
  });
  return render(
    <IntlProvider
      locale={locale}
      messages={locale === "en" ? en : ar}
      timeZone="UTC"
    >
      <FormattingProvider locale={locale} timeZone="America/Los_Angeles">
        <RouterContextProvider router={router}>
          <div dir={locale === "ar" ? "rtl" : "ltr"}>
            <SkillLawNotices notices={notices} />
          </div>
        </RouterContextProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
};

test("a viewer sees the provision and its civil date without a review link", () => {
  const ui = showNotices([change]);
  const notice = ui.getByRole("status");
  expect(notice.textContent).toContain(change.provision);
  expect(notice.textContent).toContain("In force from Jan 1, 2027");
  expect(ui.queryByRole("link")).toBeNull();
});

test("only the reviewable change links to its proposal", () => {
  const ui = showNotices([
    change,
    {
      ...change,
      provision: "§ 205 o. s. ř.",
      signalId: toSafeId<"signal">("01990000-0000-7000-8000-000000000206"),
      review,
    },
  ]);
  expect(ui.getAllByRole("status")).toHaveLength(2);
  expect(
    ui
      .getByRole("link", { name: en.inbox.lawChange.openProposal })
      .getAttribute("href"),
  ).toBe(
    `/knowledge/tools/skills/${review.skillId}?proposalId=${review.proposalId}`,
  );
});

test("undated changes omit the date and isolate the provision in Arabic", () => {
  const ui = showNotices([{ ...change, inForce: null }], "ar");
  expect(ui.getByText(change.provision).tagName).toBe("BDI");
  expect(ui.getByRole("status").textContent).toBe(
    ar.chat.skills.provisionChanged.replace(
      "<bdi>{provision}</bdi>",
      () => change.provision,
    ),
  );
});

test("no notice appears when no changed provision remains", () => {
  expect(showNotices([]).queryByRole("status")).toBeNull();
  expect(showNotices(undefined).queryByRole("status")).toBeNull();
});
