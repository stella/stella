import { useId } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { MinusIcon, PlusIcon } from "@stll/ui/icons";
import { Popover, PopoverPopup, PopoverTrigger } from "@stll/ui/popover";

import { ReaderTextSizeGlyph } from "@/components/legal-reader/reader-text-size.pending";
import { useWebReaderTextScale } from "@/components/legal-reader/use-web-reader-text-scale";
import { useFormatter } from "@/i18n/formatting-context";

/**
 * The full-page readers' text settings, one button in the page's top row.
 * The menu reads and writes the member's saved text size itself, so it never
 * has to stand inside the reader it resizes. The side panel keeps the
 * floating triad: its header has no room for another button.
 */
export const ReaderTextMenu = () => {
  const t = useTranslations();
  const format = useFormatter();
  const labelId = useId();
  const textScale = useWebReaderTextScale();
  const size = format.number(textScale.level, {
    maximumFractionDigits: 0,
    style: "percent",
  });

  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            aria-label={t("legalReader.textSize")}
            size="icon-sm"
            variant="ghost"
          />
        }
        tooltip={t("legalReader.textSize")}
      >
        <ReaderTextSizeGlyph />
      </PopoverTrigger>
      <PopoverPopup align="end" aria-labelledby={labelId} padding="md">
        <div
          aria-labelledby={labelId}
          className="flex items-center gap-1"
          role="group"
        >
          <span className="pe-6 text-sm" id={labelId}>
            {t("legalReader.textSize")}
          </span>
          <Button
            aria-label={t("common.zoomOut")}
            disabled={textScale.atMin}
            disabledReason={t("common.minZoomReached")}
            onClick={() => textScale.zoom("out")}
            size="icon-sm"
            variant="ghost"
          >
            <MinusIcon className="size-4" />
          </Button>
          {/* The current size is also the way back to the usual one. */}
          <Button
            aria-label={`${size} · ${t("common.resetZoom")}`}
            className="w-14"
            disabled={textScale.level === 1}
            disabledReason={t("common.defaultZoomReached")}
            onClick={textScale.reset}
            size="sm"
            variant="ghost"
          >
            <span className="tabular-nums">{size}</span>
          </Button>
          <span aria-live="polite" className="sr-only">
            {size}
          </span>
          <Button
            aria-label={t("common.zoomIn")}
            disabled={textScale.atMax}
            disabledReason={t("common.maxZoomReached")}
            onClick={() => textScale.zoom("in")}
            size="icon-sm"
            variant="ghost"
          >
            <PlusIcon className="size-4" />
          </Button>
        </div>
      </PopoverPopup>
    </Popover>
  );
};
