import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";
import { runInThisContext } from "node:vm";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/law/cases" });

const { EARLY_CLICK_SCRIPT, replayEarlyClick } =
  await import("@/boot/early-click-replay");

const installEarlyClickScript = () => {
  globalThis.__stellaBooted = undefined;
  globalThis.__stellaEarlyClick = undefined;
  runInThisContext(EARLY_CLICK_SCRIPT);
};

const makeVisible = (element: HTMLElement) => {
  Object.defineProperty(element, "getClientRects", {
    configurable: true,
    value: () => [{ width: 100, height: 32 }],
  });
};

const dispatchTrustedClick = (target: Element) => {
  const event = new MouseEvent("click", {
    bubbles: true,
    cancelable: true,
    button: 0,
  });
  Object.defineProperty(event, "isTrusted", { value: true });
  target.dispatchEvent(event);
};

const flushAnimationFrames = async () => {
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      resolve();
    });
  });
};

afterEach(() => {
  globalThis.__stellaEarlyClick?.release();
  globalThis.__stellaEarlyClick = undefined;
  globalThis.__stellaBooted = undefined;
  document.body.innerHTML = "";
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

test("replays a single early click on a button with aria-expanded or aria-haspopup", async () => {
  installEarlyClickScript();
  const button = document.createElement("button");
  button.type = "button";
  button.setAttribute("aria-expanded", "false");
  makeVisible(button);
  document.body.append(button);

  let clicks = 0;
  dispatchTrustedClick(button);

  // Hydrated handler attaches after the early click.
  button.addEventListener("click", () => {
    clicks += 1;
    button.setAttribute("aria-expanded", "true");
  });

  replayEarlyClick();
  await flushAnimationFrames();

  expect(clicks).toBe(1);
  expect(button.getAttribute("aria-expanded")).toBe("true");
});

test("keeps only the last disclosure click before hydration", async () => {
  installEarlyClickScript();
  const first = document.createElement("button");
  first.type = "button";
  first.setAttribute("aria-haspopup", "dialog");
  makeVisible(first);
  const second = document.createElement("button");
  second.type = "button";
  second.setAttribute("aria-expanded", "false");
  makeVisible(second);
  document.body.append(first, second);

  dispatchTrustedClick(first);
  dispatchTrustedClick(second);

  let firstClicks = 0;
  let secondClicks = 0;
  first.addEventListener("click", () => {
    firstClicks += 1;
  });
  second.addEventListener("click", () => {
    secondClicks += 1;
  });

  replayEarlyClick();
  await flushAnimationFrames();

  expect(firstClicks).toBe(0);
  expect(secondClicks).toBe(1);
});

test("never replays a write or submit button without aria-haspopup or aria-expanded", async () => {
  installEarlyClickScript();
  const form = document.createElement("form");
  const submitButton = document.createElement("button");
  submitButton.type = "submit";
  submitButton.setAttribute("aria-haspopup", "dialog");
  makeVisible(submitButton);
  form.append(submitButton);

  const writeButton = document.createElement("button");
  writeButton.type = "button";
  writeButton.textContent = "Delete";
  makeVisible(writeButton);
  document.body.append(form, writeButton);

  let submitClicks = 0;
  let writeClicks = 0;

  dispatchTrustedClick(submitButton);
  submitButton.addEventListener("click", () => {
    submitClicks += 1;
  });
  replayEarlyClick();
  await flushAnimationFrames();
  expect(submitClicks).toBe(0);

  installEarlyClickScript();
  dispatchTrustedClick(writeButton);
  writeButton.addEventListener("click", () => {
    writeClicks += 1;
  });
  replayEarlyClick();
  await flushAnimationFrames();
  expect(writeClicks).toBe(0);
});

test("does not fire a second action when the click already worked or React replayed it", async () => {
  installEarlyClickScript();
  const button = document.createElement("button");
  button.type = "button";
  button.setAttribute("aria-expanded", "false");
  makeVisible(button);
  document.body.append(button);

  dispatchTrustedClick(button);

  let clicks = 0;
  button.addEventListener("click", () => {
    clicks += 1;
    button.setAttribute("aria-expanded", "true");
  });

  replayEarlyClick();
  // Simulate React's own selective-hydration replay firing before the frame.
  button.click();
  await flushAnimationFrames();

  expect(clicks).toBe(1);
  expect(button.getAttribute("aria-expanded")).toBe("true");
});

test("does not replay when the user clicks elsewhere before hydration", async () => {
  installEarlyClickScript();
  const disclosure = document.createElement("button");
  disclosure.type = "button";
  disclosure.setAttribute("aria-expanded", "false");
  makeVisible(disclosure);
  const bodyText = document.createElement("p");
  document.body.append(disclosure, bodyText);

  dispatchTrustedClick(disclosure);
  dispatchTrustedClick(bodyText);

  let clicks = 0;
  disclosure.addEventListener("click", () => {
    clicks += 1;
  });

  replayEarlyClick();
  await flushAnimationFrames();
  expect(clicks).toBe(0);
});

test("does not replay when the user leaves before hydration", async () => {
  installEarlyClickScript();
  const disclosure = document.createElement("button");
  disclosure.type = "button";
  disclosure.setAttribute("aria-expanded", "false");
  makeVisible(disclosure);
  document.body.append(disclosure);

  dispatchTrustedClick(disclosure);
  globalThis.dispatchEvent(new Event("pagehide"));

  let clicks = 0;
  disclosure.addEventListener("click", () => {
    clicks += 1;
  });

  replayEarlyClick();
  await flushAnimationFrames();
  expect(clicks).toBe(0);
});
