/**
 * One version in a document's history: a container with its own head (number,
 * name, who and when), and inside it the clauses it changed. A negotiation
 * round holds hundreds of edits, so the closed version says how many clauses
 * moved and which ones matter first; the open one lists them all.
 */

import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { HEADING_VARIANT_CLASS_NAMES } from "@stll/ui/heading";
import { cn } from "@stll/ui/utils";

import { VersionChangesView } from "@/components/versions/version-changes-view";
import type { VersionChangesState } from "@/components/versions/version-changes-view";

type VersionEntryProps = {
  versionNumber: number;
  /** The name somebody gave it; null for an ordinary save. */
  name: string | null;
  /** Who and when, already in the reader's language. */
  byline: string;
  isCurrent: boolean;
  isOpen: boolean;
  changes: VersionChangesState;
  /** Lines that must stay in sight, such as an unresolved change. */
  warning?: React.ReactNode;
  /** Shown only while the version is open. */
  details?: React.ReactNode;
  /** The "…" button. */
  actions: React.ReactNode;
  /** A version without a file cannot be opened. */
  onOpen: (() => void) | null;
  ref: React.Ref<HTMLLIElement>;
};

export const VersionEntry = ({
  versionNumber,
  name,
  byline,
  isCurrent,
  isOpen,
  changes,
  warning,
  details,
  actions,
  onOpen,
  ref,
}: VersionEntryProps) => {
  const t = useTranslations();
  const head = (
    <span className="flex min-w-0 flex-1 items-baseline gap-3 px-4 py-3 text-start">
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span
          className={cn(
            HEADING_VARIANT_CLASS_NAMES.section,
            "text-foreground self-start wrap-anywhere",
          )}
          dir="auto"
        >
          {name ?? t("common.versionLabel", { version: String(versionNumber) })}
        </span>
        <span className="text-muted-foreground text-xs text-pretty">
          <BidiText as="span">{byline}</BidiText>
          {name !== null && (
            <>
              {" · "}
              {t("common.versionLabel", { version: String(versionNumber) })}
            </>
          )}
        </span>
      </span>
      {isCurrent && (
        <span className="text-muted-foreground shrink-0 text-xs">
          {t("fileDetail.current")}
        </span>
      )}
    </span>
  );
  return (
    <li
      aria-current={isOpen ? "true" : undefined}
      className={cn(
        "group/version bg-card scroll-mt-3 rounded-lg border",
        isOpen && "ring-2 ring-(--choice-border)",
      )}
      data-slot="version-entry"
      ref={ref}
    >
      <div className="flex items-start">
        {onOpen === null ? (
          <div className="flex min-w-0 flex-1">{head}</div>
        ) : (
          <Button
            className="flex min-w-0 flex-1"
            layout="wrap"
            onClick={onOpen}
            variant="plain"
          >
            {head}
          </Button>
        )}
        <span className="shrink-0 pe-2 pt-2.5">{actions}</span>
      </div>
      {warning !== undefined && <div className="px-4 pb-3">{warning}</div>}
      {isOpen && details !== undefined && (
        <div className="flex flex-col gap-3 px-4 pb-3">{details}</div>
      )}
      <VersionChangesView isOpen={isOpen} onOpen={onOpen} view={changes} />
    </li>
  );
};
