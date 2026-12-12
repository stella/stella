import type { PropsWithChildren } from "react";

import { HotkeysProvider } from "@tanstack/react-hotkeys";

const HOTKEY_DEFAULT_OPTIONS = {
  hotkey: { conflictBehavior: "allow" },
} as const;

export const AppHotkeysProvider = ({ children }: PropsWithChildren) => (
  <HotkeysProvider defaultOptions={HOTKEY_DEFAULT_OPTIONS}>
    {children}
  </HotkeysProvider>
);
