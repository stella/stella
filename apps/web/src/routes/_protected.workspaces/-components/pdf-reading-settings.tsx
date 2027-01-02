import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { MinusIcon, PlusIcon } from "@stll/ui/icons";
import { Popover, PopoverPopup, PopoverTrigger } from "@stll/ui/popover";

import { ReaderTextSizeGlyph } from "@/components/legal-reader/reader-text-size.pending";
import {
  largestStep,
  readingFaces,
  readingSize,
  readingThemes,
  smallestStep,
} from "@/components/pdf/reading-style";
import type { ReadingStyle } from "@/components/pdf/reading-style";
import { useFormatter } from "@/i18n/formatting-context";

export type ReadingSettingsProps = {
  value: ReadingStyle;
  setValue: (style: ReadingStyle) => void;
};

export const ReadingSettings = ({ value, setValue }: ReadingSettingsProps) => {
  const t = useTranslations();

  const label = t("workspaces.pdf.reader.readingSettings");

  return (
    <Popover>
      <PopoverTrigger
        render={<Button aria-label={label} size="icon-xs" variant="ghost" />}
        tooltip={label}
      >
        <ReaderTextSizeGlyph />
      </PopoverTrigger>
      <PopoverPopup aria-label={label} padding="md">
        <div className="flex flex-col gap-2">
          <TextSizeSettingsRow value={value} setValue={setValue} />
          <div className="grid grid-cols-2 gap-1">
            {readingFaces.map(({ id: face, label: choice }) => (
              <Button
                key={face}
                size="sm"

                variant={face === value.face ? "secondary" : "ghost"}
                aria-pressed={face === value.face}
                onClick={() => setValue({ ...value, face })}
              >
                {t(choice)}
              </Button>
            ))}
          </div>
          <div
            role="group"
            aria-label={t("appearance.theme")}
            className="grid grid-cols-2 gap-1"
          >
            {readingThemes.map(({ id: theme, label: choice }) => (
              <Button
                key={theme}
                size="sm"
                variant={theme === value.theme ? "secondary" : "ghost"}
                aria-pressed={theme === value.theme}
                onClick={() => setValue({ ...value, theme })}
              >
                {t(choice)}
              </Button>
            ))}
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
};

const TextSizeSettingsRow = ({ value, setValue }: ReadingSettingsProps) => {
  const format = useFormatter();
  const t = useTranslations();
  const size = format.number(readingSize(value.step));
  return (
    <div
      role="group"
      aria-label={t("legalReader.textSize")}
      className="flex items-center justify-between gap-2"
    >
      <span className="text-sm">{t("legalReader.textSize")}</span>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={t("workspaces.pdf.reader.smallerText")}
        disabled={value.step === smallestStep}
        disabledReason={t("common.minZoomReached")}
        onClick={() => setValue({ ...value, step: value.step - 1 })}
      >
        <MinusIcon className="size-4" />
      </Button>
      <Button
        size="sm"
        variant="ghost"
        aria-label={`${size} · ${t("common.resetZoom")}`}
        onClick={() => setValue({ ...value, step: 0 })}
      >
        <span aria-live="polite" className="tabular-nums">
          {size}
        </span>
      </Button>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={t("workspaces.pdf.reader.largerText")}
        disabled={value.step === largestStep}
        disabledReason={t("common.maxZoomReached")}
        onClick={() => setValue({ ...value, step: value.step + 1 })}
      >
        <PlusIcon className="size-4" />
      </Button>
    </div>
  );
};
