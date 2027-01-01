/**
 * One version in a document's history. It leads with what a reader came for:
 * the name somebody gave the version, or, without one, the words it changed.
 * Who saved it and when stand on one quiet line; everything else waits until
 * the version is open.
 */

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { HEADING_VARIANT_CLASS_NAMES } from "@stll/ui/heading";
import {
  reviewDiffSegmentKeys,
  ReviewDiffText,
} from "@stll/ui/review-diff-text";
import { Skeleton } from "@stll/ui/skeleton";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import type { VersionChange } from "@/components/versions/version-changes.logic";

/** What one look at the list shows; an open version shows every change. */
const CHANGES_AT_A_GLANCE = 2;
const CHANGE_LINES = 3;

export type VersionChangesView =
  /** A PDF, the first version, or a version nobody has scrolled to yet. */
  | { status: "none" }
  | { status: "loading" }
  | { status: "ready"; changes: readonly VersionChange[] }
  | { status: "failed" };

type VersionEntryProps = {
  /** The name somebody gave it; null for an ordinary save. */
  name: string | null;
  versionLabel: string;
  /** Who and when, already in the reader's language. */
  byline: string;
  isCurrent: boolean;
  isOpen: boolean;
  changes: VersionChangesView;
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
  name,
  versionLabel,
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
    <span className="flex min-w-0 flex-1 flex-col gap-1 px-3 py-2.5 text-start">
      {name !== null && (
        <span
          className={cn(
            HEADING_VARIANT_CLASS_NAMES.section,
            "text-foreground self-start wrap-anywhere",
          )}
          dir="auto"
        >
          {name}
        </span>
      )}
      <VersionChanges isOpen={isOpen} isLead={name === null} view={changes} />
      <span className="text-muted-foreground text-xs text-pretty">
        <BidiText as="span">{byline}</BidiText>
        {" · "}
        {versionLabel}
        {isCurrent && (
          <>
            {" · "}
            <span className="text-foreground font-medium">
              {t("fileDetail.current")}
            </span>
          </>
        )}
      </span>
    </span>
  );

  return (
    <li
      aria-current={isOpen ? "true" : undefined}
      className={cn(
        "group/version relative rounded-lg",
        isOpen
          ? "ring-2 ring-(--choice-border)"
          : "hover:bg-muted-subtle transition-colors",
      )}
      data-slot="version-entry"
      ref={ref}
    >
      <div className="flex items-start gap-1">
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
        <span
          className={cn(
            "shrink-0 pe-1.5 pt-2",
            !isOpen &&
              "opacity-0 transition-opacity group-focus-within/version:opacity-100 group-hover/version:opacity-100 has-aria-expanded:opacity-100 pointer-coarse:opacity-100",
          )}
        >
          {actions}
        </span>
      </div>
      {warning !== undefined && <div className="px-3 pb-2.5">{warning}</div>}
      {isOpen && details !== undefined && (
        <div className="flex flex-col gap-2 px-3 pb-3">{details}</div>
      )}
    </li>
  );
};

type VersionChangesProps = {
  /** The changes stand in for a name the version does not have. */
  isLead: boolean;
  isOpen: boolean;
  view: VersionChangesView;
};

const VersionChanges = ({ isLead, isOpen, view }: VersionChangesProps) => {
  const t = useTranslations();
  switch (view.status) {
    case "none":
      return null;
    case "loading":
      return <Skeleton className="h-5 w-4/5" />;
    case "failed":
      return (
        <span className="text-muted-foreground text-sm">
          {t("fileDetail.changesUnavailable")}
        </span>
      );
    case "ready": {
      if (view.changes.length === 0) {
        return (
          <span className="text-muted-foreground text-sm">
            {t("clauses.noChanges")}
          </span>
        );
      }
      const shown = isOpen
        ? view.changes
        : view.changes.slice(0, CHANGES_AT_A_GLANCE);
      const hidden = view.changes.length - shown.length;
      const keys = reviewDiffSegmentKeys(
        shown.map((change) => ({
          type: "equal" as const,
          text: change.segments.map(({ text }) => text).join(""),
        })),
      );
      return (
        <span
          className={cn(
            "flex flex-col gap-1 text-sm leading-6",
            isLead ? "text-foreground" : "text-foreground-strong-muted",
          )}
        >
          {shown.map(({ heading, segments }, index) => (
            <span className="flex flex-col" key={keys[index]}>
              {heading !== null && heading !== shown[index - 1]?.heading && (
                <span
                  className={cn(
                    HEADING_VARIANT_CLASS_NAMES.label,
                    "text-foreground self-start wrap-anywhere",
                  )}
                  dir="auto"
                >
                  {heading}
                </span>
              )}
              {isOpen ? (
                <span className="self-start wrap-anywhere" dir="auto">
                  <ReviewDiffText segments={segments} />
                </span>
              ) : (
                <TruncatedText
                  className="self-start wrap-anywhere"
                  dir="auto"
                  hint={false}
                  lines={CHANGE_LINES}
                >
                  <ReviewDiffText segments={segments} />
                </TruncatedText>
              )}
            </span>
          ))}
          {hidden > 0 && (
            <span className="text-muted-foreground text-xs">
              {t("fileDetail.moreChanges", { count: hidden })}
            </span>
          )}
        </span>
      );
    }
    default:
      view satisfies never;
      return panic("Unhandled changes view");
  }
};
