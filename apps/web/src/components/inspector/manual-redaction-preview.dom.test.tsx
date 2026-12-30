import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { useMountEffect } from "@stll/ui/effects";

import messages from "@/i18n/langs/en.json";

import type { ManualRedactionTools } from "../pdf/manual-redaction/manual-redaction-tools";

GlobalRegistrator.register({ url: "http://localhost:3000/document" });
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { ManualRedactionPreview } = await import("./manual-redaction-preview");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const Ready: typeof ManualRedactionTools = (props) => {
  useMountEffect(() => {
    if ("onReady" in props) {
      props.onReady({
        PageLayer: ({ fieldId, pageId }) => (
          <span data-testid="layer">
            {fieldId}/{pageId}
          </span>
        ),
      });
    }
  });
  return null;
};

test("a document offers one retry for its marking tools and keeps all pages mounted", async () => {
  const load = mock(async () => ({ default: Ready }));
  load.mockRejectedValueOnce(
    new TypeError("Failed to fetch dynamically imported module"),
  );
  const report = mock(() => undefined);
  const zoom = messages.common.zoomIn;
  const page = render(
    <IntlProvider locale="en" messages={messages}>
      <ManualRedactionPreview
        controls={<button type="button">{zoom}</button>}
        fieldId="file"
        load={load}
      >
        {(overlay) => (
          <article>
            {["1", "2", "3"].map((id) => (
              <section key={id}>{overlay?.(id)}</section>
            ))}
          </article>
        )}
      </ManualRedactionPreview>
    </IntlProvider>,
    { onCaughtError: report },
  );
  const reader = page.getByRole("article");
  const pages = Array.from(reader.children);
  const retry = await page.findByRole("button", {
    name: messages.common.retry,
  });
  expect(page.getAllByRole("alert")).toHaveLength(1);
  expect(page.getByRole("alert").textContent).toContain(
    messages.workspaces.manualRedactionTitle,
  );
  // Zoom is positioned over the reader, never over the retry button.
  const body = reader.parentElement;
  const zoomButton = page.getByRole("button", { name: zoom });
  expect(body?.contains(zoomButton)).toBe(true);
  expect(body?.contains(retry)).toBe(false);
  expect(report).toHaveBeenCalledTimes(1);
  expect(load).toHaveBeenCalledTimes(1);
  fireEvent.click(retry);
  const layers = await page.findAllByTestId("layer");
  expect(layers.map((n) => n.textContent)).toEqual([
    "file/1",
    "file/2",
    "file/3",
  ]);
  expect(load).toHaveBeenCalledTimes(2);
  expect(page.getByRole("article")).toBe(reader);
  for (const [index, element] of pages.entries()) {
    expect(reader.children.item(index)).toBe(element);
  }
  expect(page.queryByRole("alert")).toBeNull();
});
