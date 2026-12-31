import type { ReactNode } from "react";

import { ScrollArea } from "@stll/ui/scroll-area";

import { DOCKED_COMPOSER_CLEARANCE } from "@/components/ai-suggestions/composer-geometry";

/** Scroll the file within the viewer so its composer shares the document inset. */
export const SkillFileScroll = ({ children }: { children: ReactNode }) => (
  <ScrollArea axis="vertical" className="h-auto flex-1">
    <div className="flex min-h-full flex-col" {...DOCKED_COMPOSER_CLEARANCE}>
      {children}
    </div>
  </ScrollArea>
);
