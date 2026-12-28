import { useId } from "react";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import type { ReaderCopyMode } from "@stll/api-contract/legal-reader-annotations";
import { Button } from "@stll/ui/button";
import { CopyFromMenuIcon } from "@stll/ui/icons";
import { SplitButton } from "@stll/ui/split-button";

import { CopyControlFeedback } from "@/components/copy-control";
import type { CopyControlState } from "@/components/copy-control";

/** The button whose press copies, inside its `[data-copy-trigger]`. */
export const COPY_TRIGGER_SELECTOR = "[data-copy-trigger] button";
/** The chevron that opens the formats, beside it. */
export const COPY_MENU_TRIGGER_SELECTOR =
  "[data-copy-trigger] button[aria-expanded]";

type CopySplitButtonProps = {
  control: CopyControlState;
  /** The choices of the surface; a press on Copy takes the first one. */
  modes: readonly [ReaderCopyMode, ...ReaderCopyMode[]];
  onCopy: (mode: ReaderCopyMode) => void;
  menu: ReactNode;
  /** The menu's id, where it is portalled out of the surface. */
  menuId?: string | undefined;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  /** Who runs the menu: a popover, or the surface itself. */
  surface: "hosted" | "popover";
};

/**
 * Copy of a quoted passage: a press copies in the first format, and the
 * chevron, where there is another one, opens them all.
 */
export const CopySplitButton = ({
  control,
  menu,
  menuId,
  modes,
  onCopy,
  onOpenChange,
  open,
  surface,
}: CopySplitButtonProps) => {
  const t = useTranslations();
  const descriptionId = useId();
  const label = t("common.copy");
  const [first] = modes;
  const format = t(`legalReader.copyMenu.${first}`);
  const tooltip = control.copied ? t("common.copied") : format;
  // The word stays, so the bar holds still and the chevron stands beside it;
  // the glyph turns into a check, and Copied is announced.
  const face = (
    <>
      <CopyControlFeedback control={control} icon={CopyFromMenuIcon} iconOnly />
      {label}
    </>
  );
  return (
    <div aria-owns={menuId} className="inline-flex" data-copy-trigger="">
      {modes.length === 1 ? (
        <Button
          aria-describedby={descriptionId}
          aria-label={label}
          onClick={() => onCopy(first)}
          size="sm"
          tooltip={tooltip}
          variant="ghost"
        >
          {face}
        </Button>
      ) : (
        <SplitButton
          variant="ghost"
          menu={menu}
          menuLabel={t("legalReader.copyFormats")}
          onOpenChange={onOpenChange}
          onPrimaryClick={() => onCopy(first)}
          open={open}
          primaryContent="text"
          primaryDescriptionId={descriptionId}
          primaryLabel={label}
          primaryTooltip={tooltip}
          surface={surface}
        >
          {face}
        </SplitButton>
      )}
      {/* The name stays Copy; the description says in which format. */}
      <span className="sr-only" id={descriptionId}>
        {format}
      </span>
    </div>
  );
};
