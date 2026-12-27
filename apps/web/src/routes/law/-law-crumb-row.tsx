import { useState } from "react";
import type { CSSProperties, ReactNode } from "react";

import { BreadcrumbItem, BreadcrumbPage } from "@stll/ui/breadcrumb";
import { useObservedValue } from "@stll/ui/effects-dom";
import { cn } from "@stll/ui/utils";

import { cssPixels } from "@/components/collection-toolbar.logic";
import { ChromeHeaderSectionSlot } from "@/lib/chrome-header-actions";

import {
  courtNameFits,
  fitLawCrumb,
  LAW_CRUMB_CUT,
  lawCrumbPart,
} from "./-law-crumb-fit.logic";
import type { LawCrumbFit, LawCrumbPart } from "./-law-crumb-fit.logic";

const PART_ATTRIBUTE = "data-law-crumb-part";
const TEXT_SELECTOR = '[data-slot="truncated-text"]';

const partOf = (row: HTMLElement, part: "number" | "title" | "section") =>
  row.querySelector<HTMLElement>(`[${PART_ATTRIBUTE}="${part}"]`);

/**
 * Set where a part may not stand cut; read back from the element, so the
 * stylesheet's own breakpoint decides.
 */
const CUT_PROPERTY = "--law-crumb-cut";
/** A decision's topic never stands cut; an act's long title may, in a wide bar. */
const TITLE_CUT_CLASS = {
  act: "@max-lg/law-crumbs:[--law-crumb-cut:never]",
  decision: "[--law-crumb-cut:never]",
} as const;

/**
 * The letters that take room: a narrow bar leaves out part of a section's
 * heading. Not `innerText`, which is empty for a part that is off the row.
 */
const laidOutLetters = (text: HTMLElement): number =>
  Array.from(text.childNodes)
    .filter(
      (node) =>
        !(node instanceof HTMLElement) || node.getClientRects().length > 0,
    )
    .map((node) => node.textContent ?? "")
    .join("")
    .trim().length;

/** A part's width with its text uncut, however much of it is shown now. */
const measurePart = (part: HTMLElement | null): LawCrumbPart => {
  if (!part) {
    return { full: 0, minimum: 0 };
  }
  const text = part.querySelector<HTMLElement>(TEXT_SELECTOR);
  if (!text) {
    const width = Math.ceil(part.getBoundingClientRect().width);
    return { full: width, minimum: width };
  }
  return lawCrumbPart({
    surround: part.getBoundingClientRect().width - text.clientWidth,
    text: text.scrollWidth,
    letters: laidOutLetters(text),
    cut:
      getComputedStyle(part).getPropertyValue(CUT_PROPERTY).trim() ===
      LAW_CRUMB_CUT.never
        ? LAW_CRUMB_CUT.never
        : LAW_CRUMB_CUT.readable,
  });
};

type LawNumber = { number: HTMLElement; row: HTMLElement };

/** The document's number and the crumb it stands in; null without either. */
export const findLawNumber = (header: HTMLElement): LawNumber | null => {
  const number = partOf(header, "number");
  const row = number?.closest("li") ?? null;
  return number === null || row === null ? null : { number, row };
};

/** What the crumb has left beside its whole number; negative if it is cut. */
export const roomBesideLawNumber = ({ number, row }: LawNumber): number =>
  row.clientWidth - measurePart(number).full;

/** Between the parts, in pixels: the fit spends it, so the fit sets it. */
const CRUMB_GAP = 6;

/** Off the row and out of reach, but still laid out so it can be measured. */
const DROPPED_PART_CLASS = "invisible absolute start-0 top-0";

const partStyle = (width: number | undefined): CSSProperties | undefined =>
  width === undefined || width === 0 ? undefined : { maxWidth: width };

/** Over the badge, so its title and the link's name are still the court's. */
const BADGE_ONLY_CLASS =
  "[&_[data-slot=truncated-text]]:absolute [&_[data-slot=truncated-text]]:inset-0 [&_[data-slot=truncated-text]]:opacity-0";

type LawCourtCrumbProps = {
  /** The court's badge, and its name as one truncated text. */
  children: ReactNode;
  className: string;
  /**
   * What names the court: beside a badge with its short form the name stands
   * whole or not at all, while a name with nothing to stand for it is cut.
   */
  namedBy: "badge" | "name";
};

