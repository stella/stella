import { useRef } from "react";

import { Button } from "../components/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../components/menu";
import {
  TABS_LIST_BASE_CLASS,
  TABS_LIST_DEFAULT_CLASS,
} from "../components/tabs-classes";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/tooltip";
import { useExternalSyncEffect } from "../effects/effects";
import {
  INLINE_OVERFLOW_ITEM_ATTRIBUTE,
  INLINE_OVERFLOW_TRIGGER_ATTRIBUTE,
  useInlineOverflow,
} from "../hooks/use-inline-overflow";
import { ChevronDownIcon } from "../icons";
import { splitInlineOverflow } from "../lib/inline-overflow";
import { cn } from "../lib/utils";
import { TOOLBAR_ROW_HEIGHT } from "./layout-tokens";

export type InspectorFacetBarProps<F extends string> = {
  facet: F;
  facets: readonly F[];
  /** Display label per facet. */
  labels: Record<F, string>;
  /**
   * Facets rendered but not interactive — visible so users can find
   * them, but clicking does nothing (e.g. an AI-suggestions chip
   * before any proposals exist).
   */
  disabledFacets?: ReadonlySet<F> | undefined;
  /**
   * Bumping this replays a one-shot attention pulse on the active
   * chip (e.g. after a background action changes it). Undefined or
   * unchanged: no pulse.
   */
  pulseSeq?: number | undefined;
  /**
   * Suffix appended to the active facet's label, e.g. `"v1"` →
   * "Preview · v1". Hidden on inactive chips so the row stays
   * scannable.
   */
  activeBadge?: string | undefined;
  /** Accessible name for the overflow chevron trigger. The host owns
   * copy/translation; this only wires the affordance. */
  overflowMenuLabel: string;
  onChange: (next: F) => void;
};

/**
 * Inspector subtab row: a single line of pill chips at toolbar-row
 * height. Presentational and facet-agnostic — every inspector tab
 * type (file-viewer facets, template-studio fields/clauses/history)
 * drives it with its own facet union + labels so the row reads
 * identically across the inspector.
 *
 * Labels are never truncated: when the row is too narrow for every
 * chip, the ones that don't fit collapse into a trailing chevron
 * (`˅`) dropdown. The active facet is pinned visible ahead of the rest
 * so the current tab stays readable rather than hiding inside the menu
 * — except at the narrowest widths, where not even the active chip fits
 * beside the trigger; see `resolveInlineOverflow`'s narrow-width floor.
 */
