import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";

GlobalRegistrator.register({ url: "http://localhost:3000" });

// Only the lazily loaded archive reader depends on this package, so its
// failure is the failure of that chunk.
await mock.module("slimdom", () => {
  throw new TypeError("Failed to fetch dynamically imported module");
});

const { act, cleanup, fireEvent, render } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { stellaToast, ToastProvider } = await import("@stll/ui/toast");
const messages = (await import("@/i18n/langs/en.json")).default;
const { E_DELIVERY_ARCHIVE_LABEL } = await import("./delivery-upload");
const { EDoreczenia } = await import("./edoreczenia");

afterEach(async () => {
  await act(async () => {
    stellaToast.close();
  });
  cleanup();
});
afterAll(unregisterDomEnvironment);

test("an archive reader that does not load is reported and the archive can be picked again", async () => {
  const uploads: unknown[] = [];
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <ToastProvider closeLabel="Close notification" />
      <EDoreczenia
        disabled={false}
        disabledReason=""
        onUpload={(tree) => {
          uploads.push(tree);
        }}
      />
    </IntlProvider>,
  );
  const pick = view.getByRole("button", { name: E_DELIVERY_ARCHIVE_LABEL });
  fireEvent.click(pick);
  const input = document.querySelector<HTMLInputElement>('input[type="file"]');
  expect(input).not.toBeNull();
  if (input === null) {
    return;
  }
  Object.defineProperty(input, "files", {
    value: [new File(["archive"], "delivery.zip")],
  });
  fireEvent.change(input);

  const notices = await view.findAllByText(messages.errors.actionFailed);
  expect(notices.length).toBeGreaterThan(0);
  expect(view.queryByText(messages.common.loading)).toBeNull();
  expect(isDisabledControl(pick)).toBe(false);
  expect(pick.getAttribute("aria-disabled")).not.toBe("true");
  expect(view.queryByRole("alert")).toBeNull();
  expect(uploads).toEqual([]);
});
