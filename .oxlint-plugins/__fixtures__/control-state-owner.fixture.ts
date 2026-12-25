// Passive regression fixture for `control-state-owner/control-state-owner`.
//
// `oxlint-disable-next-line` directives suppress cases the rule MUST flag; if
// the rule regresses the directive goes unused and
// `--report-unused-disable-directives-severity=error` fails CI. Lines without a
// directive cover the allow-list and must keep passing.

import { expect } from "bun:test";

declare const isDisabledControl: (control: HTMLElement) => boolean;

// --- Flagged: one form of "off" taken for both ---
export const readsOneForm = (control: HTMLElement) => {
  // oxlint-disable-next-line control-state-owner/control-state-owner
  expect(control.hasAttribute("disabled")).toBe(false);
  // oxlint-disable-next-line control-state-owner/control-state-owner
  expect(control.getAttribute("aria-disabled")).toBeNull();
  // oxlint-disable-next-line control-state-owner/control-state-owner
  expect(control.getAttribute("aria-disabled")).not.toBe("true");
  // oxlint-disable-next-line control-state-owner/control-state-owner
  return control.getAttribute("aria-disabled") !== "true";
};

// --- Allowed: the owner, "off" itself, and the native form by its name ---
export const readsBoth = (control: HTMLElement) => {
  // expect-clean: control-state-owner/control-state-owner
  expect(isDisabledControl(control)).toBe(false);
  expect(control.getAttribute("aria-disabled")).toBe("true");
  expect(control.matches(":disabled")).toBe(false);
};
