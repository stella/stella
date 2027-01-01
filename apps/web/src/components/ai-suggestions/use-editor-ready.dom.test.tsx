import { useRef } from "react";
import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { waitFor } = await import("@testing-library/dom");
const { createRoot } = await import("react-dom/client");
const { useEditorReady } =
  await import("@/components/ai-suggestions/use-editor-ready");

let unmount: (() => void) | undefined;
/** Without `act()`, which runs every effect before it returns: what the first
 *  paint shows could not be told from what follows it. */
const mount = (chat: ReactNode) => {
  const page = document.createElement("main");
  document.body.append(page);
  const root = createRoot(page);
  unmount = () => {
    root.unmount();
    document.body.replaceChildren();
  };
  root.render(chat);
};
afterEach(() => {
  unmount?.();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

type ChatProps = { documentKey: string; text: () => object | null };

const Chat = ({ documentKey, text }: ChatProps) => {
  const editorRef = useRef({
    createAIEditSnapshot: text,
    ensureEditorView: () => undefined,
  });
  const { editorReady } = useEditorReady({ documentKey, editorRef });
  return (
    <output>
      {documentKey}: {editorReady ? "ready" : "waiting"}
    </output>
  );
};

/** What the page shows after each task that changes it: what a paint shows. */
const watchPage = () => {
  const shown: string[] = [];
  const watch = new MutationObserver(() => {
    if (document.body.textContent !== "") {
      shown.push(document.body.textContent);
    }
  });
  watch.observe(document.body, {
    characterData: true,
    childList: true,
    subtree: true,
  });
  return {
    shown,
    [Symbol.dispose]: () => {
      watch.disconnect();
    },
  };
};

test("a chat over an editor that is already there is never painted as waiting", async () => {
  using page = watchPage();
  mount(<Chat documentKey="lease" text={() => ({})} />);
  await waitFor(() => expect(document.body.textContent).toBe("lease: ready"));
  expect(new Set(page.shown)).toEqual(new Set(["lease: ready"]));
});

test("a chat waits for an editor that has no text yet", async () => {
  using page = watchPage();
  let text: object | null = null;
  mount(<Chat documentKey="lease" text={() => text} />);
  await waitFor(() => expect(document.body.textContent).toBe("lease: waiting"));
  text = {};
  await waitFor(() => expect(document.body.textContent).toBe("lease: ready"));
  expect(page.shown).toEqual(["lease: waiting", "lease: ready"]);
});
