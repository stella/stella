import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { startDocument } from "@/lib/account/document-load";

GlobalRegistrator.register({ url: "http://localhost:3000/chat#first" });

afterEach(() => mock.restore());
afterAll(unregisterDomEnvironment);

const ORIGIN = "http://localhost:3000";

// The browser only scrolls when the new address has a fragment and is
// otherwise the same, so that one is set first and the page loaded again.
test.each([
  { href: "/workspaces", loaded: `replaced by ${ORIGIN}/workspaces` },
  { href: "/chat", loaded: `replaced by ${ORIGIN}/chat` },
  { href: "/chat#second", loaded: `reloaded at ${ORIGIN}/chat#second` },
  { href: "/chat#first", loaded: `reloaded at ${ORIGIN}/chat#first` },
])(
  "opening $href from /chat#first loads a new document",
  ({ href, loaded }) => {
    window.history.replaceState(null, "", "/chat#first");
    const loads: string[] = [];
    spyOn(window.location, "replace").mockImplementation((target) => {
      loads.push(`replaced by ${target.toString()}`);
    });
    spyOn(window.location, "reload").mockImplementation(() => {
      loads.push(`reloaded at ${window.location.href}`);
    });

    startDocument(href);

    expect(loads).toEqual([loaded]);
  },
);
