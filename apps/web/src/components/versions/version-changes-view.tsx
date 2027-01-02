/**
 * What one version changed, at a fixed size however long the document and
 * however many edits: the closed version names a few clauses, the open one
 * sorts them by what a reader looks for first and hands them out in portions.
 * A clause brings its text only as somebody opens it.
 */

import { Fragment, useRef, useState } from "react";
import type { RefObject } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DisclosureChevron } from "@stll/ui/disclosure-chevron";
import { useDebouncedCallback } from "@stll/ui/effects";
import { Heading, HEADING_VARIANT_CLASS_NAMES } from "@stll/ui/heading";
import {
  ReviewDiffDeletion,
  ReviewDiffInsertion,
  ReviewDiffText,
} from "@stll/ui/review-diff-text";
import { SearchField } from "@stll/ui/search-field";
import { Skeleton } from "@stll/ui/skeleton";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { CollectionEmpty } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import type { ShowInDocument } from "@/components/inspector/use-show-in-document";
import {
  clauseRows,
  clausesAtAGlance,
  excerptSegments,
  paragraphSegments,
} from "@/components/versions/version-changes.logic";
import type {
  ClauseRow as ClauseRowModel,
  VersionChanges,
  VersionChangeSection,
} from "@/components/versions/version-changes.logic";
import { useFormatter } from "@/i18n/formatting-context";
import {
  VERSION_CHANGE_QUERY_MAX_LENGTH,
  versionChangeSearchOptions,
  versionChangeSectionOptions,
} from "@/lib/workspaces/queries/entity-versions";
import type { VersionChangesKey } from "@/lib/workspaces/queries/entity-versions";

const EXCERPT_LINES = 2;
const PARAGRAPH_LINES = 6;
const REPEATS_AT_A_GLANCE = 2;
const REPEATS_WHEN_OPEN = 6;
/** A clause that only moved says least. */
const STATUS_ORDER = {
  added: 0,
  removed: 1,
  moved: 2,
  edited: 3,
} as const satisfies Record<
  VersionChanges["sections"][number]["status"],
  number
>;
/** From here on the clauses are sorted into groups and can be searched. */
const GROUPED_FROM = 9;
const FIRST_IN_GROUP = 5;
const MORE_AT_ONCE = 20;
const FIRST_PARAGRAPHS = 6;
const SEARCH_DELAY_MS = 250;

export type VersionChangesState =
  /** A PDF, the first version, or a version nobody has scrolled to yet. */
  | { status: "none" }
  | { status: "loading" }
  | {
      status: "ready";
      changes: VersionChanges;
      source: VersionChangesKey;
      inDocument: ShowInDocument;
    }
  /** The version before it is a PDF or another file without readable text. */
  | { status: "incomparable" }
  | { status: "failed" };

type VersionChangesViewProps = {
  isOpen: boolean;
  onOpen: (() => void) | null;
  view: VersionChangesState;
};

export const VersionChangesView = ({
  isOpen,
  onOpen,
  view,
}: VersionChangesViewProps) => {
  const t = useTranslations();
  switch (view.status) {
    case "none":
      return null;
    case "loading":
      return (
        <div className="flex flex-col gap-2 border-t px-4 py-3">
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-4 w-4/5" />
        </div>
      );
    case "incomparable":
      return (
        <p className="text-muted-foreground border-t px-4 py-3 text-sm text-pretty">
          {t("fileDetail.previousNotComparable")}
        </p>
      );
    case "failed":
      return (
        <p className="text-muted-foreground border-t px-4 py-3 text-sm">
          {t("fileDetail.changesUnavailable")}
        </p>
      );
    case "ready": {
      const { changes, inDocument, source } = view;
      const { changedCount, repeated } = changes;
      if (changes.sections.length === 0 && repeated.length === 0) {
        return (
          <p className="text-muted-foreground border-t px-4 py-3 text-sm">
            {t("clauses.noChanges")}
          </p>
        );
      }
      return (
        <div className="border-t pt-2.5 pb-2">
          <Repeated isOpen={isOpen} onOpen={onOpen} repeated={repeated} />
          {changedCount > 0 && (
            <p className="px-4 pb-1 text-sm">
              <ChangedCount changes={changes} />
            </p>
          )}
          {isOpen ? (
            <OpenClauses
              changes={changes}
              inDocument={inDocument}
              source={source}
            />
          ) : (
            <ClausesAtAGlance changes={changes} onOpen={onOpen} />
          )}
        </div>
      );
    }
    default:
      view satisfies never;
      return panic("Unhandled changes view");
  }
};

