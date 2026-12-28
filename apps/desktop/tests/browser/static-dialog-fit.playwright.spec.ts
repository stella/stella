import { expect, test } from "@playwright/test";
import { readdirSync, readFileSync } from "node:fs";

import { delayTypefaces } from "./app-typeface";
import { installTauriIpc } from "./tauri-ipc";

const localeRoot = new URL("../../src/i18n/langs/", import.meta.url);
const locales = readdirSync(localeRoot).filter((name) =>
  name.endsWith(".json"),
);

/** The window has no title bar of its own: its content starts under the
 *  window controls the system draws over it. */
const TITLE_BAR_CLEARANCE = 40;

const flattenStrings = (
  value: unknown,
  prefix = "",
): Record<string, string> => {
  if (typeof value !== "object" || value === null) {
    throw new TypeError("Expected a catalogue object");
  }
  const entries: Record<string, string> = {};
  for (const [key, child] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof child === "string") {
      entries[path] = child;
    } else {
      Object.assign(entries, flattenStrings(child, path));
    }
  }
  return entries;
};

for (const file of locales) {
  const locale = file.slice(0, -5);
  const catalog: unknown = JSON.parse(
    readFileSync(new URL(file, localeRoot), "utf-8"),
  );
  if (
    typeof catalog !== "object" ||
    catalog === null ||
    !("dialog" in catalog)
  ) {
    throw new TypeError("Missing dialog catalogue");
  }
  const strings = flattenStrings(catalog.dialog);
  for (const kind of ["selfhost-connect", "pdf-sign", "takeover"] as const) {
    test(`${locale} ${kind} fits its localized content`, async ({ page }) => {
      // Shorter than any dialog, so only its own fit can give it room.
      await page.setViewportSize({ width: 420, height: 100 });
      const measured = Promise.withResolvers<undefined>();
      await page.exposeFunction(
        "resizeDialog",
        async ({ width, height }: { width: number; height: number }) => {
          await page.setViewportSize({ width, height });
          measured.resolve(undefined);
          return { maxWidth: 720, maxHeight: 704 };
        },
      );
      await page.addInitScript(() => {
        Object.defineProperties(screen, {
          availHeight: { value: 768 },
          availWidth: { value: 1440 },
        });
        // The height each frame that showed the dialog had too little of.
        const missing: number[] = [];
        Object.assign(window, { missing });
        const look = () => {
          const shown = document
            .querySelector(".dialog")
            ?.checkVisibility({ opacityProperty: true });
          const { scrollHeight } = document.documentElement;
          if (shown === true && scrollHeight > innerHeight) {
            missing.push(scrollHeight - innerHeight);
          }
          requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      });
      // The dialog is measured once before they are there.
      await delayTypefaces(page, async () => await measured.promise);
      await installTauriIpc(page, {
        windowLabel: kind,
        unhandled: "resolveUndefined",
        arg: null,
        handlers: () => ({
          fit_static_dialog: (size) => {
            const resizeDialog: (size: Record<string, unknown>) => unknown =
              Reflect.get(window, "resizeDialog");
            return resizeDialog(size);
          },
        }),
      });
      const params = new URLSearchParams({
        lang: locale,
        dir: locale === "ar" ? "rtl" : "ltr",
        strings: JSON.stringify(strings),
        webOrigin: "https://matters.example.test",
        apiBaseUrl: "https://api.matters.example.test",
        requester: "Aleksandra Wiśniewska-Kowalczyk",
        fileName: "Commercial lease renewal — Riverside office premises.docx",
        documentName:
          "Commercial lease renewal — Riverside office premises.pdf",
        workspaceName: "Riverside office lease renewal",
        apiOrigin: "https://api.matters.example.test",
        versionNumber: "12",
        state: JSON.stringify("ready"),
        identities: JSON.stringify([
          {
            id: "certificate",
            label: "Practice signing certificate",
            issuer: "Practice certificate authority",
            expiresOn: "2027-10-09",
          },
        ]),
      });
      await page.goto(`/${kind}-dialog.html#${params}`);
      await expect
        .poll(async () =>
          page.evaluate(() => {
            const dialog = document.querySelector(".dialog");
            if (!dialog) {
              return false;
            }
            const rect = dialog.getBoundingClientRect();
            return (
              dialog.checkVisibility({ opacityProperty: true }) &&
              rect.bottom <= innerHeight &&
              rect.width <= innerWidth &&
              innerHeight !== 100
            );
          }),
        )
        .toBe(true);
      const layout = await page.evaluate(() => ({
        scrolling: document.documentElement.scrollHeight > innerHeight,
        firstContentTop:
          document
            .querySelector(".mark, .document-mark")
            ?.getBoundingClientRect().top ?? 0,
      }));
      expect(layout.scrolling).toBe(false);
      expect(
        await page.evaluate((): unknown => Reflect.get(window, "missing")),
      ).toEqual([]);
      // The takeover request keeps the system's own title bar.
      if (kind !== "takeover") {
        expect(layout.firstContentTop).toBeGreaterThanOrEqual(
          TITLE_BAR_CLEARANCE,
        );
      }
      await expect(page.getByRole("button").last()).toBeInViewport({
        ratio: 1,
      });
      // The answer the window exists for is its widest button.
      expect(
        await page.evaluate(() => {
          const width = (button: Element) =>
            button.getBoundingClientRect().width;
          const buttons = [
            ...document.querySelectorAll<HTMLElement>(".actions button"),
          ];
          const answer = buttons.find(
            (button) => button.dataset["variant"] === "primary",
          );
          return (
            answer !== undefined &&
            buttons.every(
              (button) => button === answer || width(button) < width(answer),
            )
          );
        }),
      ).toBe(true);
      // A value starts where its label starts, whichever way it reads.
      expect(
        await page.evaluate(() =>
          Array.from(document.querySelectorAll(".value")).flatMap((value) => {
            const label = value.parentElement?.querySelector(".label");
            if (!label || !value.textContent) {
              return [];
            }
            const start = (element: Element) => {
              const range = document.createRange();
              range.selectNodeContents(element);
              const { left, right } = range.getBoundingClientRect();
              return document.documentElement.dir === "rtl" ? right : left;
            };
            return Math.abs(start(value) - start(label)) > 1
              ? [value.textContent]
              : [];
          }),
        ),
      ).toEqual([]);
      if (locale === "ar" || locale === "de") {
        await page.screenshot({
          path: `.cache/dialog-fit-${locale}-${kind}.png`,
        });
      }
      if (kind === "pdf-sign") {
        const failure = Object.entries(strings)
          .filter(([key]) => key.startsWith("pdfSignErrors."))
          .toSorted(([, left], [, right]) => right.length - left.length)
          .at(0)
          ?.at(1);
        await page.evaluate((message) => {
          const status = document.querySelector("#status");
          if (!(status instanceof HTMLElement)) {
            throw new TypeError(
              "The PDF-sign dialog must contain a status element",
            );
          }
          status.textContent = message;
          status.hidden = false;
        }, failure ?? "");
        await expect
          .poll(async () =>
            page.evaluate(
              () =>
                (document.querySelector(".actions")?.getBoundingClientRect()
                  .bottom ?? Infinity) <= innerHeight,
            ),
          )
          .toBe(true);
      }
    });
  }
}
