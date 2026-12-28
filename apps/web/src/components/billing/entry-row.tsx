import type { ReactNode } from "react";
import { Fragment, useId, useState } from "react";

import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button, ButtonTextRun } from "@stll/ui/button";
import { useLayoutMeasurement } from "@stll/ui/effects-dom";
import { EntityActions, EntityActionsButton } from "@stll/ui/entity-actions";
import type { EntityAction } from "@stll/ui/entity-actions";
import { PlusIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";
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

type EntryRowProps = Omit<
  EntryRowContentProps,
  "details" | "menu" | "title"
> & {
  /** What the row's "…" and its right-click offer. */
  actions: readonly EntityAction[];
  /** Why none of the actions can run now. */
  busyReason?: string | undefined;
  /** Only what sets this row apart. A name in it keeps its own direction, so
   *  it cannot turn the line around. */
  details: readonly string[];
  frame: EntryRowFrame;
  /** How many lines the words take until the row is pressed. */
  lines: 2 | 3;
  /** What was done, or what the money went on. It also tells the row's "…"
   *  from the others'. */
  title: string;
};

/**
 * A recorded piece of work and what can be done with it. Words cut to fit are
 * shown whole in their place by a press anywhere on the row, or by the
 * keyboard on the words themselves.
 */
export const EntryRow = ({
  actions,
  busyReason,
  details,
  frame,
  lines,
  title,
  ...content
}: EntryRowProps) => {
  const t = useTranslations("common");
  const [words, setWords] = useState<HTMLElement | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  // Only cut words can say that they are cut.
  const isCut = useLayoutMeasurement(
    isOpen ? null : words,
    ({ clientHeight, scrollHeight }) => scrollHeight > clientHeight + 1,
    [title, lines],
    false,
  );
  const canOpen = isOpen || isCut;
  return (
    <EntityActions
      actions={actions}
      disabledReason={busyReason}
      label={timeEntryActionLabel(t("actions"), title)}
      render={
        <li className={cn(entryRowClass(frame), canOpen && "relative")} />
      }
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
        title={
          <TruncatedText
            hint={false}
            lines={isOpen ? "none" : lines}
            ref={setWords}
            render={<BidiText as="p" />}
          >
            {canOpen ? (
              <ButtonTextRun
                aria-expanded={isOpen}
                // The whole row answers, under its own controls.
                className="after:absolute after:inset-0"
                onClick={() => setIsOpen((open) => !open)}
                variant="plain"
              >
                {/* Above that area, so the words can be marked and copied. */}
                <span className="relative z-1">{title}</span>
              </ButtonTextRun>
            ) : (
              title
            )}
          </TruncatedText>
        }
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