/** Beside repeated changes the count says "further": those reach clauses it
 *  leaves out. */
const ChangedCount = ({ changes }: { changes: VersionChanges }) => {
  const t = useTranslations();
  const { changedCount, repeated, sectionCount, unit } = changes;
  if (unit === "paragraph") {
    return repeated.length === 0
      ? t("fileDetail.paragraphsChanged", { count: changedCount })
      : t("fileDetail.furtherParagraphsChanged", { count: changedCount });
  }
  const counts = { changed: changedCount, total: sectionCount };
  return repeated.length === 0
    ? t("fileDetail.clausesChanged", counts)
    : t("fileDetail.furtherClausesChanged", counts);
};

const ReplacedWords = ({ from, to }: { from: string; to: string }) => (
  <>
    {from !== "" && (
      <>
        <ReviewDiffDeletion>{from}</ReviewDiffDeletion>{" "}
      </>
    )}
    {to !== "" && (
      <>
        <ReviewDiffInsertion>{to}</ReviewDiffInsertion>{" "}
      </>
    )}
  </>
);

type RepeatedProps = {
  isOpen: boolean;
  /** Opens the card of a closed version; null where nothing opens it. */
  onOpen: (() => void) | null;
  repeated: VersionChanges["repeated"];
};

/** Words replaced throughout: said once, not under every clause. Every form
 *  the count covers is named. */
const Repeated = ({ isOpen, onOpen, repeated }: RepeatedProps) => {
  const t = useTranslations();
  const [isAll, setIsAll] = useState(false);
  const atFirst = isOpen ? REPEATS_WHEN_OPEN : REPEATS_AT_A_GLANCE;
  const shown = isOpen && isAll ? repeated : repeated.slice(0, atFirst);
  const showMore = isOpen ? () => setIsAll(true) : onOpen;
  const hidden = repeated.length - shown.length;
  if (repeated.length === 0) {
    return null;
  }
  return (
    <div className="text-muted-foreground pb-1.5 text-sm leading-6">
      <ul className="px-4">
        {shown.map(({ from, to, count, others }) => (
          <li className="wrap-anywhere" key={`${from}>${to}`}>
            <ReplacedWords from={from} to={to} />
            {others.map((other) => (
              <ReplacedWords key={`${other.from}>${other.to}`} {...other} />
            ))}
            {t("fileDetail.replacedThroughout", { count })}
          </li>
        ))}
      </ul>
      {showMore !== null && hidden > 0 && (
        <div className="px-2">
          <Button onClick={showMore} size="sm" variant="muted">
            {t("fileDetail.moreRepeated", { count: hidden })}
          </Button>
        </div>
      )}
    </div>
  );
};

type ClausesAtAGlanceProps = {
  changes: VersionChanges;
  onOpen: (() => void) | null;
};

const ClausesAtAGlance = ({ changes, onOpen }: ClausesAtAGlanceProps) => {
  const t = useTranslations();
  const shown = clausesAtAGlance(changes.sections);
  const hidden =
    changes.changedCount - shown.filter(({ area }) => area === "body").length;
  return (
    <>
      <ul>
        {shown.map((section) => (
          <li className="px-4 py-1.5" key={section.index}>
            <ClauseHead hasExcerpt section={section} unit={changes.unit} />
          </li>
        ))}
      </ul>
      {hidden > 0 && onOpen !== null && (
        <div className="px-2">
          <Button onClick={onOpen} size="sm" variant="muted">
            {changes.unit === "clause"
              ? t("fileDetail.moreClauses", { count: hidden })
              : t("fileDetail.moreParagraphs", { count: hidden })}
          </Button>
        </div>
      )}
    </>
  );
};

type OpenClausesProps = {
  changes: VersionChanges;
  inDocument: ShowInDocument;
  source: VersionChangesKey;
};

