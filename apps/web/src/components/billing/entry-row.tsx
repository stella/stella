import type { ReactNode } from "react";
import { Fragment, useId } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { EntityActions, EntityActionsButton } from "@stll/ui/entity-actions";
import type { EntityAction } from "@stll/ui/entity-actions";
import { PlusIcon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import {
  EntryDayShell,
  entryRowClass,
  EntryRowContent,
} from "@/components/billing/entry-row.pending";
import type {
  EntryRowContentProps,
  EntryRowFrame,
} from "@/components/billing/entry-row.pending";
import { plainDateEpoch } from "@/components/billing/format-plain-date";
import { timeEntryActionLabel } from "@/components/billing/time-entry-copy.logic";
import { useFormatter } from "@/i18n/formatting-context";

type EntryRowProps = Omit<EntryRowContentProps, "details" | "menu"> & {
  /** What the row's "…" and its right-click offer. */
  actions: readonly EntityAction[];
  /** Why none of the actions can run now. */
  busyReason?: string | undefined;
  /** Only what sets this row apart. A name in it keeps its own direction, so
   *  it cannot turn the line around. */
  details: readonly string[];
  frame: EntryRowFrame;
  /** The entry in plain text, to tell its "…" from the other rows'. */
  name: string;
};

/** A recorded piece of work and what can be done with it. */
export const EntryRow = ({
  actions,
  busyReason,
  details,
  frame,
  name,
  ...content
}: EntryRowProps) => {
  const t = useTranslations("common");
  return (
    <EntityActions
      actions={actions}
      disabledReason={busyReason}
      label={timeEntryActionLabel(t("actions"), name)}
      render={<li className={cn(entryRowClass(frame))} />}
    >
      <EntryRowContent
        {...content}
        details={
          details.length > 0
            ? details.map((detail, index) => (
                <Fragment key={detail}>
                  {index > 0 && " · "}
                  <bdi>{detail}</bdi>
                </Fragment>
              ))
            : undefined
        }
        menu={<EntityActionsButton />}
      />
    </EntityActions>
  );
};

const ENTRY_DAY = {
  weekday: "long",
  day: "numeric",
  month: "long",
  timeZone: "UTC",
} as const satisfies Intl.DateTimeFormatOptions;

type EntryDayProps = {
  /** Adds an entry to the day; null where the day takes none. */
  add: { label: (day: string) => string; onSelect: () => void } | null;
  children: ReactNode;
  /** YYYY-MM-DD. */
  date: string;
  total: ReactNode;
};

export const EntryDay = ({ add, children, date, total }: EntryDayProps) => {
  const headingId = useId();
  const format = useFormatter();
  const day = format.dateTime(plainDateEpoch(date), ENTRY_DAY);
  return (
    <EntryDayShell
      add={
        add !== null && (
          <Button
            aria-label={add.label(day)}
            onClick={add.onSelect}
            size="icon-xs"
            tooltip={add.label(day)}
            variant="muted"
          >
            <PlusIcon />
          </Button>
        )
      }
      day={day}
      headingId={headingId}
      figure={total}
    >
      {children}
    </EntryDayShell>
  );
};
