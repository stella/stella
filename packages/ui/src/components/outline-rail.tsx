/**
 * Outline navigation: an embedded panel, a host-owned rail, or a disclosure.
 *
 * Embedded presentations fill their host track. The standalone disclosure
 * owns a thin column of ticks; hovering, focusing, or tapping the column
 * reveals the collapsible tree. Click a tick or a row to jump.
 *
 * Generic over the position source: callers supply `resolvePct` (vertical % for
 * a tick) and `onJump`. Active tracking is derived from `resolvePct` by default,
 * or driven externally via the controlled `activeId` prop (e.g. a virtualised
 * editor that measures rendered anchors itself).
 */

"use client";

import {
  type ComponentProps,
  type ComponentType,
  type CSSProperties,
  memo,
  type PropsWithChildren,
  type ReactElement,
  type ReactNode,
  type RefObject,
  useCallback,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { Temporal } from "temporal-polyfill/full";

import { useObservedValue } from "../effects/dom";
import {
  useExternalSyncEffect,
  useLatest,
  useLayoutSyncEffect,
  useMountEffect,
} from "../effects/effects";
import { containedEventHandler } from "../hooks/use-contained-handler";
import { ChevronRightIcon as ChevronRight } from "../icons";
import { DOCUMENT_PANEL_SAFE_BOTTOM } from "../lib/panel-inset";
import { POPOVER_SURFACE_CLASS_NAME } from "../lib/popover-surface";
import { TOUCH_TARGET_CLASS } from "../lib/touch-target";
import { cn } from "../lib/utils";
import { ReviewAuthorAvatar } from "../review/review-author-avatar";
import { AttributedName, nameWithAuthor } from "./attributed-name";
import type { NameAuthor } from "./attributed-name";
import { DirectionalIcon } from "./directional-icon";
import {
  reconcileOutlineItems,
  retainOutlineIdSet,
} from "./outline-rail.logic";
import { ScrollArea } from "./scroll-area";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./tooltip";
import { isTextOverflowing, TruncatedText } from "./truncated-text";

/**
 * How prominently an entry reads next to the entries around it. A caller
 * that ranks its entries (a list of search results) steps the near-misses
 * back to `secondary`, so the answer it put first is the row the eye lands on.
 */
export const OUTLINE_EMPHASIS = {
  primary: "primary",
  secondary: "secondary",
} as const;

export type OutlineEmphasis =
  (typeof OUTLINE_EMPHASIS)[keyof typeof OUTLINE_EMPHASIS];

export type OutlineItem = {
  id: string;
  label: string;
  /** What the entry contains, after the label that names it. The label
   *  stays whole; the title is what truncates when the row is narrow. */
  title?: string;
  /** Nesting depth among included items; drives indent + tick taper. */
  level: number;
  /** Optional trailing annotation in the panel (e.g. a page number or a
   *  provision range); never truncated. */
  meta?: string;
  /** Optional CSS custom-property name colouring this entry's tick + chip
   *  (e.g. "--option-blue"). Defaults to the neutral foreground. */
  color?: string;
  /** How prominently the row reads. Defaults to `primary`. */
  emphasis?: OutlineEmphasis;
  /** The people the entry is about. Its tick stays a tick and shows them on
   *  hover or focus; an entry with people stays on the rail however dense the
   *  outline gets. */
  portraits?: readonly OutlinePortrait[];
  /** Where the portraits come from, said under them in the tick's card. */
  portraitCredit?: string;
  /** A model wrote the entry's words: the translated label that says so. An
   *  entry the document printed carries none. */
  ai?: NameAuthor;
};

/** A person an entry is about; `image` null draws their initials. */
export type OutlinePortrait = {
  image: string | null;
  name: string;
};

/** Names for the controls that open and close a branch of the outline. */
export type OutlineRailLabels = {
  /** Names the control that opens the branch under `entry`. */
  expand: (entry: string) => string;
  /** Names the control that closes the branch under `entry`. */
  collapse: (entry: string) => string;
};

/** What the host's own control needs to open the panel and take focus back. */
export type OutlineRailTrigger = Required<
  Pick<
    ComponentProps<"button">,
    "aria-controls" | "aria-expanded" | "onClick" | "onPointerDown"
  >
> & { ref: (element: HTMLButtonElement | null) => void };

export type OutlineRailProps = {
  items: OutlineItem[];
  /** Keep the object stable (module scope or memo): the tree is memoized. */
  labels: OutlineRailLabels;
  scrollContainerRef: RefObject<HTMLElement | null>;
  /** Vertical position (0–100) of an item's tick. Return null to drop it. */
  resolvePct: (id: string, container: HTMLElement) => number | null;
  /** Caller performs the scroll/navigation. */
  onJump: (id: string, container: HTMLElement) => void;
  /** Controlled active id; when omitted, derived from `resolvePct`. */
  activeId?: string | null;
  /** Pinned at the top of the panel, above the tree (e.g. a jump field).
   *  Supplying one also keeps the panel mounted when `items` is short, so a
   *  filter that narrows the tree to nothing cannot take its own control
   *  away; the caller decides whether the document has an outline at all. */
  header?: ReactNode;
  /** Name a trailing annotation for assistive technology and its tooltip. */
  formatMetaLabel?: (meta: string) => string;
  /** The mark of an entry with `ai`, from the host's owner of it; its plain
   *  label by default. A stable function: the rows are memoized. */
  renderAiMark?: (label: string) => ReactElement;
  /** A control elsewhere on the page that opens the same panel, placed by the
   *  host (a portal into its top bar) and absent when there is no panel. Focus
   *  moves into the list; Escape or a chosen entry closes it and returns. A
   *  stable component: a new one would mount again and lose the focus. */
  Trigger?: ComponentType<OutlineRailTrigger>;
  /** Depth from which entries start collapsed. Their ancestors still open on
   *  their own while one of their descendants is active, so a deep outline
   *  reads as the chain down to where the reader is rather than as every
   *  branch at once. Omitted: everything starts expanded. */
  collapsedFromLevel?: number;
  /** `panel` and `rail` fill a host-owned track; `popover` owns its disclosure. */
  presentation?: "panel" | "rail" | "popover";
  /** A host that already reserves docked chrome passes zero. */
  bottomInset?: number;
  topOffset?: number;
  panelWidth?: number;
  ariaLabel?: string;
};

type TreeNode = { item: OutlineItem; children: TreeNode[] };

export const OUTLINE_CONTROL_MIN_SIZE = 32;
const OUTLINE_CONTROL_TARGET_CLASS = cn("relative", TOUCH_TARGET_CLASS);
const RAIL_WIDTH = OUTLINE_CONTROL_MIN_SIZE;
const PANEL_GAP = 6;
// Opened by the host's control, the panel hangs under the bar the control
// stands in: this far below it, its end edge in line with the bar's content.
const TRIGGERED_PANEL_GAP = 8;
const TRIGGERED_PANEL_INSET = 16;
// Kept free between the panel's longest height and what stands under it.
const PANEL_BLOCK_END_GAP = 24;
const TICK_BASE_WIDTH = 6;
const TICK_LEVEL_STEP = 2;
const TICK_MAX_LEVEL = 5;
// Cap visible ticks by pruning deeper levels; the popover still lists everything.
const RAIL_MAX_TICKS = 40;
// Sub-pixel slack when asking whether the panel can still scroll: a
// fractional scrollHeight would otherwise leave a wheel stuck at an edge that
// reads as one pixel short of its own end.
const WHEEL_EDGE_TOLERANCE = 1;
// How long the pointer rests on the tick strip before the panel opens. A
// pointer crossing the strip on its way elsewhere (the scrollbar, a control
// beside it) passes in less, so only a reader who stops there opens it.
// Focus and a click open it at once.
const HOVER_OPEN_DWELL_MS = 150;
// Marks the active row for the reveal below: the rows are rendered by a
// recursive walk, so the one to scroll to is found in the committed DOM
// rather than held in a ref the walk would have to thread through.
const ACTIVE_ROW_ATTRIBUTE = "data-outline-active";
/** The part of a row that jumps, and that the arrow keys move between. */
const ENTRY_ATTRIBUTE = "data-outline-entry";

/** Each item's tick position, in % of the scroll height, by item id. */
type TickPositions = Readonly<Record<string, number>>;
const NO_TICK_POSITIONS: TickPositions = {};

/** The entry as one line of text: label, then its title when it has one. */
export const outlineEntryText = (item: OutlineItem): string =>
  item.title === undefined ? item.label : `${item.label} ${item.title}`;

/** The entry's whole name where the mark cannot stand beside it. */
const outlineEntryName = (item: OutlineItem): string =>
  nameWithAuthor(outlineEntryText(item), item.ai);

/** What a tick is called: short, unless its people are the entry. */
const outlineTickName = (item: OutlineItem): string =>
  item.portraits === undefined
    ? nameWithAuthor(item.label, item.ai)
    : outlineEntryName(item);

// A bench can write separately together. A panel row is one line, so it stands
// for them with a few faces; its text and the tick's card name everyone.
const MAX_ROW_PORTRAITS = 3;
// A portrait is published head and shoulders or fuller, so a small circle of
// its centre is clothing. Frame the top of the image, zoomed to the head.
const HEAD_FRAME_CLASS =
  "[&_img]:origin-[50%_26%] [&_img]:scale-200 [&_img]:object-top";

/** A row's faces, decorative: the row's text carries the names. */
const OutlineRowPortraits = ({
  portraits,
}: {
  portraits: readonly OutlinePortrait[];
}) => (
  <span aria-hidden className="overlap-stack overlap-stack-1.5 me-1.5 shrink-0">
    {portraits.slice(0, MAX_ROW_PORTRAITS).map((portrait) => (
      <ReviewAuthorAvatar
        className={cn("size-6", HEAD_FRAME_CLASS)}
        fallbackClassName="text-[length:var(--text-3xs)]"
        image={portrait.image}
        key={portrait.name}
        name={portrait.name}
      />
    ))}
  </span>
);

/** What a tick with people opens: each of them, face and name. The tick's
 *  accessible name already says all this, so the card adds only the faces. */
const OutlinePeopleCard = ({
  credit,
  portraits,
  title,
}: {
  credit: string | undefined;
  portraits: readonly OutlinePortrait[];
  title: string | undefined;
}) => (
  <span className="flex max-w-64 flex-col gap-2 py-1">
    {title !== undefined && (
      <span className="text-muted-foreground">{title}</span>
    )}
    <span className="flex flex-col gap-2">
      {portraits.map((portrait) => (
        <span
          className="flex items-center gap-2 font-medium"
          key={portrait.name}
        >
          <ReviewAuthorAvatar
            aria-hidden
            className={cn("size-10", HEAD_FRAME_CLASS)}
            image={portrait.image}
            name={portrait.name}
          />
          {portrait.name}
        </span>
      ))}
    </span>
    {credit !== undefined && (
      <span className="text-muted-foreground text-2xs">{credit}</span>
    )}
  </span>
);

const tickWidth = (level: number): number => {
  const clamped = Math.min(Math.max(level, 0), TICK_MAX_LEVEL);
  return TICK_BASE_WIDTH + (TICK_MAX_LEVEL - clamped) * TICK_LEVEL_STEP;
};

const buildTree = (items: OutlineItem[]): TreeNode[] => {
  const roots: TreeNode[] = [];
  const stack: TreeNode[] = [];
  for (const item of items) {
    const node: TreeNode = { item, children: [] };
    let parent = stack.at(-1);
    while (parent && parent.item.level >= item.level) {
      stack.pop();
      parent = stack.at(-1);
    }
    if (parent) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
    stack.push(node);
  }
  return roots;
};

const tickHeight = (isHovered: boolean, isActive: boolean): number => {
  if (isHovered) {
    return 4;
  }
  if (isActive) {
    return 3;
  }
  return 2;
};

const tickBackground = (
  color: string | undefined,
  isHovered: boolean,
): string => {
  if (color !== undefined) {
    return `var(${color})`;
  }
  if (isHovered) {
    return "var(--option-blue)";
  }
  return "var(--color-foreground)";
};

const EMPHASIS_TEXT_CLASS = {
  primary: "text-foreground",
  secondary: "text-muted-foreground",
} as const satisfies Record<OutlineEmphasis, string>;

/**
 * Rows read in the regular foreground: an outline is text to be read, and a
 * greyed hierarchy is harder to scan than the document it maps. Weight, the
 * active row's fill and the muted trailing range carry the state instead.
 */
const rowTextClass = (isActive: boolean, emphasis: OutlineEmphasis): string =>
  isActive ? "text-foreground font-medium" : EMPHASIS_TEXT_CLASS[emphasis];

// Mirrored under RTL only while collapsed: the open state already rotates the
// chevron down, and mirroring that would tip it the wrong way.
const Chevron = ({ open }: { open: boolean }) => (
  <DirectionalIcon
    className={cn(
      "size-3 shrink-0 transition-transform duration-150",
      open ? "rotate-90" : "rotate-0",
    )}
    flip={!open}
    icon={ChevronRight}
  />
);

type OutlineRowProps = {
  item: OutlineItem;
  hasChildren: boolean;
  isCollapsed: boolean;
  isActive: boolean;
  isHovered: boolean;
  indent: number;
  /** The formatted meta label, so a caller's inline formatter cannot defeat
   *  the row's memo; absent, the meta renders as plain text. */
  metaLabel: string | undefined;
  renderAiMark: OutlineRailProps["renderAiMark"];
  /** The branch control's name; absent when the entry has no children. */
  toggleLabel: string | undefined;
  onJump: (id: string) => void;
  onToggle: (id: string, rowEl: HTMLElement | null) => void;
  onHover: (id: string | null) => void;
};

const OutlineRowView = ({
  item,
  hasChildren,
  isCollapsed,
  isActive,
  isHovered,
  indent,
  metaLabel,
  renderAiMark,
  toggleLabel,
  onJump,
  onToggle,
  onHover,
}: OutlineRowProps) => (
  <div
    className={cn(
      "flex items-center rounded-md pe-2.5",
      (isActive || isHovered) && "bg-accent",
    )}
    {...(isActive ? { [ACTIVE_ROW_ATTRIBUTE]: "" } : {})}
    onMouseEnter={() => onHover(item.id)}
    onMouseLeave={() => onHover(null)}
  >
    {hasChildren ? (
      <button
        aria-expanded={!isCollapsed}
        aria-label={toggleLabel}
        className={cn(
          "text-muted-foreground hover:text-foreground flex shrink-0 items-center justify-center",
          OUTLINE_CONTROL_TARGET_CLASS,
        )}
        style={{
          minWidth: OUTLINE_CONTROL_MIN_SIZE,
          minHeight: OUTLINE_CONTROL_MIN_SIZE,
          marginInlineStart: indent - 4,
        }}
        onClick={(event) =>
          onToggle(item.id, event.currentTarget.parentElement)
        }
        type="button"
      >
        <Chevron open={!isCollapsed} />
      </button>
    ) : (
      <span aria-hidden className="shrink-0" style={{ width: indent + 4 }} />
    )}
    {item.color && (
      <span
        aria-hidden
        className="me-1.5 size-1.5 shrink-0 rounded-full"
        style={{ background: `var(${item.color})` }}
      />
    )}
    {item.portraits !== undefined && (
      <OutlineRowPortraits portraits={item.portraits} />
    )}
    <AttributedName
      ai={item.ai}
      control={(content) => (
        <CutEntryHint text={outlineEntryName(item)}>
          <TooltipTrigger
            render={
              <button
                aria-current={isActive ? "true" : undefined}
                className={cn(
                  "text-desc flex min-w-0 flex-1 items-baseline gap-1.5 py-1.5 text-start leading-snug",
                  rowTextClass(
                    isActive,
                    item.emphasis ?? OUTLINE_EMPHASIS.primary,
                  ),
                )}
                onClick={() => onJump(item.id)}
                type="button"
                {...{ [ENTRY_ATTRIBUTE]: item.id }}
              />
            }
          >
            {content}
          </TooltipTrigger>
        </CutEntryHint>
      )}
      mark={(label) => renderAiMark?.(label) ?? <span>{label}</span>}
      markClassName="ps-2"
    >
      {item.title === undefined ? (
        <TruncatedText hint={false}>{item.label}</TruncatedText>
      ) : (
        <>
          <span className="shrink-0 font-medium">{item.label}</span>
          <TruncatedText className="font-normal" hint={false}>
            {item.title}
          </TruncatedText>
        </>
      )}
    </AttributedName>
    {item.meta !== undefined &&
      (metaLabel !== undefined ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                aria-label={metaLabel}
                className={cn(
                  "text-foreground-placeholder text-2xs shrink-0 tabular-nums",
                  OUTLINE_CONTROL_TARGET_CLASS,
                )}
                style={{
                  minWidth: OUTLINE_CONTROL_MIN_SIZE,
                  minHeight: OUTLINE_CONTROL_MIN_SIZE,
                }}
                onClick={() => onJump(item.id)}
                type="button"
              />
            }
          >
            {item.meta}
          </TooltipTrigger>
          <TooltipPopup>{metaLabel}</TooltipPopup>
        </Tooltip>
      ) : (
        <span className="text-foreground-placeholder text-2xs shrink-0 ps-2 tabular-nums">
          {item.meta}
        </span>
      ))}
  </div>
);

