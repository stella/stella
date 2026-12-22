/**
 * A moved file reads from its old name to its new one in the direction of the
 * interface, whatever script the names are in: the old name comes first and
 * the arrow points at the new one. Only laid-out text shows this, since the
 * string is the same however the browser orders it.
 */

import { expect, test } from "@playwright/test";
import { createTranslator } from "use-intl";

import { localRunToolSubtitleText } from "@stll/api-contract/chat-local-run-steps";

import arabic from "../../src/i18n/namespaces/ar/chat.json" with { type: "json" };
import english from "../../src/i18n/namespaces/en/chat.json" with { type: "json" };

const INTERFACES = [
  { locale: "en", direction: "ltr", arrow: "→", messages: english },
  { locale: "ar", direction: "rtl", arrow: "←", messages: arabic },
] as const;

const NAMES = [
  { script: "Latin", from: "drafts/lease.md", to: "final/lease2.md" },
  { script: "Arabic", from: "مسودة.md", to: "نهائي.md" },
  { script: "mixed", from: "lease.md", to: "نهائي.md" },
] as const;

const unused = () => "";

for (const { locale, direction, arrow, messages } of INTERFACES) {
  // The text around the line may read either way: the line states its own.
  for (const around of ["ltr", "rtl"] as const) {
    for (const { script, from, to } of NAMES) {
      test(`${locale} in ${around} text: ${script} names`, async ({ page }) => {
        const t = createTranslator({ locale, messages: messages.chat });
        const line = localRunToolSubtitleText(
          {
            type: "files",
            changes: [{ path: from, kind: "move", movedTo: to }],
          },
          {
            patternInPath: unused,
            commandExited: unused,
            fileMoved: (values) => t("toolCall.fileMoved", values),
            browserClick: unused,
            browserType: unused,
            browserPressKey: unused,
            browserSelect: unused,
          },
          direction,
        );
        await page.setContent(`<p dir="${around}">${line ?? ""}</p>`);
        const centres = await page.locator("p").evaluate(
          (paragraph, parts) => {
            const node = paragraph.firstChild;
            const text = node?.textContent ?? "";
            return parts.map((part) => {
              const start = text.indexOf(part);
              const range = document.createRange();
              if (node === null || start === -1) {
                return null;
              }
              range.setStart(node, start);
              range.setEnd(node, start + part.length);
              const { left, width } = range.getBoundingClientRect();
              return left + width / 2;
            });
          },
          [from, arrow, to],
        );
        expect(centres).not.toContain(null);
        const inOrder = centres.toSorted((one, other) =>
          direction === "ltr"
            ? Number(one) - Number(other)
            : Number(other) - Number(one),
        );
        expect(centres).toEqual(inOrder);
      });
    }
  }
}
