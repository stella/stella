import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { DOCUMENT_OCR_AVAILABILITY } from "@stll/api-contract/document-ocr-availability";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { act, cleanup, fireEvent, render } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { MenuItem } = await import("@stll/ui/menu");
const { SelectionAIActions } = await import("./selection-toolbar-actions");
const { ActionCapabilitiesProvider } =
  await import("@/lib/organization/feature-access/capability-actions");
const { resolveActionCapabilities } =
  await import("@/lib/organization/feature-access/action-capabilities.logic");
const messages = (await import("@/i18n/langs/en.json")).default;
afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

const MENU_LABEL = messages.common.showOptions;
const ANSWER_LANGUAGE = "Answer language";

const renderActions = ({
  ai,
  chat = ai,
  explainRefusal,
  onAsk = () => undefined,
  onExplain = () => undefined,
}: {
  ai: boolean;
  /** Whether a chat can take a turn, on a cloud model or a computer. */
  chat?: boolean;
  explainRefusal?: string | undefined;
  onAsk?: () => void;
  onExplain?: () => void;
}) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ActionCapabilitiesProvider
          value={resolveActionCapabilities({
            // A member is offered nothing here; an administrator is told why.
            role: "admin",
            ai,
            chat,
            deepl: false,
            ocr: DOCUMENT_OCR_AVAILABILITY.unconfigured,
            desktop: "none",
            settings: undefined,
          })}
        >
          <SelectionAIActions
            askCapability="chat"
            explainCapability="cloudChat"
            explainOptions={<MenuItem>{ANSWER_LANGUAGE}</MenuItem>}
            explainRefusal={explainRefusal}
            onAsk={onAsk}
            onExplain={onExplain}
          />
        </ActionCapabilitiesProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );

const openMenu = async (view: ReturnType<typeof renderActions>) => {
  fireEvent.click(view.getByRole("button", { name: MENU_LABEL }));
  return await view.findByRole("menuitem", {
    name: messages.common.askInChat,
  });
};

test("one button explains at once and its menu asks in the chat", async () => {
  const done: string[] = [];
  const view = renderActions({
    ai: true,
    onAsk: () => {
      done.push("ask");
    },
    onExplain: () => {
      done.push("explain");
    },
  });
  fireEvent.click(
    view.getByRole("button", { name: messages.readerAnswers.explain }),
  );
  expect(done).toEqual(["explain"]);

  const ask = await openMenu(view);
  expect(view.getByRole("menuitem", { name: ANSWER_LANGUAGE })).toBeTruthy();
  // A press keeps the selected words, which the choices are about.
  expect(fireEvent.mouseDown(ask)).toBe(false);
  fireEvent.click(ask);
  expect(done).toEqual(["explain", "ask"]);
});

test("a passage that cannot be explained can still be asked about", async () => {
  const done: string[] = [];
  const view = renderActions({
    ai: true,
    explainRefusal: messages.readerAnswers.selectionError,
    onAsk: () => {
      done.push("ask");
    },
    onExplain: () => {
      done.push("explain");
    },
  });
  // Beside the button's own hidden description, the reader sees the reason.
  expect(
    view.getByText(messages.readerAnswers.selectionError, {
      selector: "span:not([hidden])",
    }),
  ).toBeTruthy();
  fireEvent.click(
    view.getByRole("button", { name: messages.readerAnswers.explain }),
  );
  fireEvent.click(await openMenu(view));
  expect(done).toEqual(["ask"]);
});

test("without the AI capability the button stays, refuses and has no menu", () => {
  const done: string[] = [];
  const view = renderActions({
    ai: false,
    onExplain: () => {
      done.push("explain");
    },
  });
  const explain = view.getByRole("button", {
    name: messages.readerAnswers.explain,
  });
  expect(explain.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(explain);
  expect(done).toEqual([]);
  expect(view.queryByRole("button", { name: MENU_LABEL })).toBeNull();
  // The capability's own popover opens from this button and says why.
  expect(explain.getAttribute("aria-expanded")).toBe("true");
  expect(view.getByRole("dialog").textContent).toContain(
    messages.capabilityActions.openSettings,
  );
});

test("while only a computer takes chat turns, the button asks in the chat", () => {
  const done: string[] = [];
  const view = renderActions({
    ai: false,
    chat: true,
    onAsk: () => {
      done.push("ask");
    },
    onExplain: () => {
      done.push("explain");
    },
  });
  fireEvent.click(
    view.getByRole("button", { name: messages.common.askInChat }),
  );
  expect(done).toEqual(["ask"]);
  expect(
    view.queryByRole("button", { name: messages.readerAnswers.explain }),
  ).toBeNull();
});

test("Escape in the open menu does not reach a page that listens on the window", async () => {
  const heard: string[] = [];
  const onKeyDown = ({ key }: KeyboardEvent) => {
    heard.push(key);
  };
  const view = renderActions({ ai: true });
  window.addEventListener("keydown", onKeyDown);
  try {
    // The control: with no menu open the page does hear it.
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(heard).toEqual(["Escape"]);
    const ask = await openMenu(view);
    await act(async () => {
      fireEvent.keyDown(ask, { key: "Escape" });
    });
    expect(view.queryByRole("menu")).toBeNull();
    expect(heard).toEqual(["Escape"]);
  } finally {
    window.removeEventListener("keydown", onKeyDown);
  }
});
