import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { DOCUMENT_OCR_AVAILABILITY } from "@stll/api-contract/document-ocr-availability";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { cleanup, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { MenuPopup } = await import("@stll/ui/menu");
const { SelectionAIActions } = await import("./selection-toolbar-actions");
const { ActionCapabilitiesProvider } =
  await import("@/lib/organization/feature-access/capability-actions");
const { resolveActionCapabilities } =
  await import("@/lib/organization/feature-access/action-capabilities.logic");
const messages = (await import("@/i18n/langs/en.json")).default;
afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

const MENU_LABEL = messages.readerAnswers.answerLanguage;

const renderActions = ({
  ai,
  explainRefusal,
}: {
  ai: boolean;
  explainRefusal: string | undefined;
}) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ActionCapabilitiesProvider
          value={resolveActionCapabilities({
            role: "member",
            ai,
            deepl: false,
            ocr: DOCUMENT_OCR_AVAILABILITY.unconfigured,
            desktop: "none",
            settings: undefined,
          })}
        >
          <SelectionAIActions
            explainMenu={{
              disabledReason: undefined,
              label: MENU_LABEL,
              popup: <MenuPopup />,
            }}
            explainRefusal={explainRefusal}
            onAsk={() => undefined}
            onExplain={() => undefined}
          />
        </ActionCapabilitiesProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );

test.each([undefined, messages.readerAnswers.selectionError])(
  "the answer language is chosen only where the AI capability is on (refusal %p)",
  (explainRefusal) => {
    expect(
      renderActions({ ai: true, explainRefusal }).queryByRole("button", {
        name: MENU_LABEL,
      }),
    ).not.toBeNull();
    cleanup();
    expect(
      renderActions({ ai: false, explainRefusal }).queryByRole("button", {
        name: MENU_LABEL,
      }),
    ).toBeNull();
  },
);
