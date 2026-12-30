import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

// React DOM decides at import time whether it can render portals (the toast
// viewport is one), so the DOM exists before anything that loads it.
GlobalRegistrator.register();
const previousActEnvironment: unknown = Reflect.get(
  globalThis,
  "IS_REACT_ACT_ENVIRONMENT",
);
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
globalThis.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};
const { act, StrictMode } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ToastProvider, stellaToast } = await import("./toast");
const { Dialog, DialogPopup, DialogTitle } = await import("./dialog");
const { useMountEffect } = await import("../effects/effects");
type Root = ReturnType<typeof createRoot>;

afterAll(async () => {
  if (previousActEnvironment === undefined) {
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  } else {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", previousActEnvironment);
  }
  await unregisterDomEnvironment();
});

const mounted: Root[] = [];

afterEach(async () => {
  await act(async () => {
    stellaToast.dismiss();
    for (const root of mounted.splice(0)) {
      root.unmount();
    }
  });
  document.body.innerHTML = "";
});

const mount = async (page: ReactNode = null) => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mounted.push(root);
  await act(async () => {
    root.render(
      <StrictMode>
        <ToastProvider closeLabel="Close notification">{page}</ToastProvider>
      </StrictMode>,
    );
  });
};

// Base UI renders an added toast on its next tick.
const settle = async () => {
  await act(async () => {
    for (let i = 0; i < 4; i += 1) {
      await Promise.resolve();
    }
  });
};

// A closed toast leaves the screen once its exit transition ends; until then
// it is marked as ending. Either way it is no longer an open toast.
const openToastTitles = () =>
  [...document.querySelectorAll('[data-slot="toast-title"]')]
    .filter((title) => title.closest("[data-ending-style]") === null)
    .map((title) => title.textContent);

const actionButton = (label: string) => {
  const button = [
    ...document.querySelectorAll<HTMLButtonElement>(
      '[data-slot="toast-action"]',
    ),
  ].find((node) => node.textContent === label);
  if (button === undefined) {
    throw new Error(`Expected a toast action labelled ${label}`);
  }
  return button;
};

// First in this file: the toasts are kept until the first provider listens.
test("toasts raised before the provider listens are shown once, as they were left", async () => {
  stellaToast.info("Before all were closed");
  stellaToast.dismiss();
  for (let index = 0; index < 40; index += 1) {
    stellaToast.info("Older than what is kept", { id: `older-${index}` });
  }
  for (let index = 20; index < 40; index += 1) {
    stellaToast.close(`older-${index}`);
  }
  stellaToast.success("Taken back", { id: "taken-back" });
  stellaToast.close("taken-back");
  stellaToast.loading("Saving", { id: "job", timeout: 0 });
  stellaToast.update("job", { title: "Saved", type: "success" });
  let raised = false;
  const FirstPage = () => {
    useMountEffect(() => {
      if (!raised) {
        raised = true;
        stellaToast.error("Connection refused", { timeout: 0 });
      }
    });
    return null;
  };
  await mount(<FirstPage />);
  await settle();
  expect(openToastTitles().toSorted()).toEqual(["Connection refused", "Saved"]);

  await act(async () => {
    stellaToast.dismiss();
  });
  await settle();
  await mount();
  await settle();
  expect(openToastTitles()).toEqual([]);
});

test("using a toast's action runs it once and closes that toast only", async () => {
  await mount();
  let undone = 0;
  await act(async () => {
    stellaToast.success("Task completed", {
      action: {
        label: "Undo",
        onClick: () => {
          undone += 1;
        },
      },
    });
    stellaToast.info("Another notice");
  });
  await settle();
  expect(openToastTitles().toSorted()).toEqual(
    ["Another notice", "Task completed"].toSorted(),
  );

  const undo = actionButton("Undo");
  expect(undo.nextElementSibling?.matches('[data-slot="toast-close"]')).toBe(
    true,
  );
  await act(async () => {
    undo.click();
    undo.click();
  });
  await settle();

  expect(undone).toBe(1);
  expect(openToastTitles()).toEqual(["Another notice"]);
});

test("an action added by an update closes the toast it was added to", async () => {
  await mount();
  let retried = 0;
  let toastId = "";
  await act(async () => {
    toastId = stellaToast.error("Upload failed", { timeout: 0 });
  });
  await settle();
  await act(async () => {
    stellaToast.update(toastId, {
      action: {
        label: "Retry",
        onClick: () => {
          retried += 1;
        },
      },
    });
  });
  await settle();

  const retry = actionButton("Retry");
  await act(async () => {
    retry.click();
    retry.click();
  });
  await settle();

  expect(retried).toBe(1);
  expect(openToastTitles()).toEqual([]);
});

