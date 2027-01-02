import { useId, useState } from "react";
import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { legislationWindowEnd } from "@stll/api-contract/legislation-expression";
import { statuteAnchorSchemeFor } from "@stll/api-contract/statute-anchor-schemes";
import {
  documentTargets,
  ReaderDocumentTargets,
} from "@stll/decision-reader/document-ast-text";
import { documentLanguageProps } from "@stll/decision-reader/document-language";
import { SourceLinkPolicyProvider } from "@stll/decision-reader/source-link-policy";
import { GapsAroundLines } from "@stll/decision-reader/text-gap-sentence";
import {
  parseDocumentAst,
  resolveDocumentHeadingAnchor,
} from "@stll/legal-ast/document-ast";
import type { Block } from "@stll/legal-ast/document-ast";
import type { ProvisionAbsence } from "@stll/legal-ast/provision-preview";
import { anchorsRead } from "@stll/legal-ast/provision-wording";
import type { StatuteAnchorScheme } from "@stll/legal-ast/statute-anchor-scheme";
import {
  compareStatuteBlocks,
  groupCompareRows,
} from "@stll/legal-ast/statute-compare";
import type {
  StatuteCompareGroup,
  StatuteCompareMove,
  StatuteCompareRow,
} from "@stll/legal-ast/statute-compare";
import { compareText, markSide } from "@stll/legal-ast/statute-diff-marks";
import type { StatuteCompareSide } from "@stll/legal-ast/statute-diff-marks";
import { lawBlockText, textWithGapEllipsis } from "@stll/legal-ast/text-gap";
import type { GapElsewhere } from "@stll/legal-ast/text-gap";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { useLayoutMeasurement } from "@stll/ui/effects-dom";
import { ArrowDownIcon, ArrowUpIcon, XIcon } from "@stll/ui/icons";
import { Label } from "@stll/ui/label";
import { LEGAL_TEXT_CLASS_NAME } from "@stll/ui/prose";
import { ScrollArea } from "@stll/ui/scroll-area";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
} from "@stll/ui/select";
import { Skeleton, SKELETON_ROW_KEYS } from "@stll/ui/skeleton";

import { PrintedWordingRange } from "@/features/statutes/components/printed-wording-range";
import { statuteComparisonAdapter } from "@/features/statutes/statute-comparison-adapter";
// The move flash is the reader's own `[data-highlight]` animation.
import "@stll/decision-reader/reader.css";
import { cn } from "@stll/ui/utils";

import { VIEWER_OVERLAY_BAR_TOP_CLEARANCE } from "@/components/inspector/viewer-overlay-bar";
import type { useWebReaderTextScale } from "@/components/legal-reader/use-web-reader-text-scale";
import {
  StatuteBlock,
  StatuteMasthead,
} from "@/features/statutes/components/statute-text";
import { StatuteValidityIndicator } from "@/features/statutes/components/statute-validity-indicator";
import {
  versionAnchors,
  wordingToday,
} from "@/features/statutes/provision-reading";
import { statuteOptions } from "@/features/statutes/queries/statutes";
import type {
  PublicStatute,
  PublicStatuteVersion,
} from "@/features/statutes/queries/statutes";
import {
  actCompareSide,
  comparisonAfterPick,
  locateCompareRows,
  mayLackText,
  noChangesMessageKey,
  pairCompareSides,
  provisionCompareSide,
  provisionWordingSide,
  resolveCompareVersions,
  visibleCompareGroups,
} from "@/features/statutes/statute-compare";
import type {
  CompareGapsAround,
  CompareRowLocation,
  CompareSideState,
  PairedCompareSides,
} from "@/features/statutes/statute-compare";
import { STATUTE_COMPARE_SHOW } from "@/features/statutes/statute-compare-search";
import type {
  StatuteCompareSearch,
  StatuteCompareShow,
} from "@/features/statutes/statute-compare-search";
import { ineligibleExpressionLabelKey } from "@/features/statutes/statute-expression";
import { prepareStatuteReader } from "@/features/statutes/statute-reader-blocks";
import type { StatuteMasthead as StatuteMastheadData } from "@/features/statutes/statute-reader-blocks";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { provisionInVersionOptions } from "@/lib/statutes/provision-preview";
import type { ProvisionInVersion } from "@/lib/statutes/provision-preview";
import { formatValidityDate } from "@/lib/statutes/statute-format";
import { useStatuteWindowFormat } from "@/lib/statutes/use-statute-window-format";

const READER_STYLE = {
  fontFamily: "var(--reader-body-font)",
  fontSize: "var(--reader-body-size)",
  lineHeight: "var(--reader-body-line-height)",
} as const;

const SKELETON_ROWS = SKELETON_ROW_KEYS.slice(0, 6);

/** A provision with a paragraph or two; measured once it renders. */
// A group is estimated from its text, not a flat guess: a flat guess makes
// the total height grow as long provisions are measured, so the scrollbar
// shrinks under the reader's pointer. Tuned to the two-column reader width
// and the reader's own type: body lines at its line height, heading lines
// set larger, with the gap the designation row keeps from its title.
const GROUP_PADDING_PX = 24;
const ROW_GAP_PX = 12;
const LINE_HEIGHT_PX = 28;
const CHARS_PER_LINE = 62;
const HEADING_LINE_HEIGHT_PX = 32;
const HEADING_LINE_GAP_PX = 12;
const HEADING_CHARS_PER_LINE = 44;
const GROUP_OVERSCAN = 6;