const OpenClauses = ({ changes, inDocument, source }: OpenClausesProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const searchRef = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState("");
  const [query, setQuery] = useState("");
  const search = useDebouncedCallback(setQuery, SEARCH_DELAY_MS);
  const clearSearch = () => {
    setTyped("");
    search("");
  };
  const { changedCount, sections, unit } = changes;
  const listed = sections.filter(({ area }) => area === "body").length;
  const minor = sections.filter(({ kind }) => kind === "minor");
  const minorChanges = minor.length > 0 && (
    <MinorChanges
      inDocument={inDocument}
      source={source}
      sections={minor}
      unit={unit}
    />
  );
  if (changedCount < GROUPED_FROM) {
    return (
      <>
        <ClauseRows
          inDocument={inDocument}
          rows={clauseRows(sections.filter(({ kind }) => kind !== "minor"))}
          source={source}
          unit={unit}
        />
        {minorChanges}
      </>
    );
  }
  const groups = [
    {
      kind: "clause",
      title: t("fileDetail.wholeClauses"),
    },
    {
      kind: "figure",
      title: t("fileDetail.changedFigures"),
    },
    {
      kind: "wording",
      title: t("fileDetail.changedWording"),
    },
  ] as const;
  return (
    <>
      <div className="px-4 pt-1 pb-2">
        <SearchField
          aria-label={t("fileDetail.searchChanges")}
          clearLabel={t("common.clearSearch")}
          maxLength={VERSION_CHANGE_QUERY_MAX_LENGTH}
          onValueChange={(text) => {
            setTyped(text);
            search(text);
          }}
          placeholder={t("fileDetail.searchChanges")}
          ref={searchRef}
          size="sm"
          value={typed}
        />
      </div>
      {typed.trim() === "" && (
        <>
          {groups.map(({ kind, title }) => {
            const own = sections
              .filter((section) => section.kind === kind)
              .toSorted(
                (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status],
              );
            return own.length === 0 ? null : (
              <section className="pt-2" key={kind}>
                <div className="text-muted-foreground flex items-baseline justify-between px-4">
                  <Heading level={4} tone="muted" variant="label">
                    {title}
                  </Heading>
                  <span className="text-sm tabular-nums">
                    {format.number(own.length)}
                  </span>
                </div>
                <ClauseRows
                  inDocument={inDocument}
                  rows={clauseRows(own)}
                  source={source}
                  unit={unit}
                />
              </section>
            );
          })}
          {minorChanges}
        </>
      )}
      {typed.trim() !== "" && (
        <FoundChanges
          inDocument={inDocument}
          isTyping={typed !== query}
          onClear={clearSearch}
          query={query}
          searchField={searchRef}
          source={source}
          unit={unit}
        />
      )}
      {typed.trim() !== "" && sections.some(isUnreadNotes) && (
        <p className="text-muted-foreground px-4 py-2 text-sm text-pretty">
          {t("fileDetail.notesUnread")}
        </p>
      )}
      {typed.trim() === "" && changedCount > listed && (
        <p className="text-muted-foreground px-4 py-2 text-sm text-pretty">
          {unit === "clause"
            ? t("fileDetail.clausesListed", { count: listed })
            : t("fileDetail.paragraphsListed", { count: listed })}
        </p>
      )}
    </>
  );
};

type FoundChangesProps = {
  inDocument: ShowInDocument;
  /** The words in the field are not asked for yet. */
  isTyping: boolean;
  onClear: () => void;
  query: string;
  searchField: RefObject<HTMLInputElement | null>;
  source: VersionChangesKey;
  unit: VersionChanges["unit"];
};

const FoundChanges = ({
  inDocument,
  isTyping,
  onClear,
  query,
  searchField,
  source,
  unit,
}: FoundChangesProps) => {
  const t = useTranslations();
  const words = query.trim();
  const { data, isError } = useQuery({
    ...versionChangeSearchOptions({ ...source, query: words }),
    enabled: words !== "",
  });
  if (isError && !isTyping) {
    return (
      <p className="text-muted-foreground px-4 py-1.5 text-sm" role="status">
        {t("fileDetail.changesSearchFailed")}
      </p>
    );
  }
  if (isTyping || data === undefined) {
    return (
      <div className="flex flex-col gap-2 px-4 py-2">
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="h-4 w-4/5" />
      </div>
    );
  }
  const { repeated, sectionCount, sections } = data;
  if (sections.length === 0 && repeated.length === 0) {
    return (
      <div className="px-4 py-1.5">
        <CollectionEmpty
          elsewhere={null}
          filters={null}
          layout="inline"
          noRecords={t("common.noResults")}
          search={{
            field: searchField,
            onClear,
            query: toSearchQuery(query),
          }}
        />
      </div>
    );
  }
  return (
    <>
      <Repeated
        isOpen
        key={`repeated ${words}`}
        onOpen={null}
        repeated={repeated}
      />
      <ClauseRows
        inDocument={inDocument}
        key={words}
        rows={sections.map((section) => ({ type: "clause", section }))}
        source={source}
        unit={unit}
      />
      {sectionCount > sections.length && (
        <p className="text-muted-foreground px-4 py-2 text-sm text-pretty">
          {unit === "clause"
            ? t("fileDetail.clausesListed", { count: sections.length })
            : t("fileDetail.paragraphsListed", { count: sections.length })}
        </p>
      )}
    </>
  );
};

