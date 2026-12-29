import type { ReactNode } from "react";

import { FaceLabelPending } from "@stll/ui/control-face";
import { Heading } from "@stll/ui/heading";
import { HistoryIcon } from "@stll/ui/icons";
import {
  LANDING_SECTION_HEADING_CLASS,
  LandingRowsPending,
} from "@stll/ui/landing-shell";
import { ScrollArea } from "@stll/ui/scroll-area";

import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";

/** The top courts column heading's label; the loaded page makes it a link. */
export const LawHomeTopCourtsLabel = () => (
  <PendingText barClassName="w-20" id="lawHome.topCourts" />
);

/** The signals column heading's label; a link where statutes exist. */
export const LawHomeSignalsLabel = () => (
  <PendingText barClassName="w-16" id="statutes.title" />
);

/** Recent activity grows with the page, including its expanded rows. */
export const LawRecentSection = ({
  children,
  heading,
}: {
  children: ReactNode;
  heading: ReactNode;
}) => (
  <section className="flex min-w-0 flex-col">
    <div className="mb-3 shrink-0 px-1">{heading}</div>
    <div className="flex flex-col gap-1 px-1 pt-1 pb-4">{children}</div>
  </section>
);

type LawHomeColumn = {
  heading: ReactNode;
  rows: ReactNode;
};

const HomeColumn = ({ column }: { column: LawHomeColumn }) => (
  <section className="min-w-0">
    <Heading level={2} variant="section" className="mb-2">
      {column.heading}
    </Heading>
    {column.rows}
  </section>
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
        <HomeColumn column={topCourts} />
        {signals !== null && <HomeColumn column={signals} />}
        {recent}
      </div>
    </div>
  </ScrollArea>
);

/** The law home in its pending phase. */
const LawHomePendingView = () => (
  <LawHomeShell
    placeholder
    entry={
      <div aria-hidden="true" className="flex flex-col gap-3">
        <div className="flex min-h-11 items-center rounded-xl border px-3">
          <FaceLabelPending className="w-64 max-w-full" />
        </div>
        <FaceLabelPending className="w-12" />
      </div>
    }
    browse={
      <div aria-hidden="true" className="flex min-h-9 items-center gap-4">
        <FaceLabelPending className="w-16" />
        <FaceLabelPending className="w-16" />
        <FaceLabelPending className="w-24" />
      </div>
    }
    recent={
      <LawRecentSection
        heading={
          <span className={LANDING_SECTION_HEADING_CLASS}>
            <HistoryIcon className="size-4" />
            <PendingText barClassName="w-16" id="lawHome.recent" />
          </span>
        }
      >
        <LandingRowsPending />
      </LawRecentSection>
    }
    signals={{
      heading: (
        <span className={LANDING_SECTION_HEADING_CLASS}>
          <LawHomeSignalsLabel />
        </span>
      ),
      rows: <LandingRowsPending />,
    }}
    topCourts={{
      heading: (
        <span className={LANDING_SECTION_HEADING_CLASS}>
          <LawHomeTopCourtsLabel />
        </span>
      ),
      rows: <LandingRowsPending />,
    }}
  />
);

export const LawHomePending = framePendingView(LawHomePendingView);
