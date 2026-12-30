import { useState } from "react";
import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";

import type { SafeId } from "@stll/api-contract/safe-id";
import { BrainIcon } from "@stll/ui/icons";
import { Popover, PopoverPopup } from "@stll/ui/popover";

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
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const { isSuccess } = useQuery(memoryAttributionOptions(userId, memoryId));

  if (!isSuccess) {
    return <span>{children}</span>;
  }

  return (
    <>
      <InlinePill
        leadingIcon={<BrainIcon className={CHIP_ICON_CLASS.text} />}
        onActivate={
          interactive ? (event) => setAnchor(event.currentTarget) : undefined
        }
        truncate
      >
        {children}
      </InlinePill>
      <Popover
        onOpenChange={(open) => {
          if (!open) {
            setAnchor(null);
          }
        }}
        open={anchor !== null}
      >
        <PopoverPopup align="start" anchor={anchor} className="w-80">
          <MemoryAttributionItem reference={{ memoryId, role: "referenced" }} />
        </PopoverPopup>
      </Popover>
    </>
  );
};
