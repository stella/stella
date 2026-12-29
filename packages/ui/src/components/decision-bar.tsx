"use client";

import { use, useState } from "react";

import { useObservedValue } from "../effects/dom";
import { cn } from "../lib/utils";
import {
  decisionActions,
  DecisionFooterContext,
  stackDecisions,
} from "./decision-bar.shared";
import type { DecisionBarProps } from "./decision-bar.shared";

/** A single set of keyed controls. Moving the same elements keeps form
 * ownership, focus and tab order together without a hidden measuring copy. */
export const DecisionBar = (props: DecisionBarProps) => {
  const [bar, setBar] = useState<HTMLDivElement | null>(null);
  const footer = use(DecisionFooterContext);
  const stacked = useObservedValue<HTMLDivElement, boolean>(
    bar,
    (element, emit) => observeDecisions(element, emit, footer),
    [footer],
    false,
  );
  return (
    <div
      ref={setBar}
      data-slot="decision-bar"
      data-layout={stacked ? "stack" : "row"}
      className={cn(
        "flex w-full min-w-0 gap-2 data-[layout=measure]:w-max data-[layout=measure]:shrink-0 data-[layout=measure]:flex-row [&[data-layout=stack]>div]:w-full [&[data-layout=stack]>div_button]:w-full [&[data-layout=stack]>div>*]:w-full",
        stacked ? "flex-col items-stretch" : "items-center justify-end",
      )}
    >
      {decisionActions(props, stacked).map(({ id, control }) => (
        <div
          key={control.key ?? id}
          data-decision={id}
          className={cn(
            "flex w-max max-w-full shrink-0",
            id === "destructive" && (stacked ? "mt-2" : "me-auto"),
          )}
        >
          {control}
        </div>
      ))}
    </div>
  );
};

const observeDecisions = (
  bar: HTMLDivElement,
  emit: (stacked: boolean) => void,
  footer: boolean,
) => {
  const phone = window.matchMedia("(max-width: 30rem)");
  const measure = () => {
    const available = bar.getBoundingClientRect().width;
    // Read the intrinsic row, including its actual gaps, before paint.
    // The controls remain mounted and the observer sees only the final size.
    const current = bar.dataset["layout"] ?? "row";
    bar.dataset["layout"] = "measure";
    const required = bar.getBoundingClientRect().width;
    bar.dataset["layout"] = current;
    emit(
      stackDecisions(
        available,
        required,
        bar.childElementCount,
        footer && phone.matches,
      ),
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
