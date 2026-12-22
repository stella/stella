import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { plainTextOfChatHtml } from "@/components/chat/chat-draft-text";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

afterAll(async () => {
  await unregisterDomEnvironment();
});

describe("the words of a composer message", () => {
  test("keep their lines and lose only marks", () => {
    for (const [html, words] of [
      ["Buyer", "Buyer"],
      ["<p>Buyer &amp; seller</p>", "Buyer & seller"],
      ["<p>One</p><p>two<br>three</p>", "One\ntwo\nthree"],
      ["<p>By <strong>May <em>31</em></strong></p>", "By May 31"],
    ] as const) {
      expect(plainTextOfChatHtml(html)).toBe(words);
    }
  });

  test("are none when the message holds more, or nothing", () => {
    for (const html of [
      '<p>See <span data-type="mention" data-id="1">Lease</span></p>',
      "<ul><li><p>One</p></li></ul>",
      '<p><a href="https://stll.app">here</a></p>',
      "<p></p>",
      "<p> </p>",
      "",
    ]) {
      expect(plainTextOfChatHtml(html)).toBeNull();
    }
  });
});
