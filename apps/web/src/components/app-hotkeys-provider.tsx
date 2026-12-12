import type { PropsWithChildren } from "react";

import { HotkeysProvider } from "@tanstack/react-hotkeys";

import { TooltipProvider } from "@stll/ui/tooltip";

const HOTKEY_DEFAULT_OPTIONS = {
  hotkey: { conflictBehavior: "allow" },
} as const;

export const AppHotkeysProvider = ({ children }: PropsWithChildren) => (
  <HotkeysProvider defaultOptions={HOTKEY_DEFAULT_OPTIONS}>
    <TooltipProvider>{children}</TooltipProvider>
  </HotkeysProvider>
);
