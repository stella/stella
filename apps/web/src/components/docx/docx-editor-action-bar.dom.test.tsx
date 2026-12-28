import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/document" });

const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { EvidenceReferencesButton } = await import("./evidence-references");
const { folioUIComponents } = await import("@/lib/folio-ui-components");
const { DocxZoomMenuRow } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/document/docx-zoom-menu-row");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const englishMessages = await loadLocaleMessages("en");

/** The line of the editor's "…" menu that holds the app's own controls. */
const MENU_LINE_CLASS = "folio-toolbar-host";
const MENU_LABEL = "More formatting";
const EditorPopover = folioUIComponents.Popover;

afterEach(cleanup);

afterAll(async () => {
  await unregisterDomEnvironment();
});

test("the app's controls carry their names for the editor's menu", () => {
  render(
    <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
      <DocxZoomMenuRow />
      <EvidenceReferencesButton
        canInsert
        hasReferences={false}
        onClick={() => undefined}
      />
    </IntlProvider>,
  );
  const row = screen.getByRole("group", { name: "Adjust zoom" });
  // The zoom itself stands in the named line.
  expect(row.querySelectorAll("button").length).toBeGreaterThan(1);
  const evidence = screen.getByRole("button", {
    name: "Insert evidence reference",
  });
  for (const [control, name] of [
    [row, "Adjust zoom"],
    [evidence, "Insert evidence reference"],
  ] as const) {
    const text =
      [...control.querySelectorAll("span")].find(
        ({ textContent }) => textContent === name,
      ) ?? panic(`No visible name for ${name}`);
    // Hidden in the bar, shown on the menu's line.
    expect(text.className).toContain("hidden");
    expect(text.className).toContain(`[.${MENU_LINE_CLASS}_&]`);
  }
});

test("the menu closes when the evidence dialog is asked for", async () => {
  let asked = 0;
  render(
    <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
      <EditorPopover.Root>
        <EditorPopover.Trigger aria-label={MENU_LABEL} />
        <EditorPopover.Popup>
          <EvidenceReferencesButton
            canInsert
            hasReferences={false}
            onClick={() => {
              asked += 1;
            }}
          />
        </EditorPopover.Popup>
      </EditorPopover.Root>
    </IntlProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: MENU_LABEL }));
  fireEvent.click(
    await screen.findByRole("button", { name: "Insert evidence reference" }),
  );
  expect(asked).toBe(1);
  await waitFor(() =>
    expect(
      screen.queryAllByRole("button", { name: "Insert evidence reference" })
        .length,
    ).toBe(0),
  );
});

test("the published editor still marks the menu line the names wait for", async () => {
  const styles = await Bun.file(
    Bun.resolveSync("@stll/folio-react/editor.css", import.meta.dir),
  ).text();
  expect(styles).toContain(`.${MENU_LINE_CLASS}`);
});
