import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

const { render } = await import("@testing-library/react");
const { ConversationContent, ConversationScrollProvider } =
  await import("@/components/ai-elements/conversation");

const previousObserver = globalThis.ResizeObserver;
afterAll(async () => {
  globalThis.ResizeObserver = previousObserver;
  await unregisterDomEnvironment();
});

test("follows the room below the transcript, which only its border box shows", () => {
  const boxes: (ResizeObserverBoxOptions | undefined)[] = [];
  globalThis.ResizeObserver = class extends previousObserver {
    override observe(target: Element, options?: ResizeObserverOptions) {
      if (
        target instanceof HTMLElement &&
        target.dataset["slot"] === "conversation-content"
      ) {
        boxes.push(options?.box);
      }
      super.observe(target, options);
    }
  };
  render(
    <ConversationScrollProvider>
      <ConversationContent />
    </ConversationScrollProvider>,
  );
  expect(boxes).toEqual(["border-box"]);
});
