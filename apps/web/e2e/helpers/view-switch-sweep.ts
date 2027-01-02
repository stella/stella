// The e2e tsconfig is node-only; the sweep runs in the browser.
/// <reference lib="dom" />
import type { Locator } from "@playwright/test";

type SweepOptions = {
  /** Row widths, narrowest first; each pair in turn is one step. */
  stops: readonly number[];
  stepPx: number;
};

type SweepResult = {
  /** Flicker, and widths that answer differently on the way back. */
  problems: string[];
  /** Every form the row took, so a sweep that saw one form proves nothing. */
  forms: string[];
};

/**
 * Widens a collection toolbar's row a few pixels at a time over each step and
 * narrows it again. The view switch may change its form (tabs or menu) once
 * per step and direction, and a width shows the same form both ways. `end` is
 * the row's end slot.
 */
export const sweepViewSwitch = async (
  end: Locator,
  options: SweepOptions,
): Promise<SweepResult> =>
  await end.evaluate(async (slot, { stepPx, stops }) => {
    const FRAMES_TO_SETTLE = 3;
    const row = slot.parentElement;
    const tabs = row?.querySelector('[data-view-switch="tabs"]');
    if (!row || !tabs) {
      throw new TypeError("The toolbar row has no view switch");
    }
    const form = () =>
      getComputedStyle(tabs).display === "none" ? "menu" : "tabs";
    /** The form in each painted frame after the change, the last one settled. */
    const formsAt = async (width: number) => {
      row.style.width = `${String(width)}px`;
      const seen: string[] = [];
      for (let frame = 0; frame < FRAMES_TO_SETTLE; frame += 1) {
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => resolve());
        });
        seen.push(form());
      }
      return seen;
    };
    const problems: string[] = [];
    const forms = new Set<string>();
    for (const [index, to] of stops.slice(1).entries()) {
      const from = stops[index] ?? to;
      const widths: number[] = [];
      for (let width = from; width < to; width += stepPx) {
        widths.push(width);
      }
      widths.push(to);
      const settledUp = new Map<number, string | undefined>();
      await formsAt(from);
      for (const direction of ["wider", "narrower"]) {
        let current = form();
        let changes = 0;
        const path = direction === "wider" ? widths : widths.toReversed();
        for (const width of path) {
          const seen = await formsAt(width);
          for (const next of seen) {
            forms.add(next);
            changes += next === current ? 0 : 1;
            current = next;
          }
          if (direction === "wider") {
            settledUp.set(width, current);
          } else if (settledUp.get(width) !== current) {
            problems.push(
              `${String(width)}: ${String(settledUp.get(width))} when widening, ${current} when narrowing`,
            );
          }
        }
        if (changes > 1) {
          problems.push(
            `${String(from)} to ${String(to)}, ${direction}: ${String(changes)} changes`,
          );
        }
      }
    }
    row.style.width = "";
    return { problems, forms: [...forms].toSorted() };
  }, options);