/**
 * The whole text of an entry the panel cuts. An entry that stands whole has
 * none: moving along the list, it would cover the entry before with a repeat.
 */
const CutEntryHint = ({
  children,
  text,
}: PropsWithChildren<{ text: string }>) => {
  const [open, setOpen] = useState(false);
  return (
    <Tooltip
      onOpenChange={(next, { trigger }) =>
        setOpen(
          next &&
            [
              ...(trigger?.querySelectorAll<HTMLElement>(
                '[data-slot="truncated-text"]',
              ) ?? []),
            ].some(isTextOverflowing),
        )
      }
      open={open}
    >
      {children}
      <TooltipPopup>{text}</TooltipPopup>
    </Tooltip>
  );
};

// One row of the panel tree, memoized on its own props: a change to one entry
// (its page number, the active or hovered entry) re-renders that row alone,
// while the tree around it is plain markup and stays cheap to rebuild.
const OutlineRow = memo(OutlineRowView);

type OutlineTreeProps = {
  tree: TreeNode[];
  collapsed: ReadonlySet<string>;
  toggled: ReadonlySet<string>;
  activeAncestorIds: ReadonlySet<string>;
  activeId: string | null;
  hoveredId: string | null;
  maxLevel: number;
  formatMetaLabel: ((meta: string) => string) | undefined;
  renderAiMark: OutlineRailProps["renderAiMark"];
  labels: OutlineRailLabels;
  onJump: (id: string) => void;
  onToggle: (id: string, rowEl: HTMLElement | null) => void;
  onHover: (id: string | null) => void;
};

