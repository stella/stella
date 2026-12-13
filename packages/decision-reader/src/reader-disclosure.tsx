import { useRef, useState } from "react";
import type { ReactNode } from "react";

import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { useExternalSyncEffect } from "@stll/ui/effects";

export const ReaderDisclosure = ({
  children,
  label,
  landingAnchorId,
}: {
  children: ReactNode;
  label: string;
  landingAnchorId?: string | undefined;
}) => {
  const [open, setOpen] = useState(landingAnchorId !== undefined);
  const panel = useRef<HTMLDivElement>(null);
  // Programmatic landings need the same reveal as native fragment navigation.
  useExternalSyncEffect(() => {
    if (
      landingAnchorId !== undefined &&
      panel.current?.hasAttribute("hidden")
    ) {
      panel.current.dispatchEvent(new Event("beforematch"));
    }
  }, [landingAnchorId]);
  return (
    <Collapsible
      className="reader-apparatus"
      open={open}
      onOpenChange={setOpen}
    >
      <div
        className="reader-chrome reader-apparatus-label"
        data-reader-chrome=""
      >
        <CollapsibleTrigger render={<Button size="inline" variant="muted" />}>
          {label}
        </CollapsibleTrigger>
      </div>
      <CollapsiblePanel ref={panel}>{children}</CollapsiblePanel>
    </Collapsible>
  );
};
