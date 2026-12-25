import { useState } from "react";

import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";

import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import type {
  HiddenTextFinding,
  HiddenTextFindings,
} from "@/lib/workspaces/queries/hidden-text";

/** Why the page does not show the text, total over the reasons the API names. */
const REASON_KEYS = {
  notDrawn: "workspaces.pdf.hiddenText.reasons.notDrawn",
  noContrast: "workspaces.pdf.hiddenText.reasons.noContrast",
  clipped: "workspaces.pdf.hiddenText.reasons.clipped",
  covered: "workspaces.pdf.hiddenText.reasons.covered",
  layerOff: "workspaces.pdf.hiddenText.reasons.layerOff",
  outsidePage: "workspaces.pdf.hiddenText.reasons.outsidePage",
  tooSmall: "workspaces.pdf.hiddenText.reasons.tooSmall",
} as const satisfies Record<HiddenTextFinding["reason"], TranslationKey>;

const FINDINGS_PER_STEP = 20;

type HiddenTextFindingsListProps = {
  findings: HiddenTextFindings;
  /** Opens the finding's page; absent where no viewer shows the file. */
  onShowOnPage?: ((finding: HiddenTextFinding) => void) | undefined;
};

/**
 * The hidden passages as plain text: the words come from the file, so nothing
 * in them is a link, markup or an instruction here.
 */
export const HiddenTextFindingsList = ({
  findings: { hidden, hiddenTotal },
  onShowOnPage,
}: HiddenTextFindingsListProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const [limit, setLimit] = useState(FINDINGS_PER_STEP);
  const unlisted = hiddenTotal - hidden.length;

  return (
    <div className="space-y-3">
      <ul className="space-y-3">
        {hidden.slice(0, limit).map((finding, index) => (
          // The list of one check never reorders, and two passages may be equal.
          <li
            className="text-sm"
            key={`${String(finding.pageNumber)}:${String(index)}`}
          >
            <BidiText
              as="div"
              className="text-foreground wrap-anywhere whitespace-pre-wrap"
            >
              {finding.text}
            </BidiText>
            <div className="text-muted-foreground flex flex-wrap items-center gap-x-2 text-xs">
              {onShowOnPage === undefined ? (
                <span>
                  {t("common.page", {
                    page: format.number(finding.pageNumber),
                  })}
                </span>
              ) : (
                <Button
                  className="-mx-2"
                  onClick={() => onShowOnPage(finding)}
                  size="xs"
                  variant="link"
                >
                  {t("common.page", {
                    page: format.number(finding.pageNumber),
                  })}
                </Button>
              )}
              <span>{t(REASON_KEYS[finding.reason])}</span>
            </div>
          </li>
        ))}
      </ul>
      {limit < hidden.length ? (
        <Button
          onClick={() => setLimit((current) => current + FINDINGS_PER_STEP)}
          size="xs"
          variant="ghost"
        >
          {t("common.showMore")}
        </Button>
      ) : null}
      {limit >= hidden.length && unlisted > 0 ? (
        <p className="text-muted-foreground text-xs">
          {t("workspaces.pdf.hiddenText.unlisted", { count: unlisted })}
        </p>
      ) : null}
    </div>
  );
};