type MinorChangesProps = {
  inDocument: ShowInDocument;
  source: VersionChangesKey;
  sections: readonly VersionChangeSection[];
  unit: VersionChanges["unit"];
};

/** What moves no word stays out of the way, but is never left unsaid. */
const MinorChanges = ({
  inDocument,
  source,
  sections,
  unit,
}: MinorChangesProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const [isUnfolded, setIsUnfolded] = useState(false);
  return (
    <section className="pt-2">
      <FoldButton
        isUnfolded={isUnfolded}
        note={t("fileDetail.minorChangesNote")}
        onToggle={() => setIsUnfolded(!isUnfolded)}
        size={format.number(sections.length)}
        title={t("fileDetail.minorChanges")}
      />
      {isUnfolded && (
        <div className="ps-4">
          <ClauseRows
            inDocument={inDocument}
            rows={sections.map((section) => ({ type: "clause", section }))}
            source={source}
            unit={unit}
          />
        </div>
      )}
    </section>
  );
};

type FoldButtonProps = {
  isUnfolded: boolean;
  note: string;
  onToggle: () => void;
  /** How much it holds, when the title does not say it. */
  size?: string;
  title: string;
};

/** The row that stands for several clauses until it is opened. */
const FoldButton = ({
  isUnfolded,
  note,
  onToggle,
  size,
  title,
}: FoldButtonProps) => (
  <Button
    aria-expanded={isUnfolded}
    className="flex w-full"
    layout="wrap"
    onClick={onToggle}
    variant="plain"
  >
    <span className="flex w-full min-w-0 items-start gap-2 px-4 py-1.5 text-start">
      <DisclosureChevron className="mt-1 size-3.5" open={isUnfolded} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-baseline gap-2 text-sm">
          <span
            className={cn(
              HEADING_VARIANT_CLASS_NAMES.label,
              "text-foreground min-w-0 flex-1 wrap-anywhere",
            )}
          >
            {title}
          </span>
          {size !== undefined && (
            <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
              {size}
            </span>
          )}
        </span>
        <span
          className="text-muted-foreground text-sm leading-6 wrap-anywhere"
          dir="auto"
        >
          {note}
        </span>
      </span>
    </span>
  </Button>
);

type ClauseRunProps = {
  inDocument: ShowInDocument;
  run: Extract<ClauseRowModel, { type: "run" }>;
  source: VersionChangesKey;
  unit: VersionChanges["unit"];
};

/** Neighbours added or removed together, such as a whole schedule. */
const ClauseRun = ({
  inDocument,
  run: { sections, status },
  source,
  unit,
}: ClauseRunProps) => {
  const t = useTranslations();
  const [isUnfolded, setIsUnfolded] = useState(false);
  const count = sections.length;
  const [{ heading: first }] = sections;
  const last = sections.at(-1)?.heading;
  return (
    <li>
      <FoldButton
        isUnfolded={isUnfolded}
        note={[first, last].filter((name) => !!name).join(" … ")}
        onToggle={() => setIsUnfolded(!isUnfolded)}
        title={
          status === "added"
            ? t("fileDetail.clausesAddedInARow", { count })
            : t("fileDetail.clausesRemovedInARow", { count })
        }
      />
      {isUnfolded && (
        <div className="ps-4">
          <ClauseRows
            inDocument={inDocument}
            rows={sections.map((section) => ({ type: "clause", section }))}
            source={source}
            unit={unit}
          />
        </div>
      )}
    </li>
  );
};

