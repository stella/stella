/**
 * What one version changed, at a fixed size however long the document and
 * however many edits: the closed version names a few clauses, the open one
 * sorts them by what a reader looks for first and hands them out in portions.
 * A clause brings its text only as somebody opens it.
 */

import { Fragment, useRef, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  foldSearchMatchText,
  hasFoldedSearchMatch,
} from "@stll/text-normalize";
import { Button } from "@stll/ui/button";
import { DisclosureChevron } from "@stll/ui/disclosure-chevron";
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
import type { versionChangeSectionOptions } from "@/lib/workspaces/queries/entity-versions";

const EXCERPT_LINES = 2;
const PARAGRAPH_LINES = 6;
const REPEATS_AT_A_GLANCE = 2;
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

export type SectionOptions = (
  section: number,
) => ReturnType<typeof versionChangeSectionOptions>;

export type VersionChangesState =
  /** A PDF, the first version, or a version nobody has scrolled to yet. */
  | { status: "none" }
  | { status: "loading" }
  | {
      status: "ready";
      changes: VersionChanges;
      sectionOptions: SectionOptions;
      inDocument: ShowInDocument;
    }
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
    case "failed":
      return (
        <p className="text-muted-foreground border-t px-4 py-3 text-sm">
          {t("fileDetail.changesUnavailable")}
        </p>
      );
    case "ready": {
      const { changes, inDocument, sectionOptions } = view;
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
          <Repeated isOpen={isOpen} repeated={repeated} />
          {changedCount > 0 && (
            <p className="px-4 pb-1 text-sm">
              <ChangedCount changes={changes} />
            </p>
          )}
          {isOpen ? (
            <OpenClauses
              changes={changes}
              inDocument={inDocument}
              sectionOptions={sectionOptions}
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

type RepeatedProps = {
  isOpen: boolean;
  repeated: VersionChanges["repeated"];
};

/** Words replaced throughout: said once, not under every clause. */
const Repeated = ({ isOpen, repeated }: RepeatedProps) => {
  const t = useTranslations();
  const [isAll, setIsAll] = useState(false);
  const shown =
    isOpen && isAll ? repeated : repeated.slice(0, REPEATS_AT_A_GLANCE);
  const hidden = repeated.length - shown.length;
  if (repeated.length === 0) {
    return null;
  }
  return (
    <div className="text-muted-foreground pb-1.5 text-sm leading-6">
      <ul className="px-4">
        {shown.map(({ from, to, count }) => (
          <li className="wrap-anywhere" key={`${from}>${to}`}>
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
            {t("fileDetail.replacedThroughout", { count })}
          </li>
        ))}
      </ul>
      {isOpen && hidden > 0 && (
        <div className="px-2">
          <Button onClick={() => setIsAll(true)} size="sm" variant="muted">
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
  sectionOptions: SectionOptions;
};

const OpenClauses = ({
  changes,
  inDocument,
  sectionOptions,
}: OpenClausesProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const { changedCount, sections, unit } = changes;
  const listed = sections.filter(({ area }) => area === "body").length;
  const minor = sections.filter(({ kind }) => kind === "minor");
  const minorChanges = minor.length > 0 && (
    <MinorChanges
      inDocument={inDocument}
      sectionOptions={sectionOptions}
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
          sectionOptions={sectionOptions}
          unit={unit}
        />
        {minorChanges}
      </>
    );
  }
  const found =
    query.trim() === ""
      ? null
      : sections.filter(({ excerpt, heading }) =>
          hasFoldedSearchMatch(
            foldSearchMatchText(
              `${heading ?? ""} ${excerpt.map(({ text }) => text).join("")}`,
            ),
            foldSearchMatchText(query.trim()),
          ),
        );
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
          onValueChange={setQuery}
          placeholder={t("fileDetail.searchChanges")}
          ref={searchRef}
          size="sm"
          value={query}
        />
      </div>
      {found === null && (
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
                  sectionOptions={sectionOptions}
                  unit={unit}
                />
              </section>
            );
          })}
          {minorChanges}
        </>
      )}
      {found?.length === 0 && (
        <div className="px-4 py-1.5">
          <CollectionEmpty
            elsewhere={null}
            filters={null}
            layout="inline"
            noRecords={t("common.noResults")}
            search={{
              field: searchRef,
              onClear: () => setQuery(""),
              query: toSearchQuery(query),
            }}
          />
        </div>
      )}
      {found !== null && found.length > 0 && (
        <ClauseRows
          key={query}
          inDocument={inDocument}
          rows={found.map((section) => ({ type: "clause", section }))}
          sectionOptions={sectionOptions}
          unit={unit}
        />
      )}
      {changedCount > listed && (
        <p className="text-muted-foreground px-4 py-2 text-sm text-pretty">
          {unit === "clause"
            ? t("fileDetail.clausesListed", { count: listed })
            : t("fileDetail.paragraphsListed", { count: listed })}
        </p>
      )}
    </>
  );
};