export const InspectorFacetBar = <F extends string>({
  facet,
  facets,
  labels,
  disabledFacets,
  pulseSeq,
  activeBadge,
  overflowMenuLabel,
  onChange,
}: InspectorFacetBarProps<F>) => {
  const lastPulseSeq = useRef<number | undefined>(pulseSeq);

  // Measure the full-width chips off-screen and recompute how many fit
  // (reserving room for the overflow trigger) whenever the row resizes
  // or the labels change.
  const activeIndex = facets.indexOf(facet);
  const { container, containerRef, measureRef, visibleCount } =
    useInlineOverflow({
      activeIndex,
      itemKeys: facets,
    });
  const { visible: visibleFacets, overflow: overflowFacets } =
    splitInlineOverflow(facets, visibleCount, activeIndex);
  const overflowing = overflowFacets.length > 0;

  // Bumping `pulseSeq` flashes the active chip once — a background action
  // (e.g. a version landing) changed which facet is active, and the flash
  // is the confirmation. An imperative Web Animations API call on the
  // active chip's own element, exactly like the rail's `flashTabElement`,
  // rather than a toggled `animate-pulse` utility class.
  useExternalSyncEffect(() => {
    if (pulseSeq === undefined || pulseSeq === lastPulseSeq.current) {
      return;
    }
    lastPulseSeq.current = pulseSeq;
    const activeChip = container?.querySelector("[data-facet-chip-active]");
    if (activeChip instanceof HTMLElement) {
      flashFacetChip(activeChip);
    }
  }, [container, pulseSeq]);

  return (
    <div
      className={cn(
        "bg-background sticky top-0 z-10 flex shrink-0 items-center overflow-hidden border-b px-2",
        TOOLBAR_ROW_HEIGHT,
      )}
      data-active-facet={facet}
      data-slot="inspector-facet-bar"
    >
      {/* The measured row sits inside the bar's padding, so its own box is
          the room the chips and the overflow trigger share. */}
      <div
        className="relative flex h-full min-w-0 flex-1 items-center gap-1"
        data-slot="inspector-facet-row"
        ref={containerRef}
      >
        {/* The overflow trigger stays outside the list: a tablist owns only
          tabs. The strip is the one every other tab strip draws; its padding
          reaches into the bar's own, so the tabs keep the measured room. */}
        <div
          className={cn(
            TABS_LIST_BASE_CLASS,
            TABS_LIST_DEFAULT_CLASS,
            // Below the width of one tab every facet is in the menu.
            "-mx-0.5 max-w-none shrink-0 empty:hidden",
          )}
          role="tablist"
        >
          {visibleFacets.map((value) => (
            <FacetChip
              activeBadge={activeBadge}
              disabled={disabledFacets?.has(value) ?? false}
              isActive={value === facet}
              key={value}
              label={labels[value]}
              onSelect={() => onChange(value)}
              value={value}
            />
          ))}
        </div>

        {overflowing && (
          <Menu>
            <MenuTrigger
              aria-label={overflowMenuLabel}
              // Pinned to the inline-end (far right in LTR, far left in RTL)
              // via `ms-auto`, set apart from the last chip rather than
              // crammed beside it. The outline variant reads as a real
              // button, not a bare chevron.
              className="ms-auto"
              data-slot="inspector-facet-overflow-trigger"
              render={<Button size="icon-sm" type="button" variant="outline" />}
            >
              <ChevronDownIcon />
            </MenuTrigger>
            <MenuPopup align="end" side="bottom">
              {overflowFacets.map((value) => (
                <MenuItem
                  data-facet-overflow-value={value}
                  disabled={disabledFacets?.has(value) ?? false}
                  key={value}
                  onClick={() => onChange(value)}
                >
                  {labels[value]}
                </MenuItem>
              ))}
            </MenuPopup>
          </Menu>
        )}

        {/* Off-screen full-width copy of every chip (plus the trigger) used
          only to measure natural widths; never visible or interactive. */}
        <div
          aria-hidden="true"
          className="pointer-events-none invisible absolute flex w-max items-center gap-1"
          ref={measureRef}
        >
          {facets.map((value) => (
            <span
              className={cn(CHIP_CLASS, INACTIVE_CHIP_CLASS)}
              data-facet-option={value}
              data-facet-option-disabled={
                disabledFacets?.has(value) ? "" : undefined
              }
              key={value}
              {...{ [INLINE_OVERFLOW_ITEM_ATTRIBUTE]: value }}
            >
              {labels[value]}
            </span>
          ))}
          {/* Mirrors the overflow trigger's square footprint (Button
            `size="icon-sm"`) so the fit calculation reserves the right
            amount of room for it. */}
          <span
            className="size-8 shrink-0 rounded-lg border sm:size-7"
            {...{ [INLINE_OVERFLOW_TRIGGER_ATTRIBUTE]: "" }}
          />
        </div>
      </div>
    </div>
  );
};

/** One-shot attention flash: a ring that appears with a couple of opacity
 * dips over 1.4s, then fades — the same imperative Web Animations API
 * technique the rail's `flashTabElement` uses, so a single call finishes on
 * its own without any pulsing state to track or clean up. */
const flashFacetChip = (el: HTMLElement) => {
  const ring = "0 0 0 2px var(--color-foreground-disabled)";
  el.animate(
    [
      { boxShadow: ring, opacity: 1 },
      { boxShadow: ring, opacity: 0.5 },
      { boxShadow: ring, opacity: 1 },
      { boxShadow: ring, opacity: 0.5 },
      { boxShadow: "0 0 0 2px transparent", opacity: 1 },
    ],
    { duration: 1400, easing: "ease-in-out" },
  );
};

const CHIP_CLASS =
  "shrink-0 rounded-md px-1.5 py-1 text-xs font-medium whitespace-nowrap";
const INACTIVE_CHIP_CLASS = "text-foreground-label hover:text-foreground";

type FacetChipProps = {
  label: string;
  value: string;
  isActive: boolean;
  disabled: boolean;
  activeBadge: string | undefined;
  onSelect: () => void;
};

const FacetChip = ({
  label,
  value,
  isActive,
  disabled,
  activeBadge,
  onSelect,
}: FacetChipProps) => (
  <Tooltip>
    <TooltipTrigger
      render={
        <button
          aria-selected={isActive}
          className={cn(
            CHIP_CLASS,
            isActive
              ? "bg-background text-foreground dark:bg-input shadow-sm/5"
              : INACTIVE_CHIP_CLASS,
            disabled && "cursor-not-allowed opacity-40",
          )}
          data-facet-chip-active={isActive ? "" : undefined}
          data-facet-value={value}
          disabled={disabled}
          onClick={onSelect}
          role="tab"
          type="button"
        />
      }
    >
      {label}
    </TooltipTrigger>
    <TooltipPopup>
      {isActive && activeBadge !== undefined
        ? `${label} · ${activeBadge}`
        : label}
    </TooltipPopup>
  </Tooltip>
);