const OutlineTreeView = ({
  tree,
  collapsed,
  toggled,
  activeAncestorIds,
  activeId,
  hoveredId,
  maxLevel,
  formatMetaLabel,
  renderAiMark,
  labels,
  onJump,
  onToggle,
  onHover,
}: OutlineTreeProps) => {
  const renderNode = (node: TreeNode): ReactNode => {
    const hasChildren = node.children.length > 0;
    const isCollapsed =
      collapsed.has(node.item.id) &&
      !(activeAncestorIds.has(node.item.id) && !toggled.has(node.item.id));
    return (
      <li key={node.item.id}>
        <OutlineRow
          hasChildren={hasChildren}
          indent={8 + Math.min(node.item.level, maxLevel) * 12}
          isActive={activeId === node.item.id}
          isCollapsed={isCollapsed}
          isHovered={hoveredId === node.item.id}
          item={node.item}
          metaLabel={
            node.item.meta === undefined
              ? undefined
              : formatMetaLabel?.(node.item.meta)
          }
          onHover={onHover}
          onJump={onJump}
          renderAiMark={renderAiMark}
          onToggle={onToggle}
          toggleLabel={
            hasChildren
              ? (isCollapsed ? labels.expand : labels.collapse)(
                  outlineEntryName(node.item),
                )
              : undefined
          }
        />
        {hasChildren && !isCollapsed && (
          <ul className="m-0 list-none p-0">{node.children.map(renderNode)}</ul>
        )}
      </li>
    );
  };
  return <ul className="m-0 list-none px-0 py-2">{tree.map(renderNode)}</ul>;
};

