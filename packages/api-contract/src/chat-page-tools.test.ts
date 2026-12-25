import { describe, expect, test } from "bun:test";

import { BROWSER_CONTROL_TOOL_NAME } from "./browser-control";
import { CHAT_PAGE_TOOLS } from "./chat-page-tools";

describe("the tools the page runs", () => {
  test("export the element ref pattern without its regex flag", () => {
    const jsonSchema = CHAT_PAGE_TOOLS[BROWSER_CONTROL_TOOL_NAME].inputSchema[
      "~standard"
    ].jsonSchema.input({ target: "draft-07" });

    expect(JSON.stringify(jsonSchema)).toContain(
      String.raw`"pattern":"^e:(\\d+):(\\d+(?:\\.(?:s\\.)?\\d+)*)$"`,
    );
  });
});
