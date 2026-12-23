import { afterEach, expect, mock, test } from "bun:test";

import { flutedGlassImageUrl } from "@stll/ui/fluted-glass-artwork";

import {
  cleanupPageGradients,
  initializePageGradients,
} from "./animated-gradient";

const originalDocument = Object.getOwnPropertyDescriptor(
  globalThis,
  "document",
);
const originalNavigator = Object.getOwnPropertyDescriptor(
  globalThis,
  "navigator",
);
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const originalIntersectionObserver = Object.getOwnPropertyDescriptor(
  globalThis,
  "IntersectionObserver",
);

const restoreGlobal = (
  property: "document" | "IntersectionObserver" | "navigator" | "window",
  descriptor: PropertyDescriptor | undefined,
) => {
  if (descriptor === undefined) {
    Reflect.deleteProperty(globalThis, property);
    return;
  }

  Object.defineProperty(globalThis, property, descriptor);
};

afterEach(() => {
  cleanupPageGradients();
  restoreGlobal("document", originalDocument);
  restoreGlobal("navigator", originalNavigator);
  restoreGlobal("window", originalWindow);
  restoreGlobal("IntersectionObserver", originalIntersectionObserver);
});

test("iOS animates the glass as one image, only while it is on view", () => {
  const cancel = mock(() => undefined);
  const pause = mock(() => undefined);
  const play = mock(() => undefined);
  const animate = mock((keyframes: unknown, options: unknown) => ({
    cancel,
    keyframes,
    options,
    pause,
    play,
  }));
  const image = {
    alt: "",
    animate,
    setAttribute: mock(() => undefined),
    src: "",
    style: {},
  };
  const renderedChildren: unknown[] = [];
  const container = {
    dataset: { animatedGradient: "" },
    id: "hero-glass",
    isConnected: true,
    replaceChildren: (...children: unknown[]) => {
      renderedChildren.push(...children);
    },
  };
  const visibilityDisconnect = mock(() => undefined);
  let report: (isIntersecting: boolean) => void = () => undefined;

  Object.defineProperty(globalThis, "IntersectionObserver", {
    configurable: true,
    value: class {
      disconnect = visibilityDisconnect;
      private readonly callback: (
        entries: { isIntersecting: boolean; target: Element }[],
      ) => void;

      constructor(
        callback: (
          entries: { isIntersecting: boolean; target: Element }[],
        ) => void,
      ) {
        this.callback = callback;
      }

      observe(target: Element) {
        report = (isIntersecting) => {
          this.callback([{ isIntersecting, target }]);
        };
      }
    },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      maxTouchPoints: 5,
      platform: "iPhone",
      userAgent: "iPhone",
    },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      matchMedia: () => ({ matches: false }),
    },
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      createElement: () => image,
      querySelector: (selector: string) =>
        selector === "#hero-glass" ? container : null,
    },
  });

  initializePageGradients();

  expect(renderedChildren).toEqual([image]);
  expect(image.src).toBe(flutedGlassImageUrl());
  expect(image.style).toMatchObject({ opacity: "0.38" });
  expect(animate).toHaveBeenCalledTimes(1);
  expect(pause).toHaveBeenCalledTimes(1);
  expect(play).toHaveBeenCalledTimes(0);

  report(true);
  expect(play).toHaveBeenCalledTimes(1);

  report(false);
  expect(pause).toHaveBeenCalledTimes(2);
  expect(animate.mock.calls.at(0)?.at(0)).toEqual({
    opacity: ["0.365", "0.38", "0.353", "0.38", "0.365"],
    transform: [
      "translate3d(-2%, -3%, 0) scale3d(1.11, 1.05, 1) rotate(-0.6deg)",
      "translate3d(2%, 1%, 0) scale3d(1.04, 1.12, 1) rotate(0.4deg)",
      "translate3d(-1%, 3%, 0) scale3d(1.13, 1.06, 1) rotate(-0.2deg)",
      "translate3d(3%, -2%, 0) scale3d(1.06, 1.13, 1) rotate(0.5deg)",
      "translate3d(-2%, -3%, 0) scale3d(1.11, 1.05, 1) rotate(-0.6deg)",
    ],
  });

  cleanupPageGradients();
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(visibilityDisconnect).toHaveBeenCalledTimes(1);
});
