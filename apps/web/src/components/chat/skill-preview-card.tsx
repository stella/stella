import { useId, useRef, useState } from "react";
import type { ReactElement } from "react";

import { BidiText } from "@stll/ui/bidi-text";
import {
  PreviewCard,
  PreviewCardPopup,
  PreviewCardTrigger,
} from "@stll/ui/preview-card";
import type { PreviewCardPrimitive } from "@stll/ui/preview-card";
import type { SkillIconName } from "@stll/ui/skill-icon";
import { SkillMark } from "@stll/ui/skill-mark";
import { TruncatedText } from "@stll/ui/truncated-text";

import type { SkillLastChange } from "@/components/chat-editor-slash-items";
import { SkillAuthorByline } from "@/components/chat/skill-author";
import { useLibraryRecentUsageLabel } from "@/features/knowledge/views/library-usage-mark";
import type { LibraryUsage } from "@/lib/knowledge/intelligence-library.logic";

/** Long enough that moving past a row does not flash its preview card. */
const PREVIEW_OPEN_DELAY_MS = 400;
const PREVIEW_CLOSE_DELAY_MS = 0;

export type SkillPreviewCardProps = {
  children: ReactElement;
  description: string;
  icon: SkillIconName;
  lastChange: SkillLastChange;
  name: string;
  usage: LibraryUsage | undefined;
};

/**
 * Hover and focus preview card for a suggested skill row. Keeps the row itself
 * as the interactive trigger without wrapping it in an anchor or nested
 * control, and stays out of the way on touch taps.
 */
export const SkillPreviewCard = ({
  children,
  description,
  icon,
  lastChange,
  name,
  usage,
}: SkillPreviewCardProps) => {
  const [open, setOpen] = useState(false);
  const actionsRef = useRef<PreviewCardPrimitive.Root.Actions | null>(null);
  const suppressHoverRef = useRef(false);
  const suppressFocusRef = useRef(false);
  const popupId = useId();
  const formatRecentUsageLabel = useLibraryRecentUsageLabel();

  const trimmedDescription = description.trim();
  const hasAuthor = lastChange.type !== "unknown";
  const hasUsage = usage !== undefined && usage.uses > 0;
  const usageLabel = hasUsage ? formatRecentUsageLabel(usage) : null;
  const showFooter = hasAuthor || hasUsage;

  const handleOpenChange: NonNullable<
    PreviewCardPrimitive.Root.Props["onOpenChange"]
  > = (nextOpen, eventDetails) => {
    if (
      nextOpen &&
      ((eventDetails.reason === "trigger-hover" && suppressHoverRef.current) ||
        (eventDetails.reason === "trigger-focus" && suppressFocusRef.current))
    ) {
      eventDetails.cancel();
      return;
    }
    setOpen(nextOpen);
  };

  const handleActivate = () => {
    suppressHoverRef.current = true;
    suppressFocusRef.current = true;
    actionsRef.current?.close();
    setOpen(false);
  };

  return (
    <PreviewCard
      actionsRef={actionsRef}
      onOpenChange={handleOpenChange}
      open={open}
    >
      <PreviewCardTrigger
        aria-describedby={open ? popupId : undefined}
        closeDelay={PREVIEW_CLOSE_DELAY_MS}
        delay={PREVIEW_OPEN_DELAY_MS}
        onBlur={() => {
          suppressFocusRef.current = false;
        }}
        onClick={handleActivate}
        onMouseLeave={() => {
          suppressHoverRef.current = false;
        }}
        render={children}
      />
      <PreviewCardPopup
        align="start"
        className="max-h-72 w-80 max-w-[calc(100dvw-2rem)] overflow-hidden text-start"
        data-slot="skill-preview-card"
        id={popupId}
        sideOffset={8}
      >
        <div className="flex min-w-0 flex-1 flex-col gap-2.5">
          <div className="flex min-w-0 items-start gap-2.5">
            <SkillMark className="mt-0.5" icon={icon} size={20} />
            <TruncatedText
              className="text-foreground flex-1 text-sm leading-snug font-medium text-balance"
              hint={false}
              lines={2}
              render={<BidiText as="div" />}
            >
              {name}
            </TruncatedText>
          </div>
          {trimmedDescription.length > 0 ? (
            <TruncatedText
              className="text-muted-foreground text-xs leading-relaxed text-pretty"
              data-slot="skill-preview-card-description"
              hint={false}
              lines={4}
              render={<BidiText as="p" />}
            >
              {trimmedDescription}
            </TruncatedText>
          ) : null}
          {showFooter ? (
            <div
              className="border-border/60 text-muted-foreground flex min-w-0 flex-col gap-1.5 border-t pt-2 text-xs"
              data-slot="skill-preview-card-footer"
            >
              {hasAuthor ? <SkillAuthorByline author={lastChange} /> : null}
              {usageLabel !== null ? (
                <p
                  className="text-muted-foreground text-xs leading-snug text-pretty"
                  data-slot="skill-preview-card-usage"
                >
                  {usageLabel}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      </PreviewCardPopup>
    </PreviewCard>
  );
};
