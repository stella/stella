import { useState } from "react";

import { afterAll, afterEach, expect, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

registerDomEnvironment();
const { cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { DurationField } = await import("./duration-field");

const LABELS = {
  hint: "Ways to write it",
  hours: "Hours",
  minutes: "Minutes",
  pick: "Choose hours and minutes",
  notWhole: "Not whole",
  tooLong: "Too long",
  unclear: "Unclear",
  zero: "Zero",
};

const Host = ({ opened }: { opened: number }) => {
  const [minutes, setMinutes] = useState(opened);
  return (
    <>
      <DurationField
        aria-label="Duration"
        labels={LABELS}
        locale="en"
        onChange={setMinutes}
        value={minutes}
      />
      <output data-minutes={minutes} />
      <button onClick={() => setMinutes(120)} type="button">
        Two hours
      </button>
    </>
  );
};

const page = () => within(document.body);
const field = () =>
  page().getByRole<HTMLInputElement>("textbox", { name: "Duration" });
const minutes = () => page().getByRole("status").dataset["minutes"];
const type = (value: string) =>
  fireEvent.change(field(), { target: { value } });
const note = () =>
  document.querySelector(`[id="${field().getAttribute("aria-describedby")}"]`)
    ?.textContent;

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

test("what is typed is kept, with its reading below", () => {
  render(<Host opened={0} />);
  expect(field().value).toBe("");
  expect(note()).toBe(LABELS.hint);

  type("1,5");
  expect(minutes()).toBe("90");
  expect(field().value).toBe("1,5");
  expect(note()).toBe("1 hr 30 min");
  type("45");
  expect(minutes()).toBe("45");
  expect(note()).toBe("45 min");
});

test("a text that is no duration never leaves the older one behind", () => {
  render(<Host opened={90} />);
  expect(field().value).toBe("1:30");

  type("1:3x");
  expect(minutes()).toBe("0");
  // Halfway through typing nothing is called wrong yet.
  expect(field().getAttribute("aria-invalid")).toBe(null);
  fireEvent.blur(field());
  expect(field().value).toBe("1:3x");
  expect(field().getAttribute("aria-invalid")).toBe("true");
  expect(note()).toBe(LABELS.unclear);
});

test("a duration the form sets replaces the text", () => {
  render(<Host opened={0} />);
  type("soon");
  fireEvent.click(page().getByRole("button", { name: "Two hours" }));
  expect(field().value).toBe("2:00");
  expect(note()).toBe("2 hr");
});

test("a stored duration over the limit stays valid; a longer one does not", () => {
  render(<Host opened={30 * 60} />);
  expect(note()).toBe("30 hr");
  type("30:01");
  fireEvent.blur(field());
  expect(note()).toBe(LABELS.tooLong);
  type("30 h");
  expect(minutes()).toBe("1800");
});

const openPicker = async () => {
  fireEvent.click(page().getByRole("button", { name: LABELS.pick }));
  const picker = within(
    await page().findByRole("dialog", { name: LABELS.pick }),
  );
  const box = (name: string) =>
    picker.getByRole<HTMLInputElement>("textbox", { name });
  return { hours: box(LABELS.hours), minutes: box(LABELS.minutes) };
};
const pickerGone = async () =>
  await waitFor(() =>
    expect(page().queryByRole("dialog", { name: LABELS.pick }) === null).toBe(
      true,
    ),
  );

test("hours and minutes open with what is typed and write into the text", async () => {
  render(<Host opened={0} />);
  type("1h30");
  const boxes = await openPicker();
  expect([boxes.hours.value, boxes.minutes.value]).toEqual(["1", "30"]);
  // Opening alone rewrites nothing.
  expect(field().value).toBe("1h30");

  fireEvent.change(boxes.hours, { target: { value: "2" } });
  expect(field().value).toBe("2:30");
  expect(note()).toBe("2 hr 30 min");
  expect(minutes()).toBe("150");
  fireEvent.change(boxes.minutes, { target: { value: "90" } });
  expect(field().value).toBe("3:30");
  expect(minutes()).toBe("210");
  fireEvent.change(boxes.minutes, { target: { value: "9x" } });
  expect(boxes.minutes.value).toBe("90");

  fireEvent.keyDown(boxes.minutes, { key: "Enter" });
  await pickerGone();
  await waitFor(() => expect(document.activeElement === field()).toBe(true));
});

test("an unclear text opens empty boxes and stays until one is filled", async () => {
  render(<Host opened={0} />);
  type("1:7x");
  const boxes = await openPicker();
  expect([boxes.hours.value, boxes.minutes.value]).toEqual(["", ""]);
  fireEvent.keyDown(boxes.hours, { key: "Escape" });
  await pickerGone();
  expect(field().value).toBe("1:7x");

  const again = await openPicker();
  fireEvent.change(again.minutes, { target: { value: "45" } });
  expect(field().value).toBe("0:45");
  expect(minutes()).toBe("45");
});

test("more than the limit is called so, and the boxes keep what was typed", async () => {
  render(<Host opened={60} />);
  const boxes = await openPicker();
  fireEvent.change(boxes.hours, { target: { value: "25" } });
  expect(boxes.hours.value).toBe("25");
  expect(field().value).toBe("25:00");
  expect(minutes()).toBe("0");
});
