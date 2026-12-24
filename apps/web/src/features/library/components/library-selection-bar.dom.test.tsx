import { useRef, useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Result } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { DOCUMENT_OCR_AVAILABILITY } from "@stll/api-contract/document-ocr-availability";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { useExternalSyncEffect } from "@stll/ui/effects";

import type { CopiedPassage } from "@/features/library/components/book-copy-menu";

import { createWebTestEnvironment } from "../../../../tests/environment.test-fixtures";

GlobalRegistrator.register({ url: "https://app.example.test/library" });
const testEnvironment = createWebTestEnvironment({ file: import.meta.path });
testEnvironment.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");
const { act, cleanup, fireEvent, render } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { isPageEscape } = await import("@/components/page-escape");
const { useCopyControl } = await import("@/components/copy-control");
const { ActionCapabilitiesProvider } =
  await import("@/lib/organization/feature-access/capability-actions");
const { resolveActionCapabilities } =
  await import("@/lib/organization/feature-access/action-capabilities.logic");
const { LibrarySelectionBar } = await import("./library-selection-bar");
const messages = (await import("@/i18n/langs/en.json")).default;
afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

// An invented book.
const PASSAGE: CopiedPassage = {
  book: {
    work: {
      title: "Fiktivní smlouva",
      contributors: [],
      jurisdiction: "CZE",
      language: "cs",
    },
    edition: {
      editionLabel: null,
      publicationYear: 2024,
      publisher: "Nakladatelství Příklad",
      publicationPlace: "Praha",
    },
  },
  pages: { type: "printed", range: { first: "112", last: "112" } },
  quote: "Slovo z knihy.",
  style: "cz",
};

const CAPABILITIES = resolveActionCapabilities({
  role: "admin",
  ai: true,
  deepl: false,
  ocr: DOCUMENT_OCR_AVAILABILITY.unconfigured,
  desktop: "none",
  settings: undefined,
});

/** The bar over a page that hears its keys on the window, as the reader does. */
const Page = () => {
  const [shown, setShown] = useState(true);
  const articleRef = useRef<HTMLElement>(null);
  const copyControl = useCopyControl({ confirmation: "toast" });
  useExternalSyncEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isPageEscape(event)) {
        setShown(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  return (
    <>
      <article ref={articleRef}>{PASSAGE.quote}</article>
      {shown && (
        <LibrarySelectionBar
          annotations={{
            isCreating: false,
            createComment: async () => Result.ok(undefined),
            createHighlight: () => undefined,
          }}
          articleRef={articleRef}
          copyControl={copyControl}
          href={undefined}
          onAskAi={() => undefined}
          onChooseStyle={() => undefined}
          onCompose={() => undefined}
          onDismiss={() => setShown(false)}
          onExplain={() => undefined}
          passage={PASSAGE}
          selection={{
            mode: "selection",
            anchors: [],
            rect: { top: 100, left: 100 },
          }}
        />
      )}
    </>
  );
};

const pressEscape = async () => {
  await act(async () => {
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
  });
};

test.each([
  {
    menu: "AI",
    chevron: messages.common.showOptions,
    role: "menuitem",
    choice: messages.common.askInChat,
  },
  {
    menu: "copy",
    chevron: messages.legalReader.copyFormats,
    role: "button",
    choice: messages.legalReader.copyMenu.citationOnly,
  },
] as const)(
  "in a book, the first Escape closes the $menu menu and the second the bar",
  async ({ chevron, choice, role }) => {
    const view = render(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <ActionCapabilitiesProvider value={CAPABILITIES}>
            <Page />
          </ActionCapabilitiesProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
    const trigger = view.getByRole("button", { name: chevron });
    fireEvent.click(trigger);
    const option = await view.findByRole(role, { name: choice });
    act(() => option.focus());

    await pressEscape();
    expect(option.isConnected).toBe(false);
    expect(view.queryByRole("toolbar")).not.toBeNull();
    expect(document.activeElement === trigger).toBe(true);

    await pressEscape();
    expect(view.queryByRole("toolbar")).toBeNull();
  },
);