// The panel tree, memoized apart from the rail: the rail also re-renders when
// its host does and when tick positions move, none of which the tree shows.
const OutlineTree = memo(OutlineTreeView);

export const OutlineRail = ({
  items: itemsProp,
  labels,
  scrollContainerRef,
  resolvePct,
  onJump,
  activeId,
  header,
  formatMetaLabel,
  renderAiMark,
  Trigger,
  collapsedFromLevel,
  presentation = "popover",
  bottomInset,
  topOffset = 0,
  panelWidth = 300,
  ariaLabel = "Outline",
}: OutlineRailProps) => {
  // Callers rebuild their items on every change (an editor re-collects its
  // headings after each edit). Entries whose content is unchanged keep their
  // identity, so an update re-renders only the rows that changed, and one
  // that changed nothing renders no row at all.
  const [stableItems, setStableItems] = useState(itemsProp);
  const items = reconcileOutlineItems(stableItems, itemsProp);
  if (items !== stableItems) {
    setStableItems(items);
  }
  const [derivedActive, setDerivedActive] = useState<string | null>(null);
  const [hovered, setHovered] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  // Rows the reader has opened or closed by hand. Their state is theirs: the
  // active-chain auto-expand below must not reopen a branch they just shut.
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const panelId = useId();
  const [openedByTrigger, setOpenedByTrigger] = useState(false);
  // Where the panel stands, kept while it fades out so it never jumps.
  const [hangsFrom, setHangsFrom] = useState<OutlinePanelAnchor>("ticks");
  const panelOpen =
    presentation === "panel" || hovered || focusWithin || openedByTrigger;
  const [triggerElement, setTriggerElement] =
    useState<HTMLButtonElement | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const manualLockUntil = useRef(0);
  const panelRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const [railElement, setRailElement] = useState<HTMLDivElement | null>(null);
  const focusedTickRef = useRef<HTMLButtonElement>(null);
  // The entry that holds the focus, to give it back when a section arriving
  // above moves the entry under another parent and so into a new element.
  const focusedEntryId = useRef<string | null>(null);
  // Hold onJump and the scroll-time resolver in refs so the active-tracking
  // scroll listener reads the latest without re-subscribing. The tick
  // measurement instead depends on resolvePct directly, so ticks recompute
  // when the resolver's output changes (e.g. Folio's docSize); React Compiler
  // keeps the adapters' inline resolvers referentially stable between
  // unrelated renders.
  const resolvePctRef = useLatest(resolvePct);
  const onJumpRef = useLatest(onJump);
  const openedByTriggerRef = useLatest(openedByTrigger);

  const tree = useMemo(() => buildTree(items), [items]);

  // Seed the default-collapsed state for entries seen for the first time and
  // keep the reader's state for entries that stay: a page number moving under
  // an unchanged heading must not reopen the branch they closed. A different
  // document brings different ids, so it starts from the defaults. Adjusting
  // state during render rather than in an effect keeps the first paint correct.
  const [seededItems, setSeededItems] = useState<OutlineItem[]>([]);
  if (seededItems !== items) {
    const knownIds = new Set(seededItems.map((item) => item.id));
    setSeededItems(items);
    setToggled((previous) =>
      retainOutlineIdSet({
        ids: previous,
        knownIds,
        seed: () => false,
        items,
      }),
    );
    setCollapsed((previous) =>
      retainOutlineIdSet({
        ids: previous,
        knownIds,
        seed: (item) =>
          collapsedFromLevel !== undefined && item.level >= collapsedFromLevel,
        items,
      }),
    );
  }

  const maxLevel = useMemo(() => {
    let max = 0;
    for (const item of items) {
      max = Math.max(max, item.level);
    }
    return max;
  }, [items]);

  // Prune deeper levels from the rail (not the panel) when it would be too dense.
  const railLevelCap = useMemo(() => {
    const counts: number[] = [];
    let minLevel = maxLevel;
    for (const item of items) {
      counts[item.level] = (counts[item.level] ?? 0) + 1;
      if (item.level < minLevel) {
        minLevel = item.level;
      }
    }
    // Drop the deepest levels until the rail fits, but never below the
    // shallowest present level: the top headings must stay as ticks so a
    // document that is mostly (or entirely) deep headings keeps a usable rail.
    let cap = maxLevel;
    let running = items.length;
    while (cap > minLevel && running > RAIL_MAX_TICKS) {
      running -= counts[cap] ?? 0;
      cap -= 1;
    }
    return cap;
  }, [items, maxLevel]);

  // Each item's tick position, measured before the first paint, again
  // whenever the items or the resolver change (e.g. Folio's docSize), and
  // whenever the scroll container or the content in it resizes: a text that
  // grows after the first measurement moves every heading's share of the
  // whole without touching the container's own box. The container is the caller's;
  // the rail element owns the subscription, so it runs once both mounted.
  const pctById = useObservedValue<HTMLDivElement, TickPositions>(
    railElement,
    (_rail, emit) => {
      const container = scrollContainerRef.current;
      if (!container) {
        return () => undefined;
      }
      const measure = () => {
        const next: [string, number][] = [];
        for (const item of items) {
          const pct = resolvePct(item.id, container);
          if (pct !== null) {
            next.push([item.id, pct]);
          }
        }
        emit(Object.fromEntries(next));
      };
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(container);
      for (const content of container.children) {
        observer.observe(content);
      }
      return () => observer.disconnect();
    },
    [items, resolvePct, scrollContainerRef],
    NO_TICK_POSITIONS,
  );
  const tickPct = (id: string): number | undefined =>
    Object.hasOwn(pctById, id) ? pctById[id] : undefined;

  // Derived active tracking (skipped when caller controls `activeId`).
  useExternalSyncEffect(() => {
    if (activeId !== undefined) {
      return undefined;
    }
    const container = scrollContainerRef.current;
    if (!container || items.length === 0) {
      return undefined;
    }
    let raf = 0;
    const compute = () => {
      if (
        Temporal.Now.instant().epochMilliseconds < manualLockUntil.current ||
        container.scrollHeight <= 0
      ) {
        return;
      }
      const centrePct =
        ((container.scrollTop + container.clientHeight / 2) /
          container.scrollHeight) *
        100;
      let next: string | null = null;
      for (const item of items) {
        const pct = resolvePctRef.current(item.id, container);
        if (pct !== null && pct <= centrePct) {
          next = item.id;
        }
      }
      setDerivedActive(next);
    };
    const onScroll = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(compute);
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    raf = requestAnimationFrame(compute);
    return () => {
      cancelAnimationFrame(raf);
      container.removeEventListener("scroll", onScroll);
    };
  }, [activeId, items, resolvePctRef, scrollContainerRef]);

  const active = activeId === undefined ? derivedActive : activeId;

  // Ancestors of the active entry, so the chain down to it stays open. Walks
  // the flat list backwards by the same rule `buildTree` nests on: a parent is
  // the nearest preceding entry at a shallower level.
  const activeAncestorIds = useMemo(() => {
    const ancestors = new Set<string>();
    const activeIndex = items.findIndex((item) => item.id === active);
    let level = items.at(activeIndex)?.level;

    if (activeIndex === -1 || level === undefined) {
      return ancestors;
    }

    for (let index = activeIndex - 1; index >= 0 && level > 0; index -= 1) {
      const candidate = items[index];
      if (candidate !== undefined && candidate.level < level) {
        ancestors.add(candidate.id);
        level = candidate.level;
      }
    }

    return ancestors;
  }, [active, items]);

  const closePanel = useCallback(() => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
    setHovered(false);
    setFocusWithin(false);
    setOpenedByTrigger(false);
  }, []);

  // Keyed on whether the active id is controlled, not on its value: every row
  // holds this handler, and a new one per active change would re-render all.
  const activeControlled = activeId !== undefined;
  const jumpTo = useCallback(
    (id: string) => {
      const container = scrollContainerRef.current;
      if (!container) {
        return;
      }
      if (!activeControlled) {
        setDerivedActive(id);
        manualLockUntil.current =
          Temporal.Now.instant().epochMilliseconds + 900;
      }
      onJumpRef.current(id, container);
      if (openedByTriggerRef.current) {
        triggerElement?.focus();
        closePanel();
      }
    },
    [
      activeControlled,
      closePanel,
      onJumpRef,
      openedByTriggerRef,
      scrollContainerRef,
      triggerElement,
    ],
  );

  const toggleCollapse = useCallback(
    (id: string, rowEl: HTMLElement | null) => {
      // Where the toggled row sits now. Content changes only below it, so the
      // row moves only when the panel has to clamp its scroll offset (a branch
      // folding away above the fold); compensate exactly that, and nothing
      // when nothing moved.
      const rowTop = rowEl?.getBoundingClientRect().top;
      setToggled((prev) => new Set(prev).add(id));
      setCollapsed((prev) => {
        const next = new Set(prev);
        if (next.has(id)) {
          next.delete(id);
        } else {
          next.add(id);
        }
        return next;
      });
      requestAnimationFrame(() => {
        const panel = panelRef.current;
        if (!panel || !rowEl || rowTop === undefined) {
          return;
        }
        panel.scrollTop += rowEl.getBoundingClientRect().top - rowTop;
      });
    },
    [],
  );

  // Where the controlled active entry sits in the list, and -1 for every state
  // with no row to reveal: no `activeId` (the derived path), a null one, or an
  // id the current `items` no longer hold. Keying the reveal on the position
  // rather than the id also catches the row moving under an unchanged id, which
  // is what a re-ranked result list does.
  const activeIndex = items.findIndex((item) => item.id === activeId);

  // A controlled active entry is one the caller chose — a search selection the
  // reader is moving with the arrow keys, a position an editor measured — so
  // keep it where it can be seen. `nearest` moves the panel only when the row
  // is actually out of view, and the derived (scroll-tracked) active row is
  // left alone: following the reader's own scrolling would fight them.
  useLayoutSyncEffect(() => {
    if (activeIndex === -1 || !panelOpen) {
      return;
    }
    const panel = panelRef.current;
    const row = panel?.querySelector(`[${ACTIVE_ROW_ATTRIBUTE}]`);
    if (!panel || !(row instanceof HTMLElement)) {
      return;
    }
    const panelBox = panel.getBoundingClientRect();
    const rowBox = row.getBoundingClientRect();
    if (rowBox.top < panelBox.top) {
      panel.scrollTop += rowBox.top - panelBox.top;
    } else if (rowBox.bottom > panelBox.bottom) {
      panel.scrollTop += rowBox.bottom - panelBox.bottom;
    }
  }, [activeIndex, panelOpen]);

  useLayoutSyncEffect(() => {
    if (!openedByTrigger) {
      return;
    }
    const entries = outlineEntries(panelRef.current);
    const current = entries.find(
      (entry) => entry.getAttribute("aria-current") === "true",
    );
    (current ?? entries.at(0) ?? navRef.current)?.focus();
  }, [openedByTrigger]);

  useLayoutSyncEffect(() => {
    const id = focusedEntryId.current;
    if (id === null || navRef.current?.contains(document.activeElement)) {
      return;
    }
    outlineEntries(panelRef.current)
      .find((entry) => entry.getAttribute(ENTRY_ATTRIBUTE) === id)
      ?.focus();
  }, [tree]);

  const cancelOpen = useCallback(() => {
    if (openTimer.current !== null) {
      clearTimeout(openTimer.current);
      openTimer.current = null;
    }
  }, []);

  const openPanel = useCallback(() => {
    cancelOpen();
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
    setHovered(true);
  }, [cancelOpen]);

  const hangFromTicks = useCallback(() => {
    if (!openedByTriggerRef.current) {
      setHangsFrom("ticks");
    }
  }, [openedByTriggerRef]);

  const scheduleOpen = useCallback(() => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
    cancelOpen();
    openTimer.current = setTimeout(() => {
      hangFromTicks();
      openPanel();
    }, HOVER_OPEN_DWELL_MS);
  }, [cancelOpen, hangFromTicks, openPanel]);

  const scheduleClose = useCallback(() => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current);
    }
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null;
      setHovered(false);
    }, 120);
  }, []);

  // A list shorter than the rail leaves open text between a lower tick and its
  // entries. The pointer on its way there is still in the list's column, so it
  // keeps the list; the text itself stays free to click and select.
  useExternalSyncEffect(() => {
    if (
      !hovered ||
      hangsFrom !== "ticks" ||
      presentation !== "popover" ||
      railElement === null
    ) {
      return undefined;
    }
    const onPointerMove = ({ clientX, clientY }: PointerEvent) => {
      const rail = railElement.getBoundingClientRect();
      const panel = navRef.current?.getBoundingClientRect() ?? rail;
      const inside =
        clientX >= Math.min(rail.left, panel.left) &&
        clientX <= Math.max(rail.right, panel.right) &&
        clientY >= rail.top &&
        clientY <= rail.bottom;
      if (!inside) {
        if (closeTimer.current === null) {
          scheduleClose();
        }
        return;
      }
      if (closeTimer.current !== null) {
        clearTimeout(closeTimer.current);
        closeTimer.current = null;
      }
    };
    const { documentElement } = document;
    document.addEventListener("pointermove", onPointerMove, { passive: true });
    documentElement.addEventListener("pointerleave", scheduleClose);
    return () => {
      document.removeEventListener("pointermove", onPointerMove);
      documentElement.removeEventListener("pointerleave", scheduleClose);
    };
  }, [hangsFrom, hovered, presentation, railElement, scheduleClose]);

  // Escape hands focus back to the control the reader came from, or to the
  // current tick when the panel was opened by pointer.
  const closeByEscape = () => {
    const tickSelector = `button[aria-controls="${CSS.escape(panelId)}"]`;
    const opener = openedByTrigger
      ? triggerElement
      : (focusedTickRef.current ??
        railElement?.querySelector<HTMLButtonElement>(
          `${tickSelector}[aria-current="true"]`,
        ) ??
        railElement?.querySelector<HTMLButtonElement>(tickSelector));
    opener?.focus();
    closePanel();
  };

  useMountEffect(() => () => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current);
    }
    if (openTimer.current !== null) {
      clearTimeout(openTimer.current);
    }
  });

  const visibleTicks = items.flatMap((item) => {
    const pct = tickPct(item.id);
    return pct !== undefined &&
      (item.portraits !== undefined || item.level <= railLevelCap)
      ? [{ item, pct }]
      : [];
  });

  // Gate on the panel content (every heading), not the pruned tick count. One
  // heading is already somewhere to go, so only hide when there is no outline.
  // A header keeps the panel: `items` is then the caller's filtered view, and
  // a filter matching nothing must still leave the field that set it. An entry
  // with people is worth a tick on its own: it says whose text is further down,
  // and its card says all a list of one would.
  const hasPanel =
    header !== undefined ||
    items.length >= 2 ||
    items.some((item) => item.portraits === undefined);
  if (!hasPanel && !items.some((item) => item.portraits !== undefined)) {
    return null;
  }

  // A pruned sub-topic (no persistent tick) gets an ephemeral "ghost" tick
  // while its panel row is hovered, then drops when the hover moves on.
  const visibleTickIds = new Set(visibleTicks.map(({ item }) => item.id));
  const ghostPct =
    hoveredId !== null && !visibleTickIds.has(hoveredId)
      ? tickPct(hoveredId)
      : undefined;
  const ghostItem =
    ghostPct === undefined
      ? undefined
      : items.find((item) => item.id === hoveredId);

  return (
    <div
      aria-label={ariaLabel}
      className={OUTLINE_PRESENTATION_CLASS[presentation]}
      ref={setRailElement}
      role="group"
      style={{
        marginBlockEnd: bottomInset ?? DOCUMENT_PANEL_SAFE_BOTTOM,
        ...(presentation === "popover"
          ? { top: topOffset, bottom: 0, width: RAIL_WIDTH }
          : {}),
      }}
    >
      <OutlineTrigger
        Trigger={Trigger}
        hasPanel={hasPanel}
        onClose={closePanel}
        onOpen={() => {
          setHangsFrom("trigger");
          setOpenedByTrigger(true);
        }}
        panelId={panelId}
        panelOpen={panelOpen}
        presentation={presentation}
        ref={setTriggerElement}
      />
      {presentation !== "panel" && (
        <div
          className="relative min-h-0 flex-1"
          data-outline-ticks
          onMouseEnter={scheduleOpen}
          onMouseLeave={() => {
            cancelOpen();
            scheduleClose();
          }}
          onWheel={(event) => {
            scrollContainerRef.current?.scrollBy(0, event.deltaY);
          }}
        >
          {visibleTicks.map(({ item, pct }) => {
            const isActive = active === item.id;
            const isHovered = hoveredId === item.id;
            const portraits = item.portraits;
            const tickLabel = outlineTickName(item);
            return (
              <Tooltip key={item.id}>
                <TooltipTrigger
                  render={
                    <button
                      {...(presentation === "popover" && hasPanel
                        ? {
                            "aria-controls": panelId,
                            "aria-expanded": panelOpen,
                          }
                        : {})}
                      aria-current={isActive ? "true" : undefined}
                      aria-label={tickLabel}
                      className={cn(
                        "absolute end-0 rounded-full transition-[width,height,opacity] duration-150",
                        isHovered || isActive
                          ? "opacity-100"
                          : "opacity-45 hover:opacity-90",
                        // Its card is reached by resting on the tick, so the
                        // tick is a target a pointer can stop on, not 2px.
                        portraits !== undefined &&
                          "focus-visible:outline-ring z-10 focus-visible:outline-2 focus-visible:outline-offset-2 pointer-fine:after:absolute pointer-fine:after:-inset-x-2 pointer-fine:after:-inset-y-2.5",
                        portraits !== undefined && TOUCH_TARGET_CLASS,
                      )}
                      onBlur={(event) => {
                        // Focus moving to another tick or into the panel keeps
                        // the outline open; leaving the rail closes it.
                        if (!railElement?.contains(event.relatedTarget)) {
                          closePanel();
                        }
                      }}
                      onClick={() => jumpTo(item.id)}
                      onFocus={(event) => {
                        focusedTickRef.current = event.currentTarget;
                        hangFromTicks();
                        setFocusWithin(true);
                      }}
                      onKeyDown={(event) => {
                        if (
                          event.key === "Escape" &&
                          presentation === "popover"
                        ) {
                          closePanel();
                        }
                      }}
                      onMouseEnter={() => setHoveredId(item.id)}
                      onMouseLeave={() => setHoveredId(null)}
                      style={{
                        top: `clamp(2px, ${pct}%, calc(100% - 2px))`,
                        transform: "translateY(-50%)",
                        width: isHovered
                          ? tickWidth(item.level) + 8
                          : tickWidth(item.level),
                        height: tickHeight(isHovered, isActive),
                        background: tickBackground(item.color, isHovered),
                      }}
                      type="button"
                    />
                  }
                />
                {portraits === undefined ? (
                  <TooltipPopup>{tickLabel}</TooltipPopup>
                ) : (
                  <TooltipPopup
                    side="inline-start"
                    // The panel opens with the card, and its rows are what the
                    // reader came to the rail for: the card stands beside them.
                    sideOffset={
                      presentation === "popover" && hasPanel
                        ? RAIL_WIDTH +
                          PANEL_GAP * 2 +
                          panelWidth -
                          tickWidth(item.level)
                        : undefined
                    }
                  >
                    <OutlinePeopleCard
                      credit={item.portraitCredit}
                      portraits={portraits}
                      title={item.title}
                    />
                  </TooltipPopup>
                )}
              </Tooltip>
            );
          })}
          {ghostItem && ghostPct !== undefined && (
            <span
              aria-hidden
              className="absolute end-0 rounded-full opacity-100"
              style={{
                top: `clamp(2px, ${ghostPct}%, calc(100% - 2px))`,
                transform: "translateY(-50%)",
                width: tickWidth(ghostItem.level) + 8,
                height: 4,
                background: ghostItem.color
                  ? `var(${ghostItem.color})`
                  : "var(--option-blue)",
              }}
            />
          )}
        </div>
      )}

      {presentation !== "rail" && hasPanel && (
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- hover-reveal disclosure on a nav landmark; panel visibility gated by inert/aria-hidden
        <nav
          aria-label={ariaLabel}
          aria-hidden={!panelOpen}
          id={panelId}
          ref={navRef}
          inert={panelOpen ? undefined : true}
          tabIndex={-1}
          className={cn(
            "flex min-h-0 flex-col",
            OUTLINE_PANEL_CLASS[presentation],
            hangsFrom === "trigger" && "max-md:max-w-none!",
            outlinePanelVisibilityClass(presentation, panelOpen),
          )}
          // A control in the header is reachable by keyboard once the panel is
          // open, and typing in it moves the pointer nowhere: hold the panel
          // open for as long as focus is inside it, or `inert` would take the
          // focused control away mid-keystroke.
          onBlurCapture={(event) => {
            focusedEntryId.current = null;
            // Focus leaving the rail from inside the panel closes it the same
            // way leaving from a tick does; moving within the rail keeps it.
            if (!railElement?.contains(event.relatedTarget)) {
              closePanel();
              return;
            }
            scheduleClose();
          }}
          onFocusCapture={(event) => {
            focusedEntryId.current = event.target.getAttribute(ENTRY_ATTRIBUTE);
            // Focus that entered by pointer, with no tick focused first, holds
            // the panel open too: a hover alone would lapse on mouse-out.
            openPanel();
            setFocusWithin(true);
          }}
          onKeyDownCapture={(event) => {
            if (moveBetweenEntries(event, panelRef.current)) {
              event.preventDefault();
              return;
            }
            // Before a row's own hint, which would take the first Escape. A
            // field above the list keeps its own.
            if (
              event.key === "Escape" &&
              presentation === "popover" &&
              event.target instanceof Node &&
              panelRef.current?.contains(event.target) === true
            ) {
              event.stopPropagation();
              closeByEscape();
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && presentation === "popover") {
              closeByEscape();
            }
          }}
          onMouseEnter={openPanel}
          onMouseLeave={scheduleClose}
          onWheel={(event) => {
            // The panel is a lens over the document, not a modal: a wheel it
            // cannot use must still scroll the text behind it. A short outline
            // has no overflow to consume at all, and a long one stops consuming
            // at its own ends — and the document's scroller is a sibling, not an
            // ancestor, so the browser's own scroll chaining never reaches it.
            const panel = panelRef.current;
            if (!panel) {
              return;
            }
            const room = panel.scrollHeight - panel.clientHeight;
            const consumes =
              room > WHEEL_EDGE_TOLERANCE &&
              (event.deltaY < 0
                ? panel.scrollTop > WHEEL_EDGE_TOLERANCE
                : panel.scrollTop < room - WHEEL_EDGE_TOLERANCE);

            if (consumes) {
              return;
            }

            scrollContainerRef.current?.scrollBy(0, event.deltaY);
          }}
          style={
            presentation === "popover"
              ? outlinePanelPlacement({ hangsFrom, panelWidth, topOffset })
              : undefined
          }
        >
          {header !== undefined && (
            <div className="bg-popover z-50 shrink-0 rounded-t-[inherit] border-b p-2">
              {header}
            </div>
          )}
          <ScrollArea
            axis="vertical"
            className="min-h-0 flex-1"
            viewportRef={panelRef}
          >
            <OutlineTree
              activeAncestorIds={activeAncestorIds}
              activeId={active}
              collapsed={collapsed}
              formatMetaLabel={formatMetaLabel}
              hoveredId={hoveredId}
              labels={labels}
              maxLevel={maxLevel}
              onHover={setHoveredId}
              onJump={jumpTo}
              onToggle={toggleCollapse}
              renderAiMark={renderAiMark}
              toggled={toggled}
              tree={tree}
            />
          </ScrollArea>
        </nav>
      )}
    </div>
  );
};

