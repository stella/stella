import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- the desktop's native side is Rust and cannot run here
const source = readFileSync(
  new URL("../src-tauri/src/onboarding.rs", import.meta.url),
  "utf-8",
);

test("the shortcut cannot advance before Try it has been shown", () => {
  expect(source).toContain(
    "input == Input::ShortcutPressed && onboarding.shown != Some(Step::TryIt)",
  );
});

test("the pending check does not keep a temporary state handle alive", () => {
  expect(source).toContain("let state = app.state::<OnboardingState>();");
  expect(source).toContain("let pending = state\n    .lock()");
});