type CompareNavigate = (next: StatuteCompareSearch) => void;

type StatuteCompareViewProps = {
  /**
   * The consolidation the route resolved, and its already-parsed blocks:
   * null when its AST is absent or unparseable and the reader prints its
   * plain text instead.
   */
  onScreen: PublicStatute;
  onScreenBlocks: readonly Block[] | null;
  versions: readonly PublicStatuteVersion[];
  /** The other consolidation's opening day, from the `compare` param. */
  compare: string;
  provision: string | undefined;
  show: StatuteCompareShow;
  onNavigate: CompareNavigate;
  /**
   * Put another consolidation on screen and keep comparing: the route names
   * the text on screen, so swapping that side is a move to its address.
   */
  onOpenVersion: (versionId: string, comparison: StatuteCompareSearch) => void;
  /** The reader's own text size, so the comparison reads at the same size. */
  textScale: ReaderTextScale;
};

type ReaderTextScale = ReturnType<typeof useWebReaderTextScale>;

/**
 * Two consolidations of one act side by side: the older wording on the left
 * with what was removed struck through, the newer on the right with what was
 * added marked, aligned row by row. The whole act, or one provision of it.
 */
export const StatuteCompareView = ({
  compare,
  onNavigate,
  onOpenVersion,
  onScreen,
  onScreenBlocks,
  provision,
  show,
  textScale,
  versions,
}: StatuteCompareViewProps) => {
  const t = useTranslations();
  const resolved = resolveCompareVersions({
    compare,
    onScreenId: onScreen.id,
    versions,
  });
  const close = () =>
    onNavigate({ compare: undefined, provision: undefined, show: undefined });

  switch (resolved.type) {
    case "missing":
      return (
        <CompareNotice onClose={close}>
          {t("statutes.compareVersionMissing")}
        </CompareNotice>
      );
    case "same":
      return (
        <CompareNotice onClose={close}>
          {t("statutes.compareSameVersion")}
        </CompareNotice>
      );
    case "ready":
      break;
    default:
      resolved satisfies never;
      return panic("Unhandled statute comparison state");
  }

  const pick = (
    replaced: PublicStatuteVersion,
    picked: PublicStatuteVersion,
  ) => {
    const next = comparisonAfterPick({
      newer: resolved.newer,
      older: resolved.older,
      onScreenId: onScreen.id,
      picked,
      replaced,
    });
    switch (next.type) {
      case "compare":
        onNavigate({ compare: next.compare, provision, show });
        return;
      case "open":
        onOpenVersion(next.versionId, {
          compare: next.compare,
          provision,
          show,
        });
        return;
      case "none":
        return;
      default:
        next satisfies never;
        panic("Unhandled comparison pick");
    }
  };
  const frame = {
    language: onScreen.language,
    newer: resolved.newer,
    older: resolved.older,
    onClose: close,
    onPick: pick,
    statuteAnchors: statuteAnchorSchemeFor(onScreen.country),
    textScale,
    versions,
  };

  // Both consolidations are the same act from the same publisher, so its
  // links answer to the one policy the reader applies.
  return (
    <SourceLinkPolicyProvider urls={[onScreen.documentUrl, onScreen.sourceUrl]}>
      {provision === undefined ? (
        <ActComparison
          frame={frame}
          onScreen={onScreen}
          onScreenBlocks={onScreenBlocks}
          onShowChange={(next) =>
            onNavigate({ compare, provision, show: next })
          }
          other={resolved.other}
          show={show}
        />
      ) : (
        <ProvisionComparison
          frame={frame}
          onScreen={onScreen}
          onScreenBlocks={onScreenBlocks}
          onWholeAct={() =>
            onNavigate({ compare, provision: undefined, show: undefined })
          }
          other={resolved.other}
          provision={provision}
        />
      )}
    </SourceLinkPolicyProvider>
  );
};

type CompareFrame = {
  /** The act's language, which its wording is set in. */
  language: string;
  older: PublicStatuteVersion;
  newer: PublicStatuteVersion;
  onClose: () => void;
  /** Show `picked` in the column that shows `replaced`. */
  onPick: (
    replaced: PublicStatuteVersion,
    picked: PublicStatuteVersion,
  ) => void;
  /** The act's publisher scheme, which both sides' anchors nest lists in. */
  statuteAnchors: StatuteAnchorScheme;
  textScale: ReaderTextScale;
  /** Every consolidation of the act, for either column to take. */
  versions: readonly PublicStatuteVersion[];
};

type OrderSidesOptions = {
  frame: CompareFrame;
  onScreen: CompareSideState;
  onScreenId: string;
  other: CompareSideState;
};

/** The two sides in reading order: older on the left, newer on the right. */
const orderSides = ({
  frame,
  onScreen,
  onScreenId,
  other,
}: OrderSidesOptions): PairedCompareSides =>
  frame.newer.id === onScreenId
    ? pairCompareSides({ newer: onScreen, older: other })
    : pairCompareSides({ newer: other, older: onScreen });

type ActComparisonProps = {
  frame: CompareFrame;
  onScreen: PublicStatute;
  onScreenBlocks: readonly Block[] | null;
  onShowChange: (show: StatuteCompareShow) => void;
  other: PublicStatuteVersion;
  show: StatuteCompareShow;
};

