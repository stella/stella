import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";

import type { SafeId } from "@stll/api-contract/safe-id";
import { Button } from "@stll/ui/button";
import { BrainIcon } from "@stll/ui/icons";
import { Popover, PopoverPopup, PopoverTrigger } from "@stll/ui/popover";
import { cn } from "@stll/ui/utils";

import {
  MemoryAttributionItem,
  memoryAttributionOptions,
} from "@/components/chat/chat-memory-attribution";
import { CHIP_ICON_CLASS } from "@/components/chip-scale";
import { InlinePill } from "@/components/inline-pill";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";

type MemoryCitationChipProps = {
  children: ReactNode;
  interactive: boolean;
  memoryId: SafeId<"aiMemory">;
};

/**
 * The words of an answer that rest on a saved memory. A chip only for a
 * memory the viewer can read now: the id is the model's text, so until the
 * read succeeds, or when it fails, the words stay plain.
 */
export const MemoryCitationChip = ({
  children,
  interactive,
  memoryId,
}: MemoryCitationChipProps) => {
  const user = useMaybeAuthenticatedUser();
  return user === null || user === undefined ? (
    <span>{children}</span>
  ) : (
    <ReadableMemoryChip
      interactive={interactive}
      memoryId={memoryId}
      userId={user.id}
    >
      {children}
    </ReadableMemoryChip>
  );
};

const ReadableMemoryChip = ({
  children,
  interactive,
  memoryId,
  userId,
}: MemoryCitationChipProps & { userId: string }) => {
  const memory = useQuery({
    ...memoryAttributionOptions(userId, memoryId),
    // One read per memory, shared by its chips; an edit elsewhere marks it stale.
    staleTime: Number.POSITIVE_INFINITY,
  });

  // An archived memory is out of use: nothing here could edit it.
  if (!memory.isSuccess || memory.data.status === "archived") {
    return <span>{children}</span>;
  }

  // The label is the answer's own words: it wraps with them, never cut.
  const pill = (
    <InlinePill
      className={cn(interactive && "hover:bg-accent/80")}
      leadingIcon={<BrainIcon className={CHIP_ICON_CLASS.text} />}
    >
      {children}
    </InlinePill>
  );
  if (!interactive) {
    return pill;
  }

  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            className="inline-flex max-w-full min-w-0 align-baseline"
            layout="wrap"
            variant="plain"
          />
        }
      >
        {pill}
      </PopoverTrigger>
      <PopoverPopup align="start" className="w-80">
        <MemoryAttributionItem reference={{ memoryId, role: "referenced" }} />
      </PopoverPopup>
    </Popover>
  );
};
