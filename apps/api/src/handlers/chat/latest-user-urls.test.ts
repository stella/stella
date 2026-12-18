import { describe, expect, test } from "bun:test";

import { createChatPastedTextPart } from "@stll/api-contract/chat-pasted-text";

import { urlsOfLatestUserMessage } from "@/api/handlers/chat/latest-user-urls";

describe("urls of the latest user message", () => {
  test("reads bare URLs and links of the latest user message only", () => {
    expect(
      urlsOfLatestUserMessage([
        {
          role: "user",
          parts: [{ type: "text", content: "https://starsi-zprava.invalid/a" }],
        },
        {
          role: "assistant",
          parts: [{ type: "text", content: "https://odpoved.invalid/b" }],
        },
        {
          role: "user",
          parts: [
            {
              type: "text",
              content:
                "Shrň https://rejstrikove-zapisy.invalid/zapis/42, a také [tento nález](https://nalezy.invalid/pl-us-7-25). Ne mailto:podatelna@soud.invalid ani `https://kod.invalid/x`.",
            },
          ],
        },
      ]),
    ).toEqual([
      "https://rejstrikove-zapisy.invalid/zapis/42",
      "https://nalezy.invalid/pl-us-7-25",
    ]);
  });

  test("does not read links inside pasted text", () => {
    expect(
      urlsOfLatestUserMessage([
        {
          role: "user",
          parts: [
            createChatPastedTextPart("Viz https://vlozeny-dokument.invalid/x"),
          ],
        },
      ]),
    ).toEqual([]);
  });
});
