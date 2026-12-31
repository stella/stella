import { useRef, useState } from "react";
import type { ReactNode } from "react";

import type { SearchExcerpt } from "@stll/api-contract/search";
import { Button } from "@stll/ui/button";
import { PlusIcon, SearchIcon } from "@stll/ui/icons";

import {
  PublicLawResultsToolbar,
  ToolbarSortSelect,
} from "@/components/public-law-table/public-law-results-toolbar";
import {
  PUBLIC_LAW_TOOLBAR_BUTTON,
  PublicLawFiltersLabel,
} from "@/components/public-law-table/public-law-results-toolbar.pending";
import { NO_COLUMN_SIZING } from "@/components/public-law-table/public-law-table-layout.logic";
import type { PublicLawTableLayout } from "@/components/public-law-table/public-law-table-layout.logic";
import { TableFindBar } from "@/components/workspaces/table/table-find-bar";
import type { TableFindPersistence } from "@/components/workspaces/table/table-find.logic";
import { DecisionExcerptChoice } from "@/features/case-law/components/decision-toolbar-controls";
import { SearchWidenedLine } from "@/features/case-law/components/search-widened-line";
import type { CaseLawResultsLine } from "@/features/case-law/search-warnings.logic";

/**
 * Widths the results toolbar is measured at: a phone, a pane beside a chat, a
 * split pane and a desktop. The geometry spec reads each one by its width.
 */
const PUBLIC_LAW_TOOLBAR_BENCH_WIDTHS = [328, 448, 728, 1168] as const;

const BENCH_LAYOUT: PublicLawTableLayout = {
  hidden: [],
  order: [],
  pinned: [],
  sizing: NO_COLUMN_SIZING,
  contentMode: "tight",
};

const BENCH_QUERY =
  "kdy je možné pro opilost vyhodit zaměstnance bez výpovědní doby a jaké důkazy o opilosti musí zaměstnavatel předložit soudu";

/** The case-law page's own widened-search line, so the bench measures it. */
const BENCH_RESULTS_LINE: CaseLawResultsLine = {
  surface: "resultsLine",
  messageKey: "caseLaw.searchWarnings.resultsFor",
  actionKey: "caseLaw.searchWarnings.searchEveryWord",
  query: BENCH_QUERY,
};

const SORT_OPTIONS = [
  { value: "relevance", label: "Most relevant" },
  { value: "newest", label: "Newest" },
] as const;

const BENCH_FIND: TableFindPersistence = {
  clear: () => undefined,
  close: () => undefined,
  key: "bench",
  open: () => undefined,
  setScope: () => undefined,
  setTyped: () => undefined,
  state: undefined,
  submit: () => undefined,
};

/** What stands before the controls: a count, or a count and a long note. */
const BENCH_SUMMARIES = {
  count: <p className="text-xs tabular-nums">60 results</p>,
  note: (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5">
      <p className="text-xs tabular-nums">about 1,000 results</p>
      <SearchWidenedLine line={BENCH_RESULTS_LINE} onSearchEveryWord={null} />
    </div>
  ),
};

/** An applied find, scoped to one column: the widest shape its bar takes. */
const BenchFind = () => {
  const paneRef = useRef<HTMLDivElement>(null);
  return (
    <TableFindBar
      appliedTerm={BENCH_QUERY}
      columns={[
        {
          icon: null,
          id: "headnote",
          label: "Rechtssatz und Fundstelle der Entscheidung",
          searchable: true,
        },
      ]}
      find={BENCH_FIND}
      paneRef={paneRef}
      selection={{ type: "columns", columnIds: ["headnote"] }}
    />
  );
};

/**
 * The public-law results toolbar at every bench width: with a plain count,
 * with a long query in its summary and with an applied find, so the geometry
 * spec can measure the controls against the row and each other.
 */
export const PublicLawToolbarPlayground = () => (
  <div className="flex flex-col gap-6 p-4">
    {PUBLIC_LAW_TOOLBAR_BENCH_WIDTHS.map((width) => (
      <div className="flex flex-col gap-3" key={width} style={{ width }}>
        <div data-playground-section={`public-law-toolbar:count:${width}`}>
          <BenchToolbar summary={BENCH_SUMMARIES.count} />
        </div>
        <div data-playground-section={`public-law-toolbar:note:${width}`}>
          <BenchToolbar summary={BENCH_SUMMARIES.note} />
        </div>
        <div data-playground-section={`public-law-toolbar:find:${width}`}>
          <BenchToolbar find={<BenchFind />} summary={BENCH_SUMMARIES.count} />
        </div>
      </div>
    ))}
  </div>
);

const BENCH_COLUMN_GROUPS = [
  {
    id: "decision",
    label: "Decision",
    columns: [{ id: "court", name: "Court", icon: null }],
  },
];

const BenchToolbar = ({
  find,
  summary,
}: {
  find?: ReactNode;
  summary: ReactNode;
}) => {
  const [layout, setLayout] = useState(BENCH_LAYOUT);
  const [sort, setSort] = useState<(typeof SORT_OPTIONS)[number]["value"]>(
    SORT_OPTIONS[0].value,
  );
  const [excerpt, setExcerpt] = useState<SearchExcerpt>("short");

  return (
    <PublicLawResultsToolbar
      actions={
        <Button aria-label="New column" size="xs" type="button" variant="muted">
          <PlusIcon aria-hidden="true" className="size-3" />
          <span className="hidden @2xl/results-toolbar:inline">New column</span>
        </Button>
      }
      columnGroups={BENCH_COLUMN_GROUPS}
      filters={
        <Button className="shrink-0" {...PUBLIC_LAW_TOOLBAR_BUTTON}>
          <PublicLawFiltersLabel badge={null}>Filters</PublicLawFiltersLabel>
        </Button>
      }
      find={
        find ?? (
          <Button
            aria-label="Find"
            size="icon-xs"
            type="button"
            variant="ghost"
          >
            <SearchIcon aria-hidden="true" className="size-3.5" />
          </Button>
        )
      }
      layout={layout}
      onLayoutChange={setLayout}
      sort={
        <ToolbarSortSelect
          label="Sort"
          onValueChange={setSort}
          options={SORT_OPTIONS}
          value={sort}
        />
      }
      summary={summary}
      viewChoices={
        <DecisionExcerptChoice excerpt={excerpt} onExcerptChange={setExcerpt} />
      }
    />
  );
};