/**
 * The whole act. The consolidation on screen is already in memory; only the
 * other one is read, once the reader asks for the comparison.
 */
const ActComparison = ({
  frame,
  onScreen,
  onScreenBlocks,
  onShowChange,
  other,
  show,
}: ActComparisonProps) => {
  const t = useTranslations();
  const showUnchangedId = useId();
  const { data, isError } = useQuery(statuteOptions(other.id));
  // One title for both sides: the masthead is found by the act's citation,
  // which no consolidation changes. The masthead the reader lifts out of the
  // text is not compared: it names the act, which both sides share, so it is
  // shown once, above the rows, when the reader asks for the unchanged text.
  const sides = orderSides({
    frame,
    onScreen: actCompareSide({
      blocks: onScreenBlocks,
      statuteTitle: onScreen.title,
    }),
    onScreenId: onScreen.id,
    other:
      data === undefined
        ? { type: "loading" }
        : actCompareSide({
            blocks: parseDocumentAst(data.documentAst)?.blocks ?? null,
            statuteTitle: onScreen.title,
          }),
  });
  const masthead =
    show === STATUTE_COMPARE_SHOW.all && onScreenBlocks !== null
      ? prepareStatuteReader({
          blocks: onScreenBlocks,
          statuteTitle: onScreen.title,
        }).masthead
      : null;

  return (
    <CompareFrameLayout
      actions={
        <Label
          className="text-xs font-normal sm:text-xs"
          htmlFor={showUnchangedId}
        >
          <Checkbox
            checked={show === STATUTE_COMPARE_SHOW.all}
            id={showUnchangedId}
            onCheckedChange={(checked) =>
              onShowChange(
                checked
                  ? STATUTE_COMPARE_SHOW.all
                  : STATUTE_COMPARE_SHOW.changed,
              )
            }
          />
          <span className="text-muted-foreground">
            {t("statutes.compareShowUnchanged")}
          </span>
        </Label>
      }
      frame={frame}
      title={t("statutes.compareTitle")}
    >
      <CompareBody
        failed={isError}
        frame={frame}
        masthead={masthead}
        show={show}
        sides={sides}
      />
    </CompareFrameLayout>
  );
};

type ProvisionComparisonProps = {
  frame: CompareFrame;
  onScreen: PublicStatute;
  onScreenBlocks: readonly Block[] | null;
  onWholeAct: () => void;
  other: PublicStatuteVersion;
  provision: string;
};

/**
 * One provision. The other consolidation's wording comes from the provision
 * read, so a comparison opened from a provision's history never downloads the
 * rest of the act; the on-screen side is narrowed by the same rule the API
 * applies. Either side may lack the provision altogether.
 */
const ProvisionComparison = ({
  frame,
  onScreen,
  onScreenBlocks,
  onWholeAct,
  other,
  provision,
}: ProvisionComparisonProps) => {
  const t = useTranslations();
  const { data, isError } = useQuery(
    provisionInVersionOptions({
      anchor: provision,
      day: onScreen.statusDay,
      documentId: other.id,
    }),
  );
  const scheme = statuteAnchorSchemeFor(onScreen.country);
  // Each side reads today, or the nearest day its own window holds.
  const applied =
    onScreenBlocks === null
      ? null
      : versionAnchors({
          blocks: onScreenBlocks,
          version: onScreen,
          wording: wordingToday(onScreen),
        })(provision);
  const heading =
    onScreenBlocks === null || applied === null
      ? undefined
      : anchorsRead(applied)
          .map((anchor) =>
            resolveDocumentHeadingAnchor(
              { blocks: onScreenBlocks, scheme },
              anchor,
            ),
          )
          .find((printed) => printed !== null);
  const sides = orderSides({
    frame,
    onScreen:
      applied === null
        ? { type: "unstructured" }
        : provisionCompareSide({
            blocks: onScreenBlocks,
            provision: applied,
            scheme,
          }),
    onScreenId: onScreen.id,
    other: otherProvisionSide(data),
  });
  const onScreenDates =
    applied?.type === "undetermined"
      ? applied.printed.map(({ anchorId, wording }) => ({
          anchorId,
          date: wording?.date ?? null,
          type: wording?.type ?? null,
        }))
      : [];
  const otherDates =
    data?.type === "wording" &&
    data.wording.wordingOnDay.status === "undetermined"
      ? data.wording.wordingOnDay.printed
      : [];
  const [olderDates, newerDates] =
    frame.newer.id === onScreen.id
      ? [otherDates, onScreenDates]
      : [onScreenDates, otherDates];

  return (
    <CompareFrameLayout
      actions={
        <Button onClick={onWholeAct} size="sm" variant="ghost">
          {t("statutes.compareWholeAct")}
        </Button>
      }
      frame={frame}
      title={
        heading === undefined
          ? t("statutes.compareTitle")
          : t("statutes.compareProvisionTitle", {
              provision: textWithGapEllipsis(lawBlockText(heading)),
            })
      }
    >
      {olderDates.length + newerDates.length > 0 && (
        <div className="grid grid-cols-1 gap-x-8 px-4 py-1.5 md:grid-cols-2 md:px-8">
          <CompareWordingDates dates={olderDates} version={frame.older} />
          <CompareWordingDates dates={newerDates} version={frame.newer} />
        </div>
      )}
      <CompareBody
        failed={isError}
        frame={frame}
        masthead={null}
        show={STATUTE_COMPARE_SHOW.all}
        sides={sides}
      />
    </CompareFrameLayout>
  );
};

