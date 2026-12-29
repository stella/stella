import { useSyncExternalStore } from "react";

// The visual viewport is what a phone's keyboard leaves; unlike `dvh` it
// shrinks with the keyboard everywhere. Pinching must not count as less.
const subscribe = (listener: () => void) => {
  const target = window.visualViewport ?? window;
  target.addEventListener("resize", listener);
  return () => {
    target.removeEventListener("resize", listener);
  };
};

const read = () => {
  const visual = window.visualViewport;
  return Math.round(visual ? visual.height * visual.scale : window.innerHeight);
};

const readOnServer = () => 0;

/** What a phone's keyboard leaves of the screen, in px; 0 until it is known. */
export const useScreenHeight = () =>
  useSyncExternalStore(subscribe, read, readOnServer);
