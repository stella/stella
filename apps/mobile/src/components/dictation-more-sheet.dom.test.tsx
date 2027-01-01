import { plugin } from "bun";
import { afterAll, afterEach, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import "@/test-support/device-modules";

// The phone's bundler picks the native file behind these names too.
plugin({
  name: "native-sheet-parts",
  setup: (build) => {
    build.onResolve(
      { filter: /^@stll\/ui\/(?:button|document-mark|loader|sheet)$/u },
      ({ path }) => ({
        path: fileURLToPath(
          new URL(
            `../../../../packages/ui/src/components/${path.slice("@stll/ui/".length)}.native.tsx`,
            import.meta.url,
          ),
        ),
      }),
    );
  },
});

registerDomEnvironment({ url: "http://localhost:3000/" });

const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { DictationMoreSheet } =
  await import("@/components/dictation-more-sheet");

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const { quickDictation, tabs } = messages;
const host = document.createElement("div");
document.body.append(host);
let root = createRoot(host);

afterEach(async () => {
  act(() => {
    root.unmount();
  });
  root = createRoot(host);
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

/** Opens the sheet; what was called, and whether it was still on screen then. */
const open = async () => {
  const calls: { what: string; sheetShown: boolean }[] = [];
  const called = (what: string) => {
    calls.push({
      what,
      sheetShown: document.body.textContent.includes(tabs.more),
    });
  };
  const Host = () => {
    const [shown, setShown] = useState(true);
    return (
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <DictationMoreSheet
          onClose={() => {
            setShown(false);
          }}
          onFile={called}
          onSendToChat={() => {
            called("chat");
          }}
          onShare={() => {
            called("share");
          }}
          open={shown}
        />
      </IntlProvider>
    );
  };
  await act(async () => {
    root.render(<Host />);
    await Promise.resolve();
  });
  return calls;
};

const press = async (label: string) => {
  const button = [...document.querySelectorAll("button")].find((candidate) =>
    candidate.textContent.includes(label),
  );
  expect(button).toBeDefined();
  act(() => {
    button?.click();
  });
};

test("what was chosen runs once the sheet has gone", async () => {
  const calls = await open();
  await press(quickDictation.saveDocx);
  expect(calls).toEqual([{ what: "docx", sheetShown: false }]);
});

test("closing it without a choice does nothing more", async () => {
  const calls = await open();
  await press(tabs.close);
  expect(calls).toEqual([]);
});