/** The court above a decision: the first crumb to give the number its room. */
export const LawCourtCrumb = ({
  children,
  className,
  namedBy,
}: LawCourtCrumbProps) => {
  const [crumb, setCrumb] = useState<HTMLElement | null>(null);
  const nameFits = useObservedValue<HTMLElement, boolean>(
    crumb,
    (item, emit) => {
      const trail = item.parentElement;
      if (trail === null) {
        return () => undefined;
      }
      const update = () => {
        const name = item.querySelector<HTMLElement>(TEXT_SELECTOR);
        const number = partOf(trail, "number");
        if (name === null || number === null || item.clientWidth === 0) {
          return;
        }
        const gap = cssPixels(getComputedStyle(trail).columnGap);
        const row = number.closest("li");
        const beside = [...trail.children].filter(
          (child) => child !== item && child !== row && child.clientWidth > 0,
        );
        const badge = name.previousElementSibling;
        const badgeGap =
          name.parentElement === null
            ? 0
            : cssPixels(getComputedStyle(name.parentElement).columnGap);
        emit(
          courtNameFits({
            available: trail.clientWidth,
            court:
              (badge?.getBoundingClientRect().width ?? 0) +
              badgeGap +
              name.scrollWidth,
            number: measurePart(number).full,
            others: beside.reduce(
              (taken, child) => taken + child.getBoundingClientRect().width,
              (beside.length + 1) * gap,
            ),
          }),
        );
      };
      const resized = new ResizeObserver(update);
      resized.observe(trail);
      const changed = new MutationObserver(update);
      changed.observe(trail, {
        characterData: true,
        childList: true,
        subtree: true,
      });
      update();
      return () => {
        resized.disconnect();
        changed.disconnect();
      };
    },
    [],
    true,
  );

  return (
    <BreadcrumbItem
      className={cn(
        "relative",
        namedBy === "badge" ? "shrink-0" : "min-w-20 shrink-999",
        namedBy === "badge" && !nameFits && BADGE_ONLY_CLASS,
        className,
      )}
      ref={setCrumb}
    >
      {children}
    </BreadcrumbItem>
  );
};

type LawCrumbRowProps = {
  /** The case or act number and what stands with it; cut last of all. */
  number: ReactNode;
  /** One truncated text: the act's short title or the decision's topic. */
  title: ReactNode;
  /** An act's title names the page with its number; a topic only stands by. */
  document: keyof typeof TITLE_CUT_CLASS;
};

/** The document's own crumb: its number, its title, and the section read. */
export const LawCrumbRow = ({ document, number, title }: LawCrumbRowProps) => {
  const [row, setRow] = useState<HTMLElement | null>(null);
  const fit = useObservedValue<
    HTMLElement,
    (LawCrumbFit & { wholeNumber: number }) | null
  >(
    row,
    (node, emit) => {
      const update = () => {
        if (node.clientWidth === 0) {
          return;
        }
        const measured = measurePart(partOf(node, "number"));
        emit({
          wholeNumber: measured.full,
          ...fitLawCrumb({
            available: node.clientWidth,
            gap: CRUMB_GAP,
            number: measured,
            title: measurePart(partOf(node, "title")),
            section: measurePart(partOf(node, "section")),
          }),
        });
      };
      const resized = new ResizeObserver(update);
      resized.observe(node);
      const measuredNumber = partOf(node, "number");
      if (measuredNumber !== null) {
        resized.observe(measuredNumber);
      }
      // The section arrives and changes through the page's own portal.
      const changed = new MutationObserver(update);
      changed.observe(node, {
        characterData: true,
        childList: true,
        subtree: true,
      });
      update();
      return () => {
        resized.disconnect();
        changed.disconnect();
      };
    },
    [],
    null,
  );

  const numberPart = (
    <span
      className="flex max-w-full min-w-0 shrink-0 items-center gap-1.5"
      data-law-crumb-part="number"
    >
      {number}
    </span>
  );
  const titlePart = title !== null && (
    <span
      className={cn(
        "flex min-w-0",
        TITLE_CUT_CLASS[document],
        fit === null && "shrink-999",
        fit?.title === 0 && DROPPED_PART_CLASS,
      )}
      data-law-crumb-part="title"
      style={partStyle(fit?.title)}
    >
      {title}
    </span>
  );

  return (
    // Asks for its number's width; a court's name before it shrinks first, and
    // the number itself only once that has nothing left to give.
    <BreadcrumbItem
      className="relative min-w-0 flex-1"
      ref={setRow}
      style={{
        columnGap: CRUMB_GAP,
        flexBasis: fit?.wholeNumber,
      }}
    >
      {document === "act" ? (
        <BreadcrumbPage className="contents">
          {numberPart}
          {titlePart}
        </BreadcrumbPage>
      ) : (
        <>
          {numberPart}
          {titlePart}
        </>
      )}
      <span
        className={cn("flex min-w-0", fit?.section === 0 && DROPPED_PART_CLASS)}
        data-law-crumb-part="section"
        style={partStyle(fit?.section)}
      >
        <ChromeHeaderSectionSlot />
      </span>
    </BreadcrumbItem>
  );
};