type ClauseRowsProps = {
  inDocument: ShowInDocument;
  rows: readonly ClauseRowModel[];
  source: VersionChangesKey;
  unit: VersionChanges["unit"];
};

/** The first few rows, then twenty more with each press. */
const ClauseRows = ({ inDocument, rows, source, unit }: ClauseRowsProps) => {
  const t = useTranslations();
  const [count, setCount] = useState(FIRST_IN_GROUP);
  // A button that would hide one or two rows takes more room than they do.
  const shown =
    rows.length <= Math.max(count, GROUPED_FROM - 1) && rows.length - count <= 2
      ? rows
      : rows.slice(0, count);
  const hidden = rows.length - shown.length;
  const rest =
    unit === "clause"
      ? t("fileDetail.moreClauses", { count: hidden })
      : t("fileDetail.moreParagraphs", { count: hidden });
  return (
    <>
      <ul>
        {shown.map((row) =>
          row.type === "run" ? (
            <ClauseRun
              key={row.sections[0].index}
              inDocument={inDocument}
              run={row}
              source={source}
              unit={unit}
            />
          ) : (
            <ClauseRow
              key={row.section.index}
              inDocument={inDocument}
              source={source}
              section={row.section}
              unit={unit}
            />
          ),
        )}
      </ul>
      {hidden > 0 && (
        <div className="px-2">
          <Button
            onClick={() => setCount(count + MORE_AT_ONCE)}
            size="sm"
            variant="muted"
          >
            {hidden > MORE_AT_ONCE
              ? t("fileDetail.moreOf", { count: MORE_AT_ONCE, total: hidden })
              : rest}
          </Button>
        </div>
      )}
    </>
  );
};

type ClauseRowProps = {
  inDocument: ShowInDocument;
  section: VersionChangeSection;
  source: VersionChangesKey;
  unit: VersionChanges["unit"];
};

const ClauseRow = ({ inDocument, section, source, unit }: ClauseRowProps) => {
  const t = useTranslations();
  const { place } = section;
  const [isUnfolded, setIsUnfolded] = useState(false);
  if (isUnreadNotes(section)) {
    return (
      <li className="py-1.5 ps-9.5 pe-4">
        <ClauseHead hasExcerpt={false} section={section} unit={unit} />
      </li>
    );
  }
  return (
    <li>
      <Button
        aria-expanded={isUnfolded}
        className="flex w-full"
        layout="wrap"
        onClick={() => {
          setIsUnfolded(!isUnfolded);
          if (
            !isUnfolded &&
            place !== null &&
            inDocument.document === "beside"
          ) {
            inDocument.show(place);
          }
        }}
        variant="plain"
      >
        <span className="flex w-full min-w-0 items-start gap-2 px-4 py-1.5 text-start">
          <DisclosureChevron className="mt-1 size-3.5" open={isUnfolded} />
          <span className="min-w-0 flex-1">
            <ClauseHead
              hasExcerpt={!isUnfolded}
              section={section}
              unit={unit}
            />
          </span>
        </span>
      </Button>
      {isUnfolded && (
        <>
          {section.status === "removed" && place !== null && (
            <p className="text-muted-foreground ps-9.5 pe-4 pb-1.5 text-xs">
              {t("fileDetail.clauseRemovedPlace")}
            </p>
          )}
          <ClauseText
            inDocument={inDocument}
            section={section.index}
            source={source}
          />
          {place !== null && inDocument.document === "covered" && (
            <div className="ps-7.5 pb-2">
              <Button
                onClick={() => inDocument.show(place)}
                size="sm"
                variant="muted"
              >
                {t("inspector.review.showInDocument")}
              </Button>
            </div>
          )}
        </>
      )}
    </li>
  );
};

/** Notes that differ, in a file whose notes could not be read. */
const isUnreadNotes = ({ area, edits, excerpt }: VersionChangeSection) =>
  area === "notes" && edits === 0 && excerpt.length === 0;

type ClauseHeadProps = {
  hasExcerpt: boolean;
  section: VersionChangeSection;
  unit: VersionChanges["unit"];
};