type MinorChangesProps = {
  inDocument: ShowInDocument;
  sectionOptions: SectionOptions;
  sections: readonly VersionChangeSection[];
  unit: VersionChanges["unit"];
};

/** What moves no word stays out of the way, but is never left unsaid. */
const MinorChanges = ({
  inDocument,
  sectionOptions,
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
            sectionOptions={sectionOptions}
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
  sectionOptions: SectionOptions;
  unit: VersionChanges["unit"];
};

/** Neighbours added or removed together, such as a whole schedule. */
const ClauseRun = ({
  inDocument,
  run: { sections, status },
  sectionOptions,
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
            sectionOptions={sectionOptions}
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
  sectionOptions: SectionOptions;
  unit: VersionChanges["unit"];
};

/** The first few rows, then twenty more with each press. */
const ClauseRows = ({
  inDocument,
  rows,
  sectionOptions,
  unit,
}: ClauseRowsProps) => {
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
              sectionOptions={sectionOptions}
              unit={unit}
            />
          ) : (
            <ClauseRow
              key={row.section.index}
              inDocument={inDocument}
              options={sectionOptions(row.section.index)}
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
  options: ReturnType<SectionOptions>;
  section: VersionChangeSection;
  unit: VersionChanges["unit"];
};

const ClauseRow = ({ inDocument, options, section, unit }: ClauseRowProps) => {
  const t = useTranslations();
  const { place } = section;
  const [isUnfolded, setIsUnfolded] = useState(false);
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
          <ClauseText inDocument={inDocument} options={options} />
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
  const heading =
    section.area === "margins"
      ? t("fileDetail.headerAndFooter")
      : headingInBody;
  const count = t("fileDetail.changesDetected", { count: edits });
  const size = {
    added: t("fileDetail.clauseAdded"),
    removed: t("fileDetail.clauseRemoved"),
    moved:
      edits === 0
        ? t("fileDetail.clauseMoved")
        : `${t("fileDetail.clauseMoved")} · ${count}`,
    edited: count,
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
      {hasExcerpt && excerpt.length > 0 && status !== "removed" && (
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

const ClauseText = ({
  inDocument,
  options,
}: Pick<ClauseRowProps, "inDocument" | "options">) => {
  const t = useTranslations();
  const { data, isError } = useQuery(options);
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
  const shown = data.paragraphs.slice(0, count);
  const hidden = data.paragraphCount - shown.length;
  return (
    <div className="flex flex-col items-start gap-2 ps-9.5 pe-4 pb-3 text-sm leading-6">
      {shown.map(({ place, runs }, index) => {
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
            // oxlint-disable-next-line react/no-array-index-key -- a fixed list
            key={index}
            layout="wrap"
            onClick={() => inDocument.show(place)}
            variant="plain"
          >
            {text}
          </Button>
        ) : (
          // oxlint-disable-next-line react/no-array-index-key -- a fixed list
          <Fragment key={index}>{text}</Fragment>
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
    </div>
  );
};