test("a toast that reports the action's result stays open, runs the action once and takes the result", async () => {
  await mount();
  let cancelled = 0;
  let toastId = "";
  await act(async () => {
    toastId = stellaToast.loading("Uploading", {
      action: {
        label: "Cancel",
        onClick: () => {
          cancelled += 1;
        },
        resultReportedInToast: true,
      },
    });
  });
  await settle();

  const cancel = actionButton("Cancel");
  await act(async () => {
    cancel.click();
    cancel.click();
  });
  await settle();

  expect(cancelled).toBe(1);
  expect(openToastTitles()).toEqual(["Uploading"]);

  await act(async () => {
    stellaToast.update(toastId, {
      action: undefined,
      title: "Upload cancelled",
      type: "info",
    });
  });
  await settle();

  expect(openToastTitles()).toEqual(["Upload cancelled"]);
  expect(document.querySelector('[data-slot="toast-action"]')).toBeNull();
});

test("the action of a toast that is closing does nothing", async () => {
  await mount();
  let undone = 0;
  let toastId = "";
  await act(async () => {
    toastId = stellaToast.success("Matter moved", {
      action: {
        label: "Undo",
        onClick: () => {
          undone += 1;
        },
      },
    });
  });
  await settle();

  const undo = actionButton("Undo");
  act(() => {
    stellaToast.close(toastId);
  });
  expect(undo.isConnected).toBe(true);
  expect(undo.closest("[data-ending-style]")).not.toBeNull();
  expect(undo.disabled).toBe(true);
  await act(async () => {
    undo.click();
  });
  await settle();

  expect(undone).toBe(0);
});

test("raising a toast again under its id with no action clears the action", async () => {
  await mount();
  await act(async () => {
    stellaToast.warning("Signed out", {
      id: "session",
      action: { label: "Sign in" },
    });
  });
  await settle();
  expect(actionButton("Sign in")).toBeDefined();

  await act(async () => {
    stellaToast.info("Signed in again", { id: "session", action: undefined });
  });
  await settle();

  expect(openToastTitles()).toEqual(["Signed in again"]);
  expect(document.querySelector('[data-slot="toast-action"]')).toBeNull();
});

test("notices stand at the top while a dialog is open, and at the bottom again after", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mounted.push(root);
  const show = async (dialog: "open" | "closed") => {
    await act(async () => {
      root.render(
        <ToastProvider closeLabel="Close notification">
          <Dialog open={dialog === "open"}>
            <DialogPopup>
              <DialogTitle>Rename</DialogTitle>
            </DialogPopup>
          </Dialog>
        </ToastProvider>,
      );
    });
    await settle();
  };
  const position = () =>
    document.querySelector<HTMLElement>('[data-slot="toast-viewport"]')
      ?.dataset["position"];
  const room = () =>
    document.documentElement.style.getPropertyValue("--stella-notice-room");

  await show("closed");
  await act(async () => {
    stellaToast.error("Not saved", { timeout: 0 });
  });
  await settle();
  expect(position()).toBe("bottom-right");
  expect(room()).toBe("");

  await show("open");
  expect(position()).toBe("top-right");
  expect(room()).not.toBe("");

  await show("closed");
  expect(position()).toBe("bottom-right");
  expect(room()).toBe("");
});

const alternativeButton = () =>
  document.querySelector<HTMLButtonElement>('[data-slot="toast-alternative"]');

test("an action below the text keeps focus when another choice arrives", async () => {
  await mount();
  const used: string[] = [];
  const first = {
    label: "First",
    onClick: () => {
      used.push("first");
    },
  };
  await act(async () => {
    stellaToast.add({
      id: "more-choices",
      title: "Choose",
      data: { actionPlacement: "below" },
      action: first,
    });
  });
  await settle();
  const button = actionButton("First");
  button.focus();
  expect(document.activeElement).toBe(button);
  await act(async () => {
    stellaToast.update("more-choices", {
      action: {
        ...first,
        alternative: {
          label: "Second",
          onClick: () => {
            used.push("second");
          },
        },
      },
    });
  });
  await settle();
  expect(alternativeButton()?.textContent).toBe("Second");
  expect(actionButton("First")).toBe(button);
  expect(document.activeElement).toBe(button);
  await act(async () => {
    button.click();
  });
  expect(used).toEqual(["first"]);
});

test("either of a toast's two answers uses up both", async () => {
  await mount();
  const used: string[] = [];
  await act(async () => {
    stellaToast.add({
      id: "two-answers",
      title: "Choose",
      timeout: 0,
      action: {
        label: "First",
        onClick: () => {
          used.push("first");
        },
        alternative: {
          label: "Second",
          onClick: () => {
            used.push("second");
          },
        },
        resultReportedInToast: true,
      },
    });
  });
  await settle();
  const second = alternativeButton();
  expect(second?.textContent).toBe("Second");
  await act(async () => {
    second?.click();
    actionButton("First").click();
    second?.click();
  });
  expect(used).toEqual(["second"]);
});

test("a toast raised again without a second answer drops it", async () => {
  await mount();
  const raise = (alternative: boolean) =>
    stellaToast.add({
      id: "two-answers",
      title: "Choose",
      timeout: 0,
      action: {
        label: "First",
        ...(alternative
          ? { alternative: { label: "Second", onClick: () => undefined } }
          : {}),
      },
    });
  await act(async () => {
    raise(true);
  });
  await settle();
  expect(alternativeButton()).not.toBeNull();
  await act(async () => {
    raise(false);
  });
  await settle();
  expect(alternativeButton()).toBeNull();
  expect(actionButton("First")).toBeDefined();
});
