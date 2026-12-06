import { describe, expect, test } from "bun:test";

import { keyboardOverlap } from "./keyboard-overlap.logic";

// An iPad in landscape: a 1366 x 1024 point screen, a 398 point keyboard.
const SCREEN_HEIGHT = 1024;
const KEYBOARD_HEIGHT = 398;

describe("how far the keyboard covers the message box's view", () => {
  test("full screen: by the keyboard's height below the header", () => {
    expect(
      keyboardOverlap({
        keyboardTop: SCREEN_HEIGHT - KEYBOARD_HEIGHT,
        viewBottom: SCREEN_HEIGHT,
        windowHeight: SCREEN_HEIGHT,
      }),
    ).toBe(KEYBOARD_HEIGHT);
  });

  test("a window ending 200 points above the screen's bottom: by the overlap alone", () => {
    // The window spans screen y 100 to 824; the keyboard's top, at screen y
    // 626, is at y 526 in the window's coordinates.
    const windowTop = 100;
    const windowHeight = 724;
    expect(
      keyboardOverlap({
        keyboardTop: SCREEN_HEIGHT - KEYBOARD_HEIGHT - windowTop,
        viewBottom: windowHeight,
        windowHeight,
      }),
    ).toBe(198);
  });

  test("a window above the keyboard: not at all", () => {
    expect(
      keyboardOverlap({
        keyboardTop: 700,
        viewBottom: 600,
        windowHeight: 600,
      }),
    ).toBe(0);
  });

  test("a view ending above the window's bottom: by its own overlap", () => {
    // The view stops 34 points short of the window's bottom, above the home
    // indicator, so the keyboard covers 34 points less of it.
    expect(
      keyboardOverlap({
        keyboardTop: SCREEN_HEIGHT - KEYBOARD_HEIGHT,
        viewBottom: SCREEN_HEIGHT - 34,
        windowHeight: SCREEN_HEIGHT,
      }),
    ).toBe(KEYBOARD_HEIGHT - 34);
  });

  test("a view reaching below the window: only to the window's bottom", () => {
    expect(
      keyboardOverlap({
        keyboardTop: 500,
        viewBottom: 900,
        windowHeight: 724,
      }),
    ).toBe(224);
  });
});
