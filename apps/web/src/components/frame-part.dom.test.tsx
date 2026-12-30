import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { holdUnsavedWork } = await import("@/hooks/use-unsaved-work");
const { default: messages } = await import("@/i18n/langs/en.json");
const { createRootCaughtErrorHandler } =
  await import("@/lib/analytics/root-caught-error");
const { FramePart, framePart } = await import("./frame-part");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const { common } = messages;
const failed = () =>
  new TypeError("Failed to fetch dynamically imported module");

const mount = (place: "inline" | "quiet" | (() => string), dirty = true) => {
  const load = mock(async () => ({ default: () => <div>{common.done}</div> }));
  load.mockRejectedValueOnce(failed()).mockRejectedValueOnce(failed());
  const Part = framePart(load, place);
  const captureError = mock(() => undefined);
  const saved = mock((_value: string) => undefined);
  const page = render(
    <IntlProvider locale="en" messages={messages}>
      <textarea
        dir="ltr"
        aria-label="Draft"
        onBlur={(event) => saved(event.currentTarget.value)}
      />
      <Part />
    </IntlProvider>,
    { onCaughtError: createRootCaughtErrorHandler(() => ({ captureError })) },
  );
  const editor = page.getByRole("textbox");
  if (dirty) {
    fireEvent.input(editor, { target: { value: "Edited draft" } });
  }
  return { page, editor, saved, load, captureError };
};

for (const { place } of [
  { place: "quiet" },
  { place: "inline" },
  { place: "named" },
] as const) {
  test(`a failed ${place} part keeps the editor mounted and usable`, async () => {
    const release = holdUnsavedWork("document-docx-editor");
    const reload = spyOn(window.location, "reload").mockImplementation(
      () => undefined,
    );
    try {
      const { page, editor, saved, captureError, load } = mount(
        place === "named" ? () => common.partSearch : place,
      );
      await waitFor(() => expect(captureError).toHaveBeenCalledTimes(1));
      if (place === "quiet") {
        expect(page.queryByRole("alert")).toBeNull();
      } else {
        const alert = await page.findByRole("alert");
        expect(alert.textContent).toContain(
          place === "inline" ? common.partLoadFailed : common.partSearch,
        );
        fireEvent.click(page.getByRole("button", { name: common.retry }));
        const again = await page.findByRole("button", { name: common.reload });
        expect(page.getByRole("alert").textContent).toContain(
          common.partSaveReload,
        );
        expect(load).toHaveBeenCalledTimes(2);
        expect(captureError).toHaveBeenCalledTimes(2);
        expect(reload).not.toHaveBeenCalled();
        fireEvent.click(again);
        expect(reload).toHaveBeenCalledTimes(1);
      }
      expect(page.getByDisplayValue("Edited draft")).toBe(editor);
      fireEvent.blur(editor);
      expect(saved).toHaveBeenLastCalledWith("Edited draft");
    } finally {
      reload.mockRestore();
      release();
    }
  });
}

test("a second failed load without unsaved changes asks only for a reload", async () => {
  const { page } = mount("inline", false);
  fireEvent.click(await page.findByRole("button", { name: common.retry }));
  await page.findByRole("button", { name: common.reload });
  expect(page.getByRole("alert").textContent).toContain(common.partReload);
  expect(page.getByRole("alert").textContent).not.toContain(
    common.partSaveReload,
  );
});

test("opening a pane after a quiet failure offers a retry without another report", async () => {
  const load = mock(async () => ({ default: () => <div>{common.done}</div> }));
  load.mockRejectedValueOnce(failed());
  const captureError = mock(() => undefined);
  const pane = (expanded: boolean) => (
    <IntlProvider locale="en" messages={messages}>
      <FramePart load={load} props={{}} place={expanded ? "inline" : "quiet"} />
    </IntlProvider>
  );
  const page = render(pane(false), {
    onCaughtError: createRootCaughtErrorHandler(() => ({ captureError })),
  });
  await waitFor(() => expect(captureError).toHaveBeenCalledTimes(1));
  expect(page.queryByRole("alert")).toBeNull();
  page.rerender(pane(true));
  fireEvent.click(await page.findByRole("button", { name: common.retry }));
  await page.findByText(common.done);
  expect(load).toHaveBeenCalledTimes(2);
  expect(captureError).toHaveBeenCalledTimes(1);
});
