import { useTranslations } from "use-intl";

import { ReaderAiLabel } from "@stll/decision-reader/reader-ai-label";
import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ChevronRightIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";

import { useReaderSection } from "@/components/legal-reader/reader-section-provider";
import { ChromeHeaderSection } from "@/lib/chrome-header-actions";

/**
 * The section being read, beside the document's title in the top row: where
 * a reader shows it when no notes column stands beside the text. A narrow row
 * keeps the designation ("§ 2910") and drops the heading after it.
 */
export const HeaderCurrentSection = () => {
  const t = useTranslations();
  const { current, jumpBack } = useReaderSection();

  return (
    <ChromeHeaderSection>
      {current !== null && (
        <>
          <DirectionalIcon
            aria-hidden="true"
            className="text-muted-foreground size-3.5 shrink-0"
            icon={ChevronRightIcon}
          />
          <Button
            className="min-w-0 shrink"
            data-slot="header-current-section"
            onClick={jumpBack}
            size="xs"
            tooltip={t("caseLaw.analysis.backToSection")}
            variant="ghost"
          >
            <TruncatedText>
              <bdi>{current.label}</bdi>
              {current.title !== undefined && (
                <bdi className="text-muted-foreground font-normal @max-lg/law-crumbs:hidden">
                  {` ${current.title}`}
                </bdi>
              )}
            </TruncatedText>
          </Button>
          {current.ai !== undefined && (
            <span className="text-2xs shrink-0">
              <ReaderAiLabel context="caseLaw" label={current.ai.label} />
            </span>
          )}
        </>
      )}
      {/* Still announced when the row has no room to show the section. */}
      <span aria-live="polite" className="visible sr-only">
        {current?.label}
        {current?.ai !== undefined && ` (${current.ai.label})`}
      </span>
    </ChromeHeaderSection>
  );
};