type CompareWordingDatesProps = {
  dates: readonly {
    anchorId: string;
    date: string | null;
    type: "from" | "until" | null;
  }[];
  version: PublicStatuteVersion;
};

/** The dates of the wordings one side shows because its day settles on none. */
const CompareWordingDates = ({ dates, version }: CompareWordingDatesProps) => {
  const format = useFormatter();
  return (
    <div className="min-w-0">
      {/* Stacked, the dates name the version they belong to. */}
      {dates.length > 0 && (
        <p className="text-muted-foreground text-xs md:hidden">
          {formatValidityDate(version.versionValidFrom, format)}
        </p>
      )}
      {dates.map(({ anchorId, date, type }) => (
        <PrintedWordingRange
          end={legislationWindowEnd(version)}
          date={date}
          key={anchorId}
          type={type}
        />
      ))}
    </div>
  );
};

/** The provision read's answer: still loading, its wording, or why there is none. */
const otherProvisionSide = (
  data: ProvisionInVersion | undefined,
): CompareSideState => {
  if (data === undefined) {
    return { type: "loading" };
  }
  if (data.type !== "wording") {
    return data;
  }
  // The contract leaves the marks out where nothing around is missing.
  const { otherGaps: gapsAround = [] } = data.wording;
  return provisionWordingSide({ ...data.wording, gapsAround });
};

type CompareFrameLayoutProps = {
  actions: ReactNode;
  children: ReactNode;
  frame: CompareFrame;
  title: string;
};

/**
 * The comparison's chrome stays put and only the rows scroll: the column
 * heads are what make a row far down the act legible. One row: each version
 * heads its own column, and the controls end the newer one's. Zoom floats in
 * the rows' corner, as in every reader.
 */
const CompareFrameLayout = ({
  actions,
  children,
  frame,
  title,
}: CompareFrameLayoutProps) => {
  const t = useTranslations();
  const { textScale } = frame;

  return (
    // Pinned to the reader pane rather than sized by percentage: the pane's
    // height is not definite for every ancestor chain, and an unbounded frame
    // lets the page scroll around the list's own scroll area.
    <section aria-label={title} className="absolute inset-0 flex flex-col">
      <h2 className="sr-only">{title}</h2>
      <div className="px-4 md:px-8">
        <div className="grid grid-cols-1 items-center gap-x-8 border-b py-1.5 md:grid-cols-2">
          {/* Stacked, every cell names its own version instead. */}
          <div className="min-w-0 max-md:hidden">
            <CompareVersionPicker
              frame={frame}
              other={frame.newer}
              shown={frame.older}
            />
          </div>
          <div className="flex min-w-0 items-center justify-between gap-3">
            <div className="min-w-0 max-md:hidden">
              <CompareVersionPicker
                frame={frame}
                other={frame.older}
                shown={frame.newer}
              />
            </div>
            <div className="ms-auto flex shrink-0 items-center gap-1">
              {actions}
              <Button
                aria-label={t("statutes.compareClose")}
                onClick={frame.onClose}
                size="icon-xs"
                title={t("statutes.compareClose")}
                variant="ghost"
              >
                <XIcon className="size-3.5" />
              </Button>
            </div>
          </div>
        </div>
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col">
        {/* The rows, and only the rows, take the reader's text size. */}
        <div className="flex min-h-0 flex-1 flex-col" {...textScale.rootProps}>
          {children}
        </div>
      </div>
    </section>
  );
};

type CompareVersionPickerProps = {
  frame: CompareFrame;
  /** The version the column shows. */
  shown: PublicStatuteVersion;
  /** The other column's version, which this one cannot also show. */
  other: PublicStatuteVersion;
};

/**
 * A column's head, which picks the version the column shows. Only a version
 * with an opening day can be compared: the comparison is addressed by it.
 */
const CompareVersionPicker = ({
  frame,
  other,
  shown,
}: CompareVersionPickerProps) => {
  const t = useTranslations();
  const { versionRange } = useStatuteWindowFormat();
  const comparable = frame.versions.filter(
    (version) => version.id === shown.id || version.versionValidFrom !== null,
  );

  return (
    <Select
      onValueChange={(value) => {
        const picked = comparable.find((version) => version.id === value);
        if (picked !== undefined && picked.id !== shown.id) {
          frame.onPick(shown, picked);
        }
      }}
      value={shown.id}
    >
      <SelectTrigger
        aria-label={t("common.version")}
        className="w-auto max-w-full min-w-0"
        size="sm"
      >
        <StatuteValidityIndicator
          expression={shown}
          status={shown.status}
          statusDay={shown.statusDay}
          validFrom={shown.versionValidFrom}
          validTo={shown.versionValidTo}
        />
      </SelectTrigger>
      <SelectPopup>
        {comparable.map((version) => {
          const range = versionRange(version, {
            validFrom: version.versionValidFrom,
            end: legislationWindowEnd(version),
          });
          const ineligibleLabel = ineligibleExpressionLabelKey(version);
          return (
            <SelectItem
              disabled={version.id === other.id}
              key={version.id}
              value={version.id}
            >
              {ineligibleLabel === null
                ? range
                : t("statutes.ineligibleVersion", {
                    label: t(ineligibleLabel),
                    range,
                  })}
            </SelectItem>
          );
        })}
      </SelectPopup>
    </Select>
  );
};

