import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isPageEscape } from "@/components/page-escape";

GlobalRegistrator.register();

afterEach(() => {
  document.body.replaceChildren();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

const addDialog = (slot: string, state: "data-open" | "data-closed") => {
  const dialog = document.createElement("div");
  dialog.dataset["slot"] = slot;
  dialog.setAttribute(state, "");
  document.body.append(dialog);
  return dialog;
};

test("Escape is the page's while no dialog is open", () => {
  addDialog("dialog-popup", "data-closed");
  expect(isPageEscape({ key: "Escape" })).toBe(true);
  expect(isPageEscape({ key: "Enter" })).toBe(false);
});

test.each(["dialog-popup", "alert-dialog-popup", "sheet-popup"])(
  "an open %s takes Escape, except from a surface inside it",
  (slot) => {
    const surface = document.createElement("section");
    addDialog(slot, "data-open").append(surface);
    expect(isPageEscape({ key: "Escape" })).toBe(false);
    expect(isPageEscape({ key: "Escape" }, surface)).toBe(true);
    addDialog("alert-dialog-popup", "data-open");
    expect(isPageEscape({ key: "Escape" }, surface)).toBe(false);
  },
);
