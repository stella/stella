import { useState } from "react";

import { afterAll, afterEach, expect, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

registerDomEnvironment();
const { cleanup, fireEvent, render, within } =
  await import("@testing-library/react");
const { DurationField } = await import("./duration-field");

const LABELS = {
  hint: "Ways to write it",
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
const field = () => page().getByRole<HTMLInputElement>("textbox");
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
  fireEvent.click(page().getByRole("button"));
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