type CompareBodyProps = {
  failed: boolean;
  frame: CompareFrame;
  /** The act's front matter, set above the rows; null to leave it out. */
  masthead: StatuteMastheadData | null;
  show: StatuteCompareShow;
  sides: PairedCompareSides;
};

const CompareBody = ({
  failed,
  frame,
  masthead,
  show,
  sides,
}: CompareBodyProps) => {
  const t = useTranslations();

  if (failed) {
    return <CompareMessage>{t("statutes.compareUnavailable")}</CompareMessage>;
  }

  switch (sides.type) {
    case "loading":
      return <CompareSkeleton />;
    case "unstructured":
      return (
        <CompareMessage>{t("statutes.compareUnstructured")}</CompareMessage>
      );
    case "neither":
      return sides.older === "absent" && sides.newer === "absent" ? (
        <CompareMessage>{t("statutes.compareProvisionNeither")}</CompareMessage>
      ) : (
        <>
          <CompareGapLines frame={frame} gapsAround={sides.gapsAround} />
          <UnpairedComparison frame={frame} sides={sides} />
        </>
      );
    case "olderOnly":
    case "newerOnly":
      return (
        <>
          <CompareGapLines frame={frame} gapsAround={sides.gapsAround} />
          <UnpairedComparison frame={frame} sides={sides} />
        </>
      );
    case "both":
      return (
        <>
          <CompareGapLines frame={frame} gapsAround={sides.gapsAround} />
          <TwoSidedComparison
            frame={frame}
            masthead={masthead}
            show={show}
            sides={sides}
          />
        </>
      );
    default:
      sides satisfies never;
      return panic("Unhandled comparison sides");
  }
};

const SideGapLines = ({
  gaps,
  version,
}: {
  gaps: readonly GapElsewhere[];
  version: CompareFrame["older"];
}) => (
  <div className="min-w-0">
    {gaps.length > 0 && (
      <>
        <VersionName version={version} />
        <GapsAroundLines gaps={gaps} />
      </>
    )}
  </div>
);

/**
 * What is missing in each version, above its column. It stands outside the
 * rows, which scroll and may leave out every block that did not change.
 */
const CompareGapLines = ({
  frame,
  gapsAround: { newer, older },
}: {
  frame: CompareFrame;
  gapsAround: CompareGapsAround;
}) =>
  older.length + newer.length === 0 ? null : (
    <div className="grid grid-cols-1 gap-x-8 gap-y-1 px-4 py-1.5 md:grid-cols-2 md:px-8">
      <SideGapLines gaps={older} version={frame.older} />
      <SideGapLines gaps={newer} version={frame.newer} />
    </div>
  );

type TwoSidedComparisonProps = {
  frame: CompareFrame;
  masthead: StatuteMastheadData | null;
  show: StatuteCompareShow;
  sides: Extract<PairedCompareSides, { type: "both" }>;
};

const TwoSidedComparison = ({
  frame,
  masthead,
  show,
  sides,
}: TwoSidedComparisonProps) => {
  const t = useTranslations();
  const compared = compareStatuteBlocks({
    ...sides,
    adapter: statuteComparisonAdapter,
  });

  if (compared.isErr()) {
    return <CompareMessage>{t("statutes.compareUnavailable")}</CompareMessage>;
  }

  const groups = visibleCompareGroups(groupCompareRows(compared.value), show);

  if (groups.length === 0) {
    return <CompareMessage>{t(noChangesMessageKey(sides))}</CompareMessage>;
  }

  return (
    <VirtualCompareGroups
      frame={{
        ...frame,
        mayLack: {
          older: mayLackText({
            blocks: sides.older,
            gapsAround: sides.gapsAround.older,
          }),
          newer: mayLackText({
            blocks: sides.newer,
            gapsAround: sides.gapsAround.newer,
          }),
        },
        targets: {
          older: documentTargets(sides.older),
          newer: documentTargets(sides.newer),
        },
      }}
      groups={groups}
      masthead={masthead}
    />
  );
};

type FlashedRow = {
  key: string;
  /** Bumped per jump, so jumping to the same row again replays the flash. */
  nonce: number;
};

type ComparisonFrame = CompareFrame & {
  /** Whether what only the other side prints may be in this one's missing text. */
  mayLack: Record<"older" | "newer", boolean>;
  targets: Record<"older" | "newer", ReturnType<typeof documentTargets>>;
};

type VirtualCompareGroupsProps = {
  frame: ComparisonFrame;
  groups: readonly StatuteCompareGroup[];
  masthead: StatuteMastheadData | null;
};

type LineMetrics = {
  charsPerLine: number;
  /** Between the lines a break starts, on top of the line itself. */
  lineGap: number;
  lineHeight: number;
};

const LINE_METRICS = {
  heading: {
    charsPerLine: HEADING_CHARS_PER_LINE,
    lineGap: HEADING_LINE_GAP_PX,
    lineHeight: HEADING_LINE_HEIGHT_PX,
  },
  paragraph: {
    charsPerLine: CHARS_PER_LINE,
    lineGap: 0,
    lineHeight: LINE_HEIGHT_PX,
  },
} as const satisfies Record<StatuteCompareRow["type"], LineMetrics>;

