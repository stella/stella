import type { PropsWithChildren, ReactNode } from "react";

import { useSearch } from "@tanstack/react-router";

import { ComposerFrame } from "@stll/ui/composer-frame";
import {
  COMPOSER_PICKER_TRIGGER_CLASS,
  COMPOSER_STATUS_ROW_CLASS,
} from "@stll/ui/composer-tokens";
import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { Heading } from "@stll/ui/heading";
import { ChevronRightIcon, SearchIcon } from "@stll/ui/icons";
import { LandingRowsPending } from "@stll/ui/landing-shell";
import { ScrollArea } from "@stll/ui/scroll-area";
import { cn } from "@stll/ui/utils";

import { usePendingCache } from "@/components/pending-cache";
import { PendingText } from "@/components/pending-text";
import { publicCaseLawCountryFromParam } from "@/features/case-law/case-law-jurisdiction";
import { cachedLawHistoryExists } from "@/lib/law-search-history/law-history-cache.logic";
import { framePendingView } from "@/routes/-pending-view.logic";
import { statuteCountryOf } from "@/routes/law/-law-home/jurisdictions.logic";

/** The top courts column heading's label; the loaded page makes it a link. */
export const LawHomeTopCourtsLabel = () => (
  <PendingText barClassName="w-20" id="lawHome.topCourts" />
);

/** The signals column heading's label; a link where statutes exist. */
export const LawHomeSignalsLabel = () => (
  <PendingText barClassName="w-16" id="statutes.title" />
);

type LawHomeColumn = {
  /** The column's name, a link where the rows are the start of a longer list. */
  heading: ReactNode;
  /** The column's own controls, at the end of the heading's line. */
  actions?: ReactNode;
  rows: ReactNode;
};

/**
 * One column of the page. All three share this heading over a rule, so what
 * names a list never reads as one of its rows.
 */
export const LawHomeColumnSection = ({
  actions,
  heading,
  rows,
}: LawHomeColumn) => (
  <section className="flex min-w-0 flex-col">
    <div className="mb-2 flex min-h-10 items-center justify-between gap-2 border-b pb-1">
      <Heading level={2} variant="section" className="min-w-0">
        {heading}
      </Heading>
      {actions !== undefined && (
        <div className="flex shrink-0 items-center gap-1">{actions}</div>
      )}
    </div>
    {rows}
  </section>
);

/** A column heading's words with the chevron that says it opens the list. */
export const LawHomeHeadingLinkLabel = ({ children }: PropsWithChildren) => (
  <span className="inline-flex items-center gap-1">
    {children}
    <DirectionalIcon
      icon={ChevronRightIcon}
      className="text-muted-foreground size-4 shrink-0"
    />
  </span>
);

type LawHomeShellProps = {
  /** The pending phase: the layout stands in for the page. */
  placeholder?: boolean | undefined;
  /** The search field and scope controls. */
  entry: ReactNode;
  browse: ReactNode;
  topCourts: LawHomeColumn;
  /** Null where nothing in the law has moved: the others take its width. */
  signals: LawHomeColumn | null;
  /** The recent searches column, a whole section: it owns its controls. Null
   *  before the first search: the others take its width. */
  recent: ReactNode;
};

export const LawHomeShell = ({
  browse,
  entry,
  recent,
  signals,
  topCourts,
  placeholder = false,
}: LawHomeShellProps) => (
  <ScrollArea className="min-h-0 flex-1">
    <div className="@container/home mx-auto flex w-full max-w-5xl flex-col gap-7 px-4 py-6 sm:p-8">
      <header className="flex flex-col gap-2">
        <Heading level={1} variant="display">
          <PendingText barClassName="w-56" id="lawHome.searchLabel" />
        </Heading>
        {entry}
        {browse}
      </header>
      <div
        data-slot="landing-columns"
        aria-busy={placeholder || undefined}
        className="grid grid-cols-1 gap-x-10 gap-y-5 @2xl/home:grid-cols-2 @4xl/home:has-[>:nth-child(3)]:grid-cols-3 [&>section:only-child]:col-span-full"
      >
        <LawHomeColumnSection {...topCourts} />
        {signals !== null && <LawHomeColumnSection {...signals} />}
        {recent}
      </div>
    </div>
  </ScrollArea>
);

const LawEntryBoxPending = () => (
  <div aria-hidden="true" className="flex w-full flex-col">
    <ComposerFrame
      empty
      placeholder={
        <span className="block min-w-0 overflow-hidden whitespace-nowrap">
          <PendingText barClassName="w-64" id="lawHome.searchPlaceholder" />
        </span>
      }
      ring="none"
      stature="compact"
      text={null}
      trailing={
        <ButtonFace size="icon-round" variant="composer">
          <SearchIcon className="size-3.5" />
        </ButtonFace>
      }
    />
    <div className={COMPOSER_STATUS_ROW_CLASS}>
      <span className={COMPOSER_PICKER_TRIGGER_CLASS}>
        <FaceLabelPending className="w-12" />
      </span>
      <span className={cn(COMPOSER_PICKER_TRIGGER_CLASS, "ms-auto")}>
        <FaceLabelPending className="w-40" />
      </span>
    </div>
  </div>
);

/** A way into the database, as tall on a touch screen as the live link. */
const BrowseLinkPending = ({ children }: PropsWithChildren) => (
  <ButtonFace className="pointer-coarse:min-h-11" size="sm" variant="outline">
    {children}
  </ButtonFace>
);

/**
 * The law home in its pending phase, with the columns this reader will have:
 * the laws' where the jurisdiction has them, and their own searches where the
 * cache already holds some.
 */
const LawHomePendingView = () => {
  const country = publicCaseLawCountryFromParam(
    useSearch({ strict: false, select: (search) => search.country }),
  );
  const cache = usePendingCache();
  const hasStatutes = statuteCountryOf(country ?? undefined) !== null;
  const hasHistory =
    cache !== null &&
    country !== null &&
    cachedLawHistoryExists(cache, country);
  return (
    <LawHomeShell
      placeholder
      entry={<LawEntryBoxPending />}
      browse={
        <div aria-hidden="true" className="flex flex-wrap items-center gap-2">
          <BrowseLinkPending>
            <PendingText barClassName="w-16" id="caseLaw.browse.courts" />
          </BrowseLinkPending>
          {hasStatutes && (
            <BrowseLinkPending>
              <PendingText barClassName="w-16" id="statutes.title" />
            </BrowseLinkPending>
          )}
          <BrowseLinkPending>
            <PendingText barClassName="w-24" id="caseLaw.coverage.title" />
          </BrowseLinkPending>
        </div>
      }
      recent={
        hasHistory ? (
          <LawHomeColumnSection
            heading={<PendingText barClassName="w-16" id="lawHome.recent" />}
            rows={<LandingRowsPending />}
          />
        ) : null
      }
      signals={
        hasStatutes
          ? {
              heading: (
                <LawHomeHeadingLinkLabel>
                  <PendingText
                    barClassName="w-32"
                    id="lawHome.newAndChangedLaws"
                  />
                </LawHomeHeadingLinkLabel>
              ),
              rows: <LandingRowsPending />,
            }
          : null
      }
      topCourts={{
        heading: (
          <LawHomeHeadingLinkLabel>
            <LawHomeTopCourtsLabel />
          </LawHomeHeadingLinkLabel>
        ),
        rows: <LandingRowsPending />,
      }}
    />
  );
};

export const LawHomePending = framePendingView(LawHomePendingView);
