import { useState } from "react";

import { useTranslations } from "use-intl";

import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { Button } from "@stll/ui/button";
import { RefreshCcwIcon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import { useHydrated } from "@/hooks/use-hydrated";
import {
  BROWSER_UPDATE_HELP,
  detectedBrowser,
  GENERAL_BROWSER_HELP,
  minimumVersions,
} from "@/lib/browser-support/browser-update";
import type { BrowserUpdateScope } from "@/lib/browser-support/browser-update";

type BrowserUpdateNoticeProps = {
  /** The app's floor, or the PDF viewer's. */
  readonly scope: BrowserUpdateScope;
  /** The missing APIs, for support; shown folded. */
  readonly missing?: readonly string[] | undefined;
  readonly className?: string;
};

const NOTHING_MISSING: readonly string[] = [];

/**
 * Says that the browser is too old for the app (or for its PDF viewer), why,
 * and how to fix it: the minimum versions, the vendor's update help, another
 * browser, then reload. It says what the boot gate's update page says
 * (apps/web/scripts/browser-gate.ts), for what is found only after boot.
 */
export const BrowserUpdateNotice = ({
  scope,
  missing = NOTHING_MISSING,
  className,
}: BrowserUpdateNoticeProps) => {
  const t = useTranslations("browserUpdate");
  const [detailsOpen, setDetailsOpen] = useState(false);
  // What the boot gate read from the user agent: display only, and only
  // after hydration, since the server cannot know it.
  const hydrated = useHydrated();
  const browser = hydrated ? detectedBrowser() : undefined;
  const help = browser === undefined ? GENERAL_BROWSER_HELP : [browser.id];
  const pdf = scope === "pdf";
  let title = pdf ? t("pdfTitle") : t("title");
  if (browser !== undefined) {
    title = pdf
      ? t("pdfTitleNamed", { browser: browser.label })
      : t("titleNamed", { browser: browser.label });
  }

  return (
    <div
      className={cn(
        "flex w-full max-w-md flex-col items-start gap-3 px-4 py-6 text-start text-sm",
        className,
      )}
      role="status"
    >
      <p className="text-foreground text-base font-medium text-balance">
        {title}
      </p>
      <p className="text-muted-foreground text-pretty">
        {pdf ? t("pdfReason") : t("reason")}
      </p>
      <p className="text-foreground text-pretty tabular-nums">
        {t("minimums", minimumVersions(scope))}
      </p>
      <ul className="flex flex-col gap-1">
        {help.map((id) => {
          const entry = BROWSER_UPDATE_HELP[id];
          return (
            <li key={id}>
              <a
                className="text-foreground underline underline-offset-2"
                href={sanitizeHref(entry.href)}
                rel="noopener noreferrer"
                target="_blank"
              >
                {t(entry.message, { browser: entry.name })}
              </a>
            </li>
          );
        })}
      </ul>
      <p className="text-muted-foreground text-pretty">{t("otherBrowser")}</p>
      <p className="text-muted-foreground text-pretty">{t("afterUpdate")}</p>
      <Button
        onClick={() => {
          window.location.reload();
        }}
        size="sm"
        variant="outline"
      >
        <RefreshCcwIcon />
        {t("reload")}
      </Button>
      {missing.length > 0 && (
        <div>
          <Button
            aria-expanded={detailsOpen}
            onClick={() => {
              setDetailsOpen((open) => !open);
            }}
            size="xs"
            variant="muted"
          >
            {t("details")}
          </Button>
          {detailsOpen && (
            <p className="text-muted-foreground pt-1 text-xs">
              {t("missingFeatures", { features: missing.join(", ") })}
            </p>
          )}
        </div>
      )}
    </div>
  );
};