const estimateSideHeight = (
  side: StatuteCompareSide | null,
  metrics: LineMetrics,
): number => {
  if (side === null) {
    return 0;
  }
  const lines = side.segments
    .map((segment) => segment.text)
    .join("")
    .split("\n");
  const wrapped = lines.reduce(
    (count, line) =>
      count + Math.max(1, Math.ceil(line.length / metrics.charsPerLine)),
    0,
  );

  return wrapped * metrics.lineHeight + (lines.length - 1) * metrics.lineGap;
};

const estimateRowHeight = (row: StatuteCompareRow): number => {
  const metrics = LINE_METRICS[row.type];

  return (
    ROW_GAP_PX +
    Math.max(
      estimateSideHeight(row.before, metrics),
      estimateSideHeight(row.after, metrics),
    )
  );
};

const estimateGroupHeight = (group: StatuteCompareGroup | undefined): number =>
  GROUP_PADDING_PX +
  (group?.rows.reduce((height, row) => height + estimateRowHeight(row), 0) ??
    0);

/**
 * The rows, one virtual item per provision. A whole act listed in full is
 * thousands of rows, so only the provisions near the viewport are mounted;
 * the browser's find therefore only reaches what is on screen.
 */
const VirtualCompareGroups = ({
  frame,
  groups,
  masthead,
}: VirtualCompareGroupsProps) => {
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(
    null,
  );
  // The masthead scrolls with the rows, so the list starts below it; the
  // virtualizer is told its height to place the rows after it. Observed, not
  // read once: the masthead rewraps as the pane narrows or widens.
  const [mastheadElement, setMastheadElement] = useState<HTMLDivElement | null>(
    null,
  );
  const mastheadHeight = useLayoutMeasurement(
    mastheadElement,
    (element) => element.offsetHeight,
    [],
    0,
  );
  const [flashed, setFlashed] = useState<FlashedRow | null>(null);
  const locations = locateCompareRows(groups);
  const virtualizer = useVirtualizer({
    count: groups.length,
    enabled: scrollElement !== null,
    estimateSize: (index) => estimateGroupHeight(groups.at(index)),
    getItemKey: (index) => groups.at(index)?.key ?? index,
    getScrollElement: () => scrollElement,
    overscan: GROUP_OVERSCAN,
    scrollMargin: mastheadHeight,
  });
  const items = virtualizer.getVirtualItems();
  // Item offsets include the scroll margin; the spacers sit below the
  // masthead, so they measure from where the list starts.
  const paddingTop = (items.at(0)?.start ?? mastheadHeight) - mastheadHeight;
  const paddingBottom =
    virtualizer.getTotalSize() -
    ((items.at(-1)?.end ?? mastheadHeight) - mastheadHeight);

  const jumpTo = (rowKey: string) => {
    const location =
      locations.get(rowKey) ?? panic("A move points at a row not listed");
    virtualizer.scrollToIndex(location.groupIndex, { align: "center" });
    setFlashed((previous) => ({
      key: rowKey,
      nonce: (previous?.nonce ?? 0) + 1,
    }));
  };

  return (
    <ScrollArea
      axis="vertical"
      className="min-h-0 flex-1"
      viewportRef={setScrollElement}
    >
      <article
        className={cn(
          LEGAL_TEXT_CLASS_NAME,
          "reader-statute text-card-foreground mx-auto w-full px-4 pb-16 text-start md:px-8",
        )}
        style={READER_STYLE}
      >
        {/* The floating zoom bar owns the top corner, so the list starts
            below it; the clearance is measured with the masthead. */}
        <div
          className={cn("flow-root", VIEWER_OVERLAY_BAR_TOP_CLEARANCE)}
          ref={setMastheadElement}
        >
          {masthead === null ? null : <StatuteMasthead masthead={masthead} />}
        </div>
        <div aria-hidden="true" style={{ height: paddingTop }} />
        {items.map((item) => {
          const group = groups.at(item.index);

          if (group === undefined) {
            return null;
          }

          return (
            <div
              className="py-3"
              data-index={item.index}
              key={item.key}
              ref={virtualizer.measureElement}
            >
              {group.rows.map((row) => (
                <CompareRow
                  flashNonce={flashed?.key === row.key ? flashed.nonce : null}
                  frame={frame}
                  key={row.key}
                  layout={GROUP_LAYOUT[group.status]}
                  locations={locations}
                  onJump={jumpTo}
                  row={row}
                />
              ))}
            </div>
          );
        })}
        <div aria-hidden="true" style={{ height: paddingBottom }} />
      </article>
    </ScrollArea>
  );
};

/**
 * How a row is set: once down the middle (`shared`), or each version in its
 * own column (`split`).
 */
type CompareRowLayout = "shared" | "split";

/**
 * Decided per provision, not per row: a provision that changed anywhere is
 * read side by side whole, its unchanged paragraphs and letters included, so
 * the reader never loses which column a changed letter belongs to. Only a
 * provision both versions share is said once.
 */
const GROUP_LAYOUT = {
  changed: "split",
  unchanged: "shared",
} as const satisfies Record<StatuteCompareGroup["status"], CompareRowLayout>;