type OutlineTriggerProps = Pick<OutlineRailTrigger, "ref"> & {
  Trigger: OutlineRailProps["Trigger"];
  hasPanel: boolean;
  onClose: () => void;
  onOpen: () => void;
  panelId: string;
  panelOpen: boolean;
  presentation: NonNullable<OutlineRailProps["presentation"]>;
};

/** The host's own control, told what it opens and whether it is open. */
const OutlineTrigger = ({
  Trigger,
  hasPanel,
  onClose,
  onOpen,
  panelId,
  panelOpen,
  presentation,
  ref,
}: OutlineTriggerProps) => {
  // Pressing the control blurs the open panel, which closes it before the
  // click arrives: the press says what the click meant.
  const [pressedWhileOpen, setPressedWhileOpen] = useState(false);
  if (Trigger === undefined || !hasPanel || presentation !== "popover") {
    return null;
  }
  return (
    <Trigger
      aria-controls={panelId}
      aria-expanded={panelOpen}
      onClick={containedEventHandler(({ detail }) => {
        // A click from the keyboard counts no presses: none came before it.
        if (panelOpen || (detail > 0 && pressedWhileOpen)) {
          onClose();
          return;
        }
        onOpen();
      })}
      onPointerDown={containedEventHandler(() =>
        setPressedWhileOpen(panelOpen),
      )}
      ref={ref}
    />
  );
};

