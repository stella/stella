import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { plugin } from "bun";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type {
  AnonymizeChatWorkerRequest,
  AnonymizeChatWorkerResponse,
} from "./anonymize-chat-worker-protocol";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });
plugin({
  name: "worker-url",
  setup(build) {
    build.onLoad({ filter: /\?worker&url$/u }, () => ({
      contents: 'export default "/worker.js";',
      loader: "js",
    }));
  },
});

const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { Editor } = await import("@tiptap/react");
const { default: Document } = await import("@tiptap/extension-document");
const { default: Paragraph } = await import("@tiptap/extension-paragraph");
const { default: Text } = await import("@tiptap/extension-text");
const { ChatAnonDecorations } =
  await import("@/components/chat/chat-anon-decorations-extension");
const { ChatAnonymizationLayer } =
  await import("./use-chat-anonymization-layer");

const DRAFT = "Ask Rowan Hale about the lease";
const PAIRS = {
  "main-matter": {
    label: "person",
    original: "Rowan Hale",
    placeholder: "[PERSON_1]",
  },
  "inspector-matter": {
    label: "misc",
    original: "lease",
    placeholder: "[MISC_1]",
  },
} as const;

/** Finds a different passage for each surface, so highlights name theirs. */
class DetectionWorker extends EventTarget {
  postMessage({ id, workspaceId }: AnonymizeChatWorkerRequest) {
    const pairs = Object.entries(PAIRS)
      .filter(([matter]) => matter === workspaceId)
      .map(([, pair]) => pair);
    const data: AnonymizeChatWorkerResponse = {
      id,
      ok: true,
      result: {
        entityCount: pairs.length,
        listed: [],
        pairs,
        redactedText: "",
        redactionMap: new Map(),
      },
    };
    queueMicrotask(() => {
      this.dispatchEvent(new MessageEvent("message", { data }));
    });
  }
  terminate() {
    // Nothing runs in the background.
  }
}
const originalWorker = Object.getOwnPropertyDescriptor(globalThis, "Worker");
Object.defineProperty(globalThis, "Worker", {
  configurable: true,
  value: DetectionWorker,
});

const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
const editors: InstanceType<typeof Editor>[] = [];

afterEach(() => {
  cleanup();
  client.clear();
  for (const editor of editors.splice(0)) {
    editor.destroy();
  }
});
afterAll(async () => {
  if (originalWorker === undefined) {
    Reflect.deleteProperty(globalThis, "Worker");
  } else {
    Object.defineProperty(globalThis, "Worker", originalWorker);
  }
  await unregisterDomEnvironment();
});

type Surface = "main" | "inspector";

/** The main chat and the inspector chat, both writing in one editor. */
const mountSurfaces = (focused: Surface) => {
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: [Document, Paragraph, Text, ChatAnonDecorations],
    content: `<p>${DRAFT}</p>`,
  });
  editors.push(editor);
  const surfaces = (active: Surface | null, enabled = true) => (
    <QueryClientProvider client={client}>
      <ChatAnonymizationLayer
        editor={editor}
        enabled={enabled}
        focused={active === "main"}
        ownerKey="main"
        workspaceId="main-matter"
      />
      <ChatAnonymizationLayer
        editor={editor}
        enabled={enabled}
        focused={active === "inspector"}
        ownerKey="inspector"
        workspaceId="inspector-matter"
      />
    </QueryClientProvider>
  );
  const view = render(surfaces(focused));
  return {
    editor,
    highlighted: () =>
      Array.from(
        editor.view.dom.querySelectorAll<HTMLElement>("[data-ph]"),
        (mark) => [mark.textContent, mark.dataset["ph"]],
      ),
    show: (active: Surface | null, enabled?: boolean) =>
      view.rerender(surfaces(active, enabled)),
  };
};

const MAIN_HIGHLIGHT = [["Rowan Hale", "[PERSON_1]"]];
const INSPECTOR_HIGHLIGHT = [["lease", "[MISC_1]"]];

test("the shared editor highlights what the focused chat will replace, and follows the focus", async () => {
  const { highlighted, show } = mountSurfaces("main");
  await waitFor(() => expect(highlighted()).toEqual(MAIN_HIGHLIGHT));

  show("inspector");
  await waitFor(() => expect(highlighted()).toEqual(INSPECTOR_HIGHLIGHT));

  show(null);
  expect(highlighted()).toEqual([]);
});

test("the editor's own focus event does not hand the highlights to another chat", async () => {
  const { editor, highlighted } = mountSurfaces("main");
  await waitFor(() => expect(highlighted()).toEqual(MAIN_HIGHLIGHT));

  act(() => {
    editor.emit("focus", {
      editor,
      event: new FocusEvent("focus"),
      transaction: editor.state.tr,
    });
  });

  expect(highlighted()).toEqual(MAIN_HIGHLIGHT);
});

test("turning anonymization off clears the highlights", async () => {
  const { highlighted, show } = mountSurfaces("main");
  await waitFor(() => expect(highlighted()).toEqual(MAIN_HIGHLIGHT));

  show("main", false);

  await waitFor(() => expect(highlighted()).toEqual([]));
});