type CompareRowProps = {
  /** Set while this row is the one a move jumped to. */
  flashNonce: number | null;
  frame: ComparisonFrame;
  layout: CompareRowLayout;
  locations: ReadonlyMap<string, CompareRowLocation>;
  onJump: (rowKey: string) => void;
  row: StatuteCompareRow;
};

const CompareRow = ({
  flashNonce,
  frame,
  layout,
  locations,
  onJump,
  row,
}: CompareRowProps) => {
  const cells = (
    <RowCells
      frame={frame}
      layout={layout}
      locations={locations}
      onJump={onJump}
      row={row}
    />
  );

  // Remounting on each jump restarts the flash animation.
  return flashNonce === null ? (
    <div className="grid grid-cols-1 gap-x-8 gap-y-1 py-1 md:grid-cols-2">
      {cells}
    </div>
  ) : (
    <div
      className="grid grid-cols-1 gap-x-8 gap-y-1 py-1 md:grid-cols-2"
      data-highlight=""
      key={flashNonce}
    >
      {cells}
    </div>
  );
};

const RowCells = ({
  frame,
  layout,
  locations,
  onJump,
  row,
}: Omit<CompareRowProps, "flashNonce">) => {
  switch (layout) {
    case "shared":
      return (
        <div className="md:col-span-2 md:mx-auto md:w-1/2">
          <CompareCell
            frame={frame}
            locations={locations}
            onJump={onJump}
            row={row}
            side="newer"
          />
        </div>
      );
    case "split":
      return (
        <>
          <CompareCell
            frame={frame}
            locations={locations}
            onJump={onJump}
            row={row}
            side="older"
          />
          <CompareCell
            frame={frame}
            locations={locations}
            onJump={onJump}
            row={row}
            side="newer"
          />
        </>
      );
    default:
      layout satisfies never;
      return panic("Unhandled comparison row layout");
  }
};

type CompareCellProps = {
  frame: ComparisonFrame;
  locations: ReadonlyMap<string, CompareRowLocation>;
  onJump: (rowKey: string) => void;
  row: StatuteCompareRow;
  side: "older" | "newer";
};

const CompareCell = ({
  frame,
  locations,
  onJump,
  row,
  side,
}: CompareCellProps) => {
  const t = useTranslations();
  const version = side === "older" ? frame.older : frame.newer;
  const wording = side === "older" ? row.before : row.after;

  if (wording !== null) {
    const [counterpart, otherSide] =
      side === "older"
        ? ([row.after, "newer"] as const)
        : ([row.before, "older"] as const);
    // Words the other version may have lost are not marked as added or struck.
    const settled =
      counterpart !== null || row.move !== null || !frame.mayLack[otherSide];
    return (
      <div className="min-w-0">
        <VersionName version={version} />
        <div>
          {row.move === null ? null : (
            <span className="text-muted-foreground text-xs">
              {t("statutes.compareMoved")}
            </span>
          )}
          <ReaderDocumentTargets value={frame.targets[side]}>
            <ReaderBlocks
              language={frame.language}
              side={settled ? wording : unmarkedSide(wording.blocks)}
              statuteAnchors={frame.statuteAnchors}
            />
          </ReaderDocumentTargets>
        </div>
      </div>
    );
  }

  if (row.move !== null) {
    const here =
      locations.get(row.key) ?? panic("A listed row has no location");
    const there =
      locations.get(row.move.counterpartKey) ??
      panic("A move points at a row not listed");

    const { counterpartKey } = row.move;

    return (
      <div className="min-w-0">
        <VersionName version={version} />
        <MoveMarker
          end={row.move.end}
          onJump={() => onJump(counterpartKey)}
          provision={there.provision}
          upward={there.groupIndex < here.groupIndex}
        />
      </div>
    );
  }

  return (
    <div className="bg-muted-subtle min-h-6 rounded-md">
      <VersionName version={version} />
      <span className="sr-only">
        {t(
          frame.mayLack[side]
            ? "statutes.compareProvisionUnknown"
            : "statutes.compareAbsent",
        )}
      </span>
    </div>
  );
};

/**
 * One side's blocks, set by the reader's own renderer with the diff marked
 * inside them. The reader spaces blocks by their own margins, which in a
 * cell would stack onto the row's; the row keeps the rhythm instead, and a
 * cell holding several blocks (a paragraph split in two) spaces them as the
 * reader spaces paragraphs.
 */
const ReaderBlocks = ({
  language,
  side,
  statuteAnchors,
}: {
  /** The act's language; the chrome around the cell is the reader's own. */
  language: string;
  side: StatuteCompareSide;
  statuteAnchors: StatuteAnchorScheme;
}) => (
  <div
    className="flex flex-col gap-[var(--reader-paragraph-gap)] *:my-0"
    {...documentLanguageProps(language)}
  >
    {markSide(side).map(({ block, rangesByPieceId }) => (
      <StatuteBlock
        anchorPresentation="embedded"
        block={block}
        key={block.id}
        rangesByPieceId={rangesByPieceId}
        statuteAnchors={statuteAnchors}
      />
    ))}
  </div>
);