/** The panel's entries in reading order, the closed branches left out. */
function outlineEntries(panel: HTMLElement | null): HTMLElement[] {
  return panel === null
    ? []
    : [...panel.querySelectorAll<HTMLElement>(`[${ENTRY_ATTRIBUTE}]`)];
}

/** Moves focus along the list for an arrow, Home or End pressed in a row;
 *  false for any other key, and for a field above the list. */
function moveBetweenEntries(
  { key, target }: Pick<KeyboardEvent, "key" | "target">,
  panel: HTMLElement | null,
): boolean {
  if (!(target instanceof Node) || !panel?.contains(target)) {
    return false;
  }
  const entries = outlineEntries(panel);
  const index = entries.findIndex(
    (entry) => entry.parentElement?.contains(target) === true,
  );
  const last = entries.length - 1;
  const next = new Map([
    ["ArrowDown", Math.min(last, index + 1)],
    ["ArrowUp", Math.max(0, index - 1)],
    ["End", last],
    ["Home", 0],
  ]).get(key);
  if (next === undefined) {
    return false;
  }
  entries.at(next)?.focus();
  return true;
}

const OUTLINE_PRESENTATION_CLASS = {
  popover: "absolute end-0 z-20 flex flex-col pointer-coarse:min-w-11",
  panel: "relative flex min-h-0 w-full flex-1 flex-col",
  rail: "relative flex min-h-0 w-full flex-1 flex-col",
} as const satisfies Record<
  NonNullable<OutlineRailProps["presentation"]>,
  string
