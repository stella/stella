import type { PropsWithChildren } from "react";

import { useTranslations } from "use-intl";

import { legislationWindowEnd } from "@stll/api-contract/legislation-expression";
import { Button } from "@stll/ui/button";
import { ChevronDownIcon, Columns2Icon } from "@stll/ui/icons";
import {
  Popover,
  PopoverClose,
  PopoverPopup,
  PopoverTrigger,
} from "@stll/ui/popover";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { StatuteStatusDot } from "@/features/statutes/components/statute-validity-indicator";
import { StatuteVersionChanges } from "@/features/statutes/components/statute-version-changes";
import type { PublicStatuteVersion } from "@/features/statutes/queries/statutes";
import {
  ineligibleExpressionLabelKey,
  isComingVersion,
  isVersionInForce,
} from "@/features/statutes/statute-expression";
import {
  resolveStatuteDisplayStatus,
  STATUTE_STATUS_LABEL_KEYS,
  type StatuteDisplayStatus,
} from "@/features/statutes/statute-status";
import { useFormatter } from "@/i18n/formatting-context";
import { formatValidityDate } from "@/lib/statutes/statute-format";
import { useStatuteWindowFormat } from "@/lib/statutes/use-statute-window-format";

const ROW_LABELLED_STATUSES: ReadonlySet<StatuteDisplayStatus> = new Set([
  "repealed",
  "draft",
]);

type RowStatusLabelOptions = {
  displayStatus: StatuteDisplayStatus | null;
  inForce: boolean;
  label: (status: StatuteDisplayStatus) => string;
  status: string;
};

/**
 * The in-force row and statuses its position cannot imply; nothing else.
 * "In force" is `isVersionInForce`, not the status alone: an older
 * consolidation can keep `current` with an overlapping open-ended window.
 */
const rowStatusLabel = ({
  displayStatus,
  inForce,
  label,
  status,
}: RowStatusLabelOptions): string | null => {
  if (inForce) {
    return label("current");
  }
  if (displayStatus === null) {
    return status;
  }
  return ROW_LABELLED_STATUSES.has(displayStatus) ? label(displayStatus) : null;
};

/**
 * What names the version on a phone: the trigger itself, or the day picker
 * it stands beside, which leaves the trigger its chevron there.
 */
type StatuteVersionPhoneName = "trigger" | "day-picker";

type StatuteVersionListProps = {
  currentVersionId: string;
  /**
   * Sets another version beside the one on screen, named by the day its
   * window opened: the comparison's address spells it that way.
   */
  onCompare: (versionValidFrom: string) => void;
  onVersionChange: (documentId: string) => void;
  versions: readonly PublicStatuteVersion[];
};

type StatuteVersionMenuProps = StatuteVersionListProps & {
  phoneName: StatuteVersionPhoneName;
};

/**
 * Compact top-bar history for one legislative Work. Version selection lives
 * here so the document itself does not grow a second navigation control.
 */
export const StatuteVersionMenu = ({
  currentVersionId,
  onCompare,
  onVersionChange,
  phoneName,
  versions,
}: StatuteVersionMenuProps) => {
  const versionLabel = useStatuteVersionLabel();

  if (versions.length < 2) {
    return null;
  }

  const currentVersion = versions.find(
    (version) => version.id === currentVersionId,
  );
  if (currentVersion === undefined) {
    return null;
  }

  return (
    <StatuteVersionMenuPopover
      phoneName={phoneName}
      triggerLabel={versionLabel(currentVersion)}
    >
      <StatuteVersionList
        currentVersionId={currentVersionId}
        onCompare={onCompare}
        onVersionChange={onVersionChange}
        versions={versions}
      />
    </StatuteVersionMenuPopover>
  );
};

/**
 * How a version is named in the menu: its window, or the day a version not
 * yet in force takes effect.
 */
export const useStatuteVersionLabel = () => {
  const t = useTranslations();
  const format = useFormatter();
  const { versionRange } = useStatuteWindowFormat();
  return (version: PublicStatuteVersion): string => {
    const end = legislationWindowEnd(version);
    const futureDate =
      end.type === "open" && isComingVersion(version)
        ? formatValidityDate(version.versionValidFrom, format)
        : null;
    // An open end reads "until now", which a version not yet in force has
    // not reached: it is dated by the day it takes effect instead.
    return futureDate === null
      ? versionRange(version, {
          validFrom: version.versionValidFrom,
          end,
        })
      : t("lawHome.inForceFrom", { date: futureDate });
  };
};

type StatuteVersionMenuPopoverProps = PropsWithChildren<{
  onOpenChange?: (open: boolean) => void;
  phoneName: StatuteVersionPhoneName;
  triggerLabel: string;
}>;