/** What a move's marker says at each end, with and without a provision to name. */
const MOVE_LABEL_KEYS = {
  source: {
    named: "statutes.compareMovedTo",
    unnamed: "statutes.compareMovedToElsewhere",
  },
  target: {
    named: "statutes.compareMovedFrom",
    unnamed: "statutes.compareMovedFromElsewhere",
  },
} as const satisfies Record<
  StatuteCompareMove["end"],
  { named: TranslationKey; unnamed: TranslationKey }
>;

type MoveMarkerProps = {
  end: StatuteCompareMove["end"];
  onJump: () => void;
  provision: string | null;
  upward: boolean;
};

/** Where a moved paragraph went, or came from, and a way to go there. */
const MoveMarker = ({ end, onJump, provision, upward }: MoveMarkerProps) => {
  const t = useTranslations();
  const Arrow = upward ? ArrowUpIcon : ArrowDownIcon;
  const keys = MOVE_LABEL_KEYS[end];
  const label =
    provision === null ? t(keys.unnamed) : t(keys.named, { provision });

  return (
    <Button onClick={onJump} size="sm" variant="outline">
      <Arrow className="size-3.5" />
      {label}
    </Button>
  );
};

/**
 * Side by side, the column heads name the versions and this stays for screen
 * readers; stacked, the heads are gone and every cell shows it.
 */
const VersionName = ({ version }: { version: PublicStatuteVersion }) => {
  const { wordingSince } = useStatuteWindowFormat();
  const end = legislationWindowEnd(version);
  if (version.versionValidFrom === null && end.type !== "stated-until") {
    return null;
  }

  return (
    <span className="text-muted-foreground text-2xs block md:sr-only">
      {wordingSince({ validFrom: version.versionValidFrom, end })}
    </span>
  );
};

/** Blocks set as they are printed, without a mark of what changed. */
const unmarkedSide = (blocks: readonly Block[]): StatuteCompareSide => ({
  blocks,
  segments: [{ type: "equal", text: compareText(blocks) }],
});

const ABSENCE_MESSAGE_KEYS = {
  olderOnly: "statutes.compareNoLongerPresent",
  newerOnly: "statutes.compareAddedLater",
  neither: "statutes.compareAbsent",
} as const satisfies Record<UnpairedSides["type"], TranslationKey>;

type UnpairedSides = Extract<
  PairedCompareSides,
  { type: "olderOnly" | "newerOnly" | "neither" }
>;

type UnpairedCellProps = {
  frame: CompareFrame;
  /** What the side prints, or why it prints nothing. */
  side: readonly Block[] | ProvisionAbsence["type"];
  type: UnpairedSides["type"];
  version: PublicStatuteVersion;
};

const UnpairedCell = ({ frame, side, type, version }: UnpairedCellProps) => {
  const t = useTranslations();
  return (
    <div className="min-w-0">
      <VersionName version={version} />
      {typeof side === "string" ? (
        <p className="text-muted-foreground bg-muted-subtle rounded-md p-3 text-sm">
          {t(
            side === "absent"
              ? ABSENCE_MESSAGE_KEYS[type]
              : "statutes.compareProvisionUnknown",
          )}
        </p>
      ) : (
        <ReaderDocumentTargets value={documentTargets(side)}>
          <ReaderBlocks
            language={frame.language}
            side={unmarkedSide(side)}
            statuteAnchors={frame.statuteAnchors}
          />
        </ReaderDocumentTargets>
      )}
    </div>
  );
};

/**
 * A provision the two consolidations do not both print: its wording where it
 * is printed, and on the other side a plain statement, rather than a diff
 * that would mark every word as inserted or deleted. The statement says it
 * was not there only where the version cannot have it in missing text.
 */
const UnpairedComparison = ({
  frame,
  sides,
}: {
  frame: CompareFrame;
  sides: UnpairedSides;
}) => (
  <ScrollArea axis="vertical" className="min-h-0 flex-1">
    <article
      className={cn(
        LEGAL_TEXT_CLASS_NAME,
        "reader-statute text-card-foreground mx-auto grid w-full grid-cols-1 gap-x-8 gap-y-3 px-4 pb-16 text-start md:grid-cols-2 md:px-8",
        VIEWER_OVERLAY_BAR_TOP_CLEARANCE,
      )}
      style={READER_STYLE}
    >
      <UnpairedCell
        frame={frame}
        side={sides.older}
        type={sides.type}
        version={frame.older}
      />
      <UnpairedCell
        frame={frame}
        side={sides.newer}
        type={sides.type}
        version={frame.newer}
      />
    </article>
  </ScrollArea>
);

const CompareMessage = ({ children }: { children: ReactNode }) => (
  <p className="text-muted-foreground py-16 text-center text-sm">{children}</p>
);

const CompareNotice = ({
  children,
  onClose,
}: {
  children: ReactNode;
  onClose: () => void;
}) => {
  const t = useTranslations();

  return (
    <div className="flex flex-col items-center gap-3 py-16 text-center">
      <p className="text-muted-foreground text-sm">{children}</p>
      <Button onClick={onClose} size="sm" variant="outline">
        {t("statutes.compareClose")}
      </Button>
    </div>
  );
};

const CompareSkeleton = () => (
  <div className="mx-auto flex w-full flex-col gap-4 px-4 py-3 md:px-8">
    {SKELETON_ROWS.map((key) => (
      <div
        className="grid grid-cols-1 gap-x-8 gap-y-2 md:grid-cols-2"
        key={key}
      >
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
      </div>
    ))}
  </div>
);
