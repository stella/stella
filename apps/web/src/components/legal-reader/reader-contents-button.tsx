import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { ListTreeIcon } from "@stll/ui/icons";
import type { OutlineRailTrigger } from "@stll/ui/outline-rail";
import { TruncatedText } from "@stll/ui/truncated-text";

import { ChromeHeaderContents } from "@/lib/chrome-header-actions";

/**
 * Opens the reader's contents list from the top row. Where the row says it is
 * short of room (`data-contents="icon"`), the icon stands for the word, which
 * is still laid out: it names the button and tells how much room it needs.
 */
export const ReaderContentsButton = (trigger: OutlineRailTrigger) => {
  const t = useTranslations();
  return (
    <ChromeHeaderContents>
      <Button
        {...trigger}
        className="relative"
        data-pressed={trigger["aria-expanded"] === true ? "" : undefined}
        data-slot="reader-contents-button"
        size="sm"
        variant="ghost"
      >
        <ListTreeIcon
          aria-hidden="true"
          className="hidden size-4 group-data-[contents=icon]/reader-contents:block"
        />
        <TruncatedText className="group-data-[contents=icon]/reader-contents:absolute group-data-[contents=icon]/reader-contents:inset-0 group-data-[contents=icon]/reader-contents:opacity-0">
          {t("statutes.outline")}
        </TruncatedText>
      </Button>
    </ChromeHeaderContents>
  );
};
