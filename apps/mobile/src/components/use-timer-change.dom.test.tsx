import { Result } from "better-result";
import { afterAll, expect, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import { ApiRequestError } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";

registerDomEnvironment({ url: "http://localhost:3000/" });

const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useTimerChange } = await import("@/components/use-timer-change");

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

afterAll(async () => {
  await unregisterDomEnvironment();
});

test("a timer reopened while it saves offers no second change and keeps the failure", async () => {
  const save = Promise.withResolvers<Result<void, ApiError>>();
  let saves = 0;
  /** A list's row: it stays while the timer's sheet closes and reopens. */
  const Row = () => {
    const [open, setOpen] = useState(true);
    const {
      act: change,
      busy,
      failure,
    } = useTimerChange({
      onChanged: () => undefined,
      onSignedOut: () => undefined,
    });
    return (
      <>
        <button
          id="sheet"
          onClick={() => {
            setOpen((shown) => !shown);
          }}
          type="button"
        />
        {open ? (
          <button
            disabled={busy}
            id="save"
            onClick={() => {
              change(async () => {
                saves += 1;
                return await save.promise;
              });
            }}
            type="button"
          >
            {failure === null ? "save" : "failed"}
          </button>
        ) : null}
      </>
    );
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(<Row />);
  });
  const button = (id: string) =>
    container.querySelector<HTMLButtonElement>(`#${id}`);
  const press = async (id: string) => {
    await act(async () => {
      button(id)?.click();
    });
  };

  await press("save");
  await press("sheet");
  await press("sheet");
  expect(button("save")?.disabled).toBe(true);
  await press("save");
  expect(saves).toBe(1);

  await press("sheet");
  await act(async () => {
    save.resolve(
      Result.err(new ApiRequestError({ message: "no", status: 500 })),
    );
    await save.promise;
  });
  await press("sheet");
  expect(button("save")?.textContent).toBe("failed");
  expect(button("save")?.disabled).toBe(false);
  await act(async () => {
    root.unmount();
  });
});
