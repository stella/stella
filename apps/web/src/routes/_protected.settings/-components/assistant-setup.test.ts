import { expect, test } from "bun:test";
import { createTranslator } from "use-intl";

import { UI_LOCALES } from "@stll/locales";

import { loadDomainMessages } from "@/i18n/i18n-store";

import { GUIDE_HEADING, guideInstructions } from "./assistant-setup";

const connection = guideInstructions("https://example.com/mcp");

test("current and saved setup links target the same guide heading", async () => {
  const guide = await Bun.file(
    new URL(
      "../../../../../landing/src/content/docs/docs/get-started/connect-ai-assistant.md",
      import.meta.url,
    ),
  ).text();
  const legacyAnchor = '<span id="instructions-for-ai-agents"></span>';
  expect(guide.split("\n")).toContain(`## ${GUIDE_HEADING}${legacyAnchor}`);
  expect(new URL(connection.guideUrl).hash.slice(1)).toBe(
    GUIDE_HEADING.toLowerCase().replaceAll(" ", "-"),
  );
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
