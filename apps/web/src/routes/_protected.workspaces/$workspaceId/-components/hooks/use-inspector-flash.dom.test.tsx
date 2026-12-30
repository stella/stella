import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "https://app.example.test" });
const { cleanup, render } = await import("@testing-library/react");
const { flashElement } = await import("./use-inspector-flash");

afterEach(cleanup);
afterAll(async () => {
  cleanup();
  await unregisterDomEnvironment();
});

const RING = "span.absolute";

const List = ({ names, note }: { names: string[]; note?: string }) => (
  <div data-testid="list">
    {names.map((name) => (
      <div data-testid={name} key={name} style={{ position: "relative" }}>
        {note === "before" && <em>{note}</em>}
        <span>{name}</span>
        {note === "after" && <em>{note}</em>}
      </div>
    ))}
  </div>
);

/** A row mid-flash, with the end of its animation in the test's hands. */
const startFlash = () => {
  const animation = new Animation();
  using _animate = spyOn(Element.prototype, "animate").mockReturnValue(
    animation,
  );
  const view = render(<List names={["first", "second"]} />);
  const row = view.getByTestId("first");
  flashElement(row);
  expect(row.querySelectorAll(RING)).toHaveLength(1);
  return {
    ...view,
    end: (event: Event) => animation.dispatchEvent(event),
    row,
  };
};

const ENDINGS = { cancel: null, finish: null };

for (const end of Object.keys(ENDINGS)) {
  test(`a row that renders again while it flashes keeps its content (${end})`, () => {
    const view = startFlash();
    view.rerender(<List names={["second", "first"]} note="before" />);
    view.rerender(<List names={["first", "second"]} note="after" />);
    view.rerender(<List names={["first", "second"]} />);
    view.end(new Event(end));
    expect(view.getByTestId("first")).toBe(view.row);
    expect(view.row.innerHTML).toBe("<span>first</span>");
  });

  test(`a row can be removed while it flashes (${end})`, () => {
    const view = startFlash();
    view.rerender(<List names={["second"]} />);
    view.end(new Event(end));
    expect(view.getByTestId("list").children).toHaveLength(1);
    expect(view.row.querySelector(RING)).toBeNull();
  });
}