/** What a clause is called, how much of it changed, and its telling words. */
const ClauseHead = ({ hasExcerpt, section, unit }: ClauseHeadProps) => {
  const t = useTranslations();
  const { edits, excerpt, status } = section;
  const headingInBody =
    unit === "clause"
      ? (section.heading ?? t("fileDetail.beforeFirstClause"))
      : null;
  const heading = {
    body: headingInBody,
    numbers: t("fileDetail.paragraphNumbers"),
    margins: t("fileDetail.headerAndFooter"),
    notes: t("fileDetail.footnotesAndEndnotes"),
  }[section.area];
  const isUnread = isUnreadNotes(section);
  // A removed clause is told by its name; without one, by its words.
  const isNamedRemoval = status === "removed" && heading !== null;
  const count = t("fileDetail.changesDetected", { count: edits });
  const size = {
    added: t("fileDetail.clauseAdded"),
    removed: t("fileDetail.clauseRemoved"),
    moved:
      edits === 0
        ? t("fileDetail.clauseMoved")
        : `${t("fileDetail.clauseMoved")} · ${count}`,
    edited: isUnread ? null : count,
  }[status];
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      {heading !== null && (
        <span className="flex min-w-0 items-baseline gap-2 text-sm">
          <span
            className={cn(
              HEADING_VARIANT_CLASS_NAMES.label,
              "text-foreground min-w-0 flex-1 wrap-anywhere",
            )}
            dir="auto"
          >
            {heading}
          </span>
          <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
            {size}
          </span>
        </span>
      )}
      {heading === null && !hasExcerpt && (
        <span className="text-muted-foreground text-sm tabular-nums">
          {size}
        </span>
      )}
      {isUnread && (
        <span className="text-muted-foreground text-sm text-pretty">
          {t("fileDetail.notesUnread")}
        </span>
      )}
      {hasExcerpt && excerpt.length > 0 && !isNamedRemoval && (
        <TruncatedText
          className="text-foreground-strong-muted self-start text-sm leading-6 wrap-anywhere"
          dir="auto"
          hint={false}
          lines={EXCERPT_LINES}
        >
          {status === "added" ? (
            excerpt.map(({ text }) => text).join("")
          ) : (
            <ReviewDiffText segments={excerptSegments(excerpt)} />
          )}
        </TruncatedText>
      )}
    </span>
  );
};

type ClauseTextProps = {
  inDocument: ShowInDocument;
  section: number;
  source: VersionChangesKey;
};

const ClauseText = ({ inDocument, section, source }: ClauseTextProps) => {
  const t = useTranslations();
  const { data, isError } = useQuery(
    versionChangeSectionOptions({ ...source, section }),
  );
  const [count, setCount] = useState(FIRST_PARAGRAPHS);
  if (isError) {
    return (
      <p className="text-muted-foreground ps-9.5 pe-4 pb-3 text-sm">
        {t("fileDetail.changesUnavailable")}
      </p>
    );
  }
  if (data === undefined) {
    return (
      <div className="flex flex-col gap-2 ps-9.5 pe-4 pb-3">
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    );
  }
  const shown = data.paragraphs
    .slice(0, count)
    .map((paragraph, position) => ({ ...paragraph, position }));
  const hidden = data.paragraphCount - shown.length;
  return (
    <div className="flex flex-col items-start gap-2 ps-9.5 pe-4 pb-3 text-sm leading-6">
      {shown.map(({ place, position, runs }) => {
        const isLink = place !== null && inDocument.document === "beside";
        const text = (
          <TruncatedText
            className="text-start wrap-anywhere"
            dir="auto"
            hint={!isLink}
            lines={PARAGRAPH_LINES}
          >
            <ReviewDiffText segments={paragraphSegments(runs)} />
          </TruncatedText>
        );
        return isLink ? (
          <Button
            className="flex w-full"
            key={position}
            layout="wrap"
            onClick={() => inDocument.show(place)}
            variant="plain"
          >
            {text}
          </Button>
        ) : (
          <Fragment key={position}>{text}</Fragment>
        );
      })}
      {data.paragraphs.length > shown.length && (
        <Button
          className="-ms-2"
          onClick={() => setCount(count + MORE_AT_ONCE)}
          size="sm"
          variant="muted"
        >
          {t("fileDetail.moreParagraphs", { count: hidden })}
        </Button>
      )}
      {hidden > 0 && data.paragraphs.length === shown.length && (
        <p className="text-muted-foreground text-pretty">
          {t("fileDetail.paragraphsListed", { count: shown.length })}
        </p>
      )}
    </div>
  );
};