/** The menu's trigger, named by the version on screen, and its popup. */
export const StatuteVersionMenuPopover = ({
  children,
  onOpenChange,
  phoneName,
  triggerLabel,
}: StatuteVersionMenuPopoverProps) => (
  <Popover {...(onOpenChange === undefined ? {} : { onOpenChange })}>
    <PopoverTrigger
      render={
        <Button size="sm" variant="ghost">
          <TruncatedText
            className={cn(
              "max-w-52 tabular-nums",
              phoneName === "day-picker" && "max-md:sr-only",
            )}
          >
            {triggerLabel}
          </TruncatedText>
          <ChevronDownIcon className="size-3.5" />
        </Button>
      }
    />
    <PopoverPopup
      align="end"
      className="w-[min(28rem,var(--available-width))]"
      padding="none"
      side="bottom"
    >
      {children}
    </PopoverPopup>
  </Popover>
);

/** Every version of the Work, one row each, newest first. */
export const StatuteVersionList = ({
  currentVersionId,
  onCompare,
  onVersionChange,
  versions,
}: StatuteVersionListProps) => {
  const t = useTranslations();
  const versionLabel = useStatuteVersionLabel();
  const rows = versions.map((version) => {
    const displayStatus = resolveStatuteDisplayStatus({
      end: legislationWindowEnd(version),
      status: version.status,
      statusDay: version.statusDay,
      validFrom: version.versionValidFrom,
    });
    return { displayStatus, version };
  });

  return (
    <ol className="relative py-1">
      <span
        aria-hidden="true"
        className="bg-border absolute inset-y-4 start-[1.15rem] w-px"
      />
      {rows.map(({ displayStatus, version }) => {
        const selected = version.id === currentVersionId;
        // A version that cannot apply is labelled for what it is, even
        // as the default of a Work with nothing else, and its dates are
        // never offered as a window to compare by.
        const ineligibleLabel = ineligibleExpressionLabelKey(version);
        const inForce = isVersionInForce(version);
        const compareFrom =
          selected || ineligibleLabel !== null
            ? null
            : version.versionValidFrom;
        // The dot's colour says future or past; only the version in
        // force, and a status the colour cannot tell apart, get a label.
        const rowLabel =
          ineligibleLabel === null
            ? rowStatusLabel({
                displayStatus,
                inForce,
                label: (key) => t(STATUTE_STATUS_LABEL_KEYS[key]),
                status: version.status,
              })
            : t(ineligibleLabel);

        return (
          <li className="relative" key={version.id}>
            <Button
              aria-current={selected ? "true" : undefined}
              className="group/plain flex w-full"
              disabled={selected}
              disabledReason={t("statutes.versionAlreadySelected")}
              onClick={() => onVersionChange(version.id)}
              variant="plain"
            >
              {/* The version in force stands taller; a row with a compare
                      action keeps its text clear of that button. The row is
                      drawn here, so the chosen version keeps full strength
                      while its button is disabled. */}
              <span
                className={cn(
                  "group-hover/plain:bg-muted grid min-w-0 flex-1 grid-cols-[auto_1fr] items-start gap-3 rounded-md px-4",
                  inForce ? "py-3" : "py-2",
                  selected && "bg-muted-subtle",
                  compareFrom !== null && "pe-12",
                )}
              >
                <span className="bg-popover relative z-10 mt-1 flex size-2 items-center justify-center">
                  <StatuteStatusDot
                    end={legislationWindowEnd(version)}
                    expression={version}
                    status={version.status}
                    statusDay={version.statusDay}
                    validFrom={version.versionValidFrom}
                  />
                </span>
                <span className="min-w-0">
                  <span
                    className={cn(
                      "block text-sm tabular-nums",
                      inForce && "font-semibold",
                      !inForce && !selected && "text-muted-foreground",
                    )}
                  >
                    {versionLabel(version)}
                  </span>
                  {rowLabel === null ? null : (
                    <span
                      className={cn(
                        "text-2xs mt-0.5 block font-medium",
                        inForce ? "text-success" : "text-muted-foreground",
                      )}
                    >
                      {rowLabel}
                    </span>
                  )}
                  {version.changes === null ? null : (
                    <StatuteVersionChanges
                      changes={version.changes}
                      className="mt-0.5"
                    />
                  )}
                </span>
              </span>
            </Button>
            {/* Opening a version replaces the text; this sets it beside
                    the one on screen instead. */}
            {compareFrom === null ? null : (
              <PopoverClose
                render={
                  <Button
                    aria-label={t("statutes.compareWithVersion", {
                      version: versionLabel(version),
                    })}
                    className="absolute end-2 top-1/2 -translate-y-1/2"
                    onClick={() => onCompare(compareFrom)}
                    size="icon-sm"
                    title={t("statutes.compareSideBySide")}
                    variant="ghost"
                  />
                }
              >
                <Columns2Icon className="size-3.5" />
              </PopoverClose>
            )}
          </li>
        );
      })}
    </ol>
  );
};
