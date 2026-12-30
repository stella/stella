import { expect, test } from "bun:test";
import { createTranslator } from "use-intl";

import { UI_LOCALES } from "@stll/locales";

import { loadDomainMessages } from "@/i18n/i18n-store";

import { GUIDE_HEADING, guideInstructions } from "./assistant-setup";

const connection = guideInstructions("https://example.com/mcp");

test("the setup link targets the instructions in the published guide", async () => {
  const guide = await Bun.file(
    new URL(
      "../../../../../landing/src/content/docs/docs/get-started/connect-ai-assistant.md",
      import.meta.url,
    ),
  ).text();
  expect(guide.split("\n")).toContain(`## ${GUIDE_HEADING}`);
  expect(new URL(connection.guideUrl).hash).toBe("#instructions-for-ai-apps");
});

test.each(UI_LOCALES)(
  "%s copies the guide heading and both addresses",
  async (locale) => {
    const messages = await loadDomainMessages(locale, "chat");
    const t = createTranslator({ locale, messages });
    const text = t("agentSetup.instructions", connection);
    expect(text).toContain(GUIDE_HEADING);
    expect(text).toContain(connection.guideUrl);
    expect(text).toContain(connection.mcpUrl);
    expect(text).not.toContain("{");
  },
);
