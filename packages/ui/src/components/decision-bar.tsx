"use client";

import { useState } from "react";

import { useObservedValue } from "../effects/dom";
import { cn } from "../lib/utils";
import { decisionActions, stackDecisions } from "./decision-bar.shared";
import type { DecisionBarProps } from "./decision-bar.shared";

type Layout = "row" | "stack" | "pairs";

/** A single set of keyed controls. Moving the same elements keeps form
 * ownership, focus and tab order together without a hidden measuring copy. */
export const DecisionBar = (props: DecisionBarProps) => {
  const [bar, setBar] = useState<HTMLDivElement | null>(null);
  const footer = props.footer === true;
  const layout = useObservedValue<HTMLDivElement, Layout>(
    bar,
    (element, emit) => observeDecisions(element, emit, footer),
    [footer],
    "row",
  );
  const stacked = layout !== "row";
  return (
    <div
      ref={setBar}
      data-slot="decision-bar"
      data-layout={layout}
      className={cn(
        "group/decisions flex w-full min-w-0 gap-2 data-[layout=measure]:w-max data-[layout=measure]:shrink-0 data-[layout=measure]:flex-row data-[layout=pairs]:grid data-[layout=pairs]:grid-cols-2 [&:is([data-layout=stack],[data-layout=pairs])>div]:w-full [&:is([data-layout=stack],[data-layout=pairs])>div_button]:w-full [&:is([data-layout=stack],[data-layout=pairs])>div>*]:w-full [&[data-layout=pairs]>div:first-child]:col-span-2 [&[data-layout=pairs]>div:last-child:nth-child(even)]:col-span-2",
        stacked ? "flex-col items-stretch" : "items-center justify-end",
      )}
    >
      {decisionActions(props, stacked).map(({ id, control }) => (
        <div
          key={control.key ?? id}
          data-decision={id}
          className={cn(
            "flex w-max max-w-full shrink-0",
            id === "destructive" && layout === "pairs" && "col-span-2 mt-2",
            (id === "destructive" || id === "start") &&
              (stacked
                ? "group-data-[layout=stack]/decisions:mt-2"
                : "me-auto"),
          )}
        >
          {control}
        </div>
      ))}
    </div>
  );
};

// Include the measured gap so text zoom and custom font metrics count.
const secondaryActionsFit = (
  bar: HTMLDivElement,
  available: number,
  required: number,
) => {
  const children = [...bar.children];
  let total = 0;
  let widest = 0;
  for (const child of children) {
    const width = child.getBoundingClientRect().width;
    total += width;
    if (child instanceof HTMLElement && child.dataset["decision"] !== "main") {
      widest = Math.max(widest, width);
    }
  }
  const gap = (required - total) / (children.length - 1);
  return 2 * widest + gap <= available;
};

/** Reads the bar laid out as one row. Its height is held meanwhile (the used
 * value, which no transform scales): a page that got shorter for the reading
 * would lose its scroll position. */
const asRow = <T,>(bar: HTMLDivElement, read: () => T): T => {
  const layout = bar.dataset["layout"] ?? "row";
  const { minHeight } = bar.style;
  bar.style.minHeight = getComputedStyle(bar).height;
  bar.dataset["layout"] = "measure";
  try {
    return read();
  } finally {
    bar.dataset["layout"] = layout;
    bar.style.minHeight = minHeight;
  }
};

const observeDecisions = (
  bar: HTMLDivElement,
  emit: (layout: Layout) => void,
  footer: boolean,
) => {
  const phone = window.matchMedia("(max-width: 30rem)");
  const measure = () => {
    const available = bar.getBoundingClientRect().width;
    const phoneFooter = footer && phone.matches;
    // Read the intrinsic row, including its actual gaps, before paint.
    // The controls remain mounted and the observer sees only the final size.
    const { required, pair } = asRow(bar, () => {
      const row = bar.getBoundingClientRect().width;
      return {
        required: row,
        pair:
          phoneFooter &&
          bar.childElementCount >= 4 &&
          secondaryActionsFit(bar, available, row),
      };
    });
    if (pair) {
      emit("pairs");
      return;
    }
    emit(
      stackDecisions(available, required, bar.childElementCount, phoneFooter)
        ? "stack"
        : "row",
    );
  };
  const resized =
    typeof ResizeObserver === "undefined"
      ? undefined
      : new ResizeObserver(measure);
  const listen = () => {
    resized?.disconnect();
    resized?.observe(bar);
    for (const child of bar.children) {
      resized?.observe(child);
    }
    measure();
  };
  listen();
  const changed = new MutationObserver(listen);
  changed.observe(bar, { childList: true, subtree: true, characterData: true });
  phone.addEventListener("change", measure);
  return () => {
    changed.disconnect();
    resized?.disconnect();
    phone.removeEventListener("change", measure);
  };
};
