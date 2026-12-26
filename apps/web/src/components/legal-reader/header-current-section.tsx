import { useTranslations } from "use-intl";

import { nameWithAuthor } from "@stll/ui/attributed-name";
import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ChevronRightIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";

import { ReaderSectionName } from "@/components/legal-reader/reader-section-name";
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
          <ReaderSectionName
            ai={current.ai}
            control={(content) => (
              <Button
                className="min-w-0 shrink"
                data-slot="header-current-section"
                onClick={jumpBack}
                size="xs"
                tooltip={t("caseLaw.analysis.backToSection")}
                variant="ghost"
              >
                {content}
              </Button>
            )}
          >
            <TruncatedText>
              <bdi>{current.label}</bdi>
              {current.title !== undefined && (
                <bdi className="text-muted-foreground font-normal @max-lg/law-crumbs:hidden">
                  {` ${current.title}`}
                </bdi>
              )}
            </TruncatedText>
          </ReaderSectionName>
        </>
      )}
      {/* Still announced when the row has no room to show the section. */}
      <span aria-live="polite" className="visible sr-only">
        {current !== null && nameWithAuthor(current.label, current.ai)}
      </span>
    </ChromeHeaderSection>
  );
};
