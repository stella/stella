import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/inbox" });

const testing = await import("@testing-library/react");
const { renderToString } = await import("react-dom/server");
const { hydrateRoot } = await import("react-dom/client");
const { InboxTabs } = await import("./-tabs");
const { InboxPending } = await import("./-inbox.pending");

afterEach(() => testing.cleanup());
afterAll(async () => {
  await unregisterDomEnvironment();
});

test("a cold Inbox hydrates with the three personal tabs and no saved board", async () => {
  const tree = <InboxPending />;
  const container = document.createElement("div");
  // safe-html: React renderToString output of the local pending view.
  container.innerHTML = renderToString(tree);
  expect(
    container.querySelectorAll('[data-slot="tabs-face"] > span').length,
  ).toBe(3);
  expect(container.querySelector("table")).toBeNull();
  document.body.append(container);
  const errors: unknown[] = [];
  const root = hydrateRoot(container, tree, {
    onRecoverableError: (error) => {
      errors.push(error);
    },
  });
  try {
    await testing.act(async () => {
      await Promise.resolve();
    });
    expect(
      container.querySelectorAll('[data-slot="tabs-face"] > span').length,
    ).toBe(3);
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(errors).toEqual([]);
  } finally {
    await testing.act(async () => root.unmount());
    container.remove();
  }
});

test("Later has a heading and a route back instead of selecting another list", () => {
  const chosen: string[] = [];
  const page = testing.render(
    <InboxTabs
      view="later"
      onSelect={(value) => {
        chosen.push(value);
      }}
    />,
  );
  expect(page.queryByRole("tab", { selected: true })).toBeNull();
  expect(page.getByRole("heading")).toBeTruthy();
  testing.fireEvent.click(page.getByRole("button"));
  expect(chosen).toEqual(["needs-you"]);
});
