import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { WorkedTime } from "../src/activity/WorkedMinutesField";

GlobalRegistrator.register({ url: "http://localhost/" });

const { cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { useState } = await import("react");
const { DesktopIntlProvider, defaultMessages } = await import("../src/i18n");
const { WorkedMinutesField } =
  await import("../src/activity/WorkedMinutesField");

afterEach(cleanup);
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const RECORDED_MINUTES = 40;

/** The day keeps what was typed while its row is closed. */
const Day = () => {
  const [open, setOpen] = useState(true);
  const [worked, setWorked] = useState<WorkedTime>({
    workedMinutes: null,
    workedText: null,
  });
  return (
    <>
      <button onClick={() => setOpen(!open)} type="button">
        Open or close
      </button>
      {open && (
        <WorkedMinutesField
          {...worked}
          disabled={false}
          onChange={setWorked}
          recordedMinutes={RECORDED_MINUTES}
        />
      )}
    </>
  );
};

const field = () =>
  screen.getByRole<HTMLInputElement>("textbox", {
    name: defaultMessages.activity.entryWorked,
  });

test("an unfinished time is still there when its row opens again", () => {
  render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <Day />
    </DesktopIntlProvider>,
  );
  expect(field().value).toBe("0:40");
  fireEvent.change(field(), { target: { value: "1:" } });
  const toggle = screen.getByRole("button", { name: "Open or close" });
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  expect(field().value).toBe("1:");

  fireEvent.click(
    screen.getByRole("button", {
      name: defaultMessages.activity.useRecordedMinutes,
    }),
  );
  expect(field().value).toBe("0:40");
});
