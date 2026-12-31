import { useTranslations } from "use-intl";

import { legislationWindowEnd } from "@stll/api-contract/legislation-expression";
import type {
  LegislationExpressionEligibility,
  LegislationInconsistentVersion,
  LegislationWindowDispositionBasis,
} from "@stll/api-contract/legislation-expression";

import { ineligibleExpressionLabelKey } from "@/features/statutes/statute-expression";
import { useStatuteWindowFormat } from "@/lib/statutes/use-statute-window-format";

type StatedWindow = LegislationExpressionEligibility & {
  versionValidFrom: string | null;
  versionValidTo: string | null;
  claimCutoff: string | null;
  windowDispositionBasis: LegislationWindowDispositionBasis | null;
};

/** The dates a publisher stated for a version, never read as a period in force. */
const StatedWindowText = ({ versionValidFrom, ...version }: StatedWindow) => {
  const t = useTranslations();
  const { versionRange } = useStatuteWindowFormat();

  return t("statutes.statedWindow", {
    range: versionRange(version, {
      validFrom: versionValidFrom,
      end: legislationWindowEnd(version),
    }),
  });
};

const NOTICE_CLASS =
  "bg-muted/60 text-foreground mx-auto w-full max-w-prose rounded-md px-4 py-3 text-sm";

/**
 * Shown over a version that cannot apply: what it is, and the dates its
 * publisher stated, so the wording below is never read as the text in force
 * on those dates. A promulgated text says what it leaves out instead of an
 * open window, which would read as a period in force; the start of its window
 * is not given as its publication day, which a source need not state.
 */
export const StatuteIneligibleVersionNotice = ({
  version,
}: {
  version: StatedWindow;
}) => {
  const t = useTranslations();
  const label = ineligibleExpressionLabelKey(version);
  if (label === null) {
    return null;
  }

  return (
    <div className={NOTICE_CLASS} role="note">
      <p className="font-medium">{t(label)}</p>
      {version.expressionKind === "promulgated" && (
        <p className="text-muted-foreground mt-0.5 text-pretty">
          {t("statutes.expression.promulgatedNotice")}
        </p>
      )}
      {(version.windowDisposition !== "effective" ||
        legislationWindowEnd(version).type !== "open") && (
        <p className="text-muted-foreground mt-0.5 text-xs tabular-nums">
          <StatedWindowText
            claimCutoff={version.claimCutoff}
            expressionKind={version.expressionKind}
            versionValidFrom={version.versionValidFrom}
            versionValidTo={version.versionValidTo}
            windowDisposition={version.windowDisposition}
            windowDispositionBasis={version.windowDispositionBasis}
          />
        </p>
      )}
    </div>
  );
};

/**
 * Shown for a day the publisher's own inconsistent dates leave without an
 * in-force reading: the reason, and the versions responsible with the dates
 * their publisher stated.
 */
export const StatuteWindowGapNotice = ({
  versions,
}: {
  versions: readonly LegislationInconsistentVersion[];
}) => {
  const t = useTranslations();

  return (
    <div className={NOTICE_CLASS} role="note">
      <p className="font-medium">{t("statutes.publisherWindowInconsistent")}</p>
      <ul className="text-muted-foreground mt-1 flex flex-col gap-0.5 text-xs tabular-nums">
        {versions.map((version) => (
          <li key={version.id}>
            <StatedWindowText
              claimCutoff={version.claimCutoff}
              expressionKind="consolidation"
              versionValidFrom={version.versionValidFrom}
              versionValidTo={version.versionValidTo}
              windowDisposition="invalid-window"
              windowDispositionBasis={version.basis}
            />
          </li>
        ))}
      </ul>
    </div>
  );
};