>;

const OUTLINE_PANEL_CLASS = {
  popover: cn(
    POPOVER_SURFACE_CLASS_NAME,
    "absolute transition-[opacity,transform] duration-150",
  ),
  panel: "bg-popover text-popover-foreground",
  rail: "",
} as const satisfies Record<
  NonNullable<OutlineRailProps["presentation"]>,
  string
>;

/** What the panel stands beside: the ticks, or the bar of the host's control. */
type OutlinePanelAnchor = "ticks" | "trigger";

type OutlinePanelPlacementOptions = {
  hangsFrom: OutlinePanelAnchor;
  panelWidth: number;
  topOffset: number;
};

/** As tall as its entries, and no taller than the rail leaves room for. */
function outlinePanelPlacement({
  hangsFrom,
  panelWidth,
  topOffset,
}: OutlinePanelPlacementOptions): CSSProperties {
  const top = hangsFrom === "trigger" ? TRIGGERED_PANEL_GAP - topOffset : 0;
  const inset =
    hangsFrom === "trigger" ? TRIGGERED_PANEL_INSET : RAIL_WIDTH + PANEL_GAP;
  return {
    top,
    insetInlineEnd: inset,
    maxHeight: `calc(100% - ${PANEL_BLOCK_END_GAP + top}px)`,
    maxWidth: panelWidth,
    width: `calc(100vw - ${inset + TRIGGERED_PANEL_INSET}px)`,
  };
}

function outlinePanelVisibilityClass(
  presentation: NonNullable<OutlineRailProps["presentation"]>,
  open: boolean,
): string {
  if (presentation === "panel") {
    return "flex-1";
  }
  return open
    ? "translate-x-0 opacity-100"
    : "pointer-events-none translate-x-2 opacity-0";
}
