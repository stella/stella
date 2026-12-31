import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { Button } = await import("./button");
const { ComposerPicker, ComposerStatusRow } = await import("./composer");
const { ComposerFrame } = await import("./composer-frame");
const { Textarea } = await import("./textarea");

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

const renderComposer = () =>
  render(
    <>
      <ComposerFrame
        empty
        leading={
          <ComposerPicker
            ariaLabel="Mode"
            icon={null}
            onChange={() => undefined}
            options={[{ label: "Draft", value: "draft" }]}
            value="draft"
          />
        }
        ring="focus"
        stature="compact"
        text={<Textarea appearance="composer" aria-label="Message" rows={1} />}
        trailing={
          <Button aria-label="Send" size="icon-round" variant="composer">
            <span data-testid="send-glyph">↑</span>
          </Button>
        }
      />
      <ComposerStatusRow
        start={
          <Button aria-label="Web search" size="xs" variant="ghost">
            Web
          </Button>
        }
      />
      <Button aria-label="Elsewhere">Elsewhere</Button>
    </>,
  );

/** Whether each press event is let through (`true`) or held back. */
const press = (target: Element) => ({
  pointerdown: fireEvent.pointerDown(target),
  mousedown: fireEvent.mouseDown(target),
});

const HELD_BACK = { pointerdown: false, mousedown: false };
const LET_THROUGH = { pointerdown: true, mousedown: true };

describe("composer action buttons", () => {
  test("a press while typing leaves the focus in the text", () => {
    const view = renderComposer();
    view.getByRole("textbox", { name: "Message" }).focus();

    expect(press(view.getByRole("button", { name: "Send" }))).toEqual(
      HELD_BACK,
    );
    // A press on the button's glyph is a press on the button.
    expect(press(view.getByTestId("send-glyph"))).toEqual(HELD_BACK);
    // The status row under the box keeps it too.
    expect(press(view.getByRole("button", { name: "Web search" }))).toEqual(
      HELD_BACK,
    );
  });

  test("a menu trigger still takes the focus into its menu", () => {
    const view = renderComposer();
    view.getByRole("textbox", { name: "Message" }).focus();

    expect(press(view.getByRole("button", { name: "Mode · Draft" }))).toEqual(
      LET_THROUGH,
    );
  });

  test("a press with the text unfocused focuses the button as usual", () => {
    const view = renderComposer();
    view.getByRole("button", { name: "Elsewhere" }).focus();

    expect(press(view.getByRole("button", { name: "Send" }))).toEqual(
      LET_THROUGH,
    );
  });

  test("a button outside the composer is left alone while typing", () => {
    const view = renderComposer();
    view.getByRole("textbox", { name: "Message" }).focus();

    expect(press(view.getByRole("button", { name: "Elsewhere" }))).toEqual(
      LET_THROUGH,
    );
  });
});
