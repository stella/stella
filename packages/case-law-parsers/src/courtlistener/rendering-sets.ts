import { panic } from "better-result";

import { ROW_CLASS } from "./opinion-class";
import { compareOpinionOrder, type OpinionType } from "./vocabulary";

type Writing = {
  row: { id: string; author_id: string; author_str: string };
  type: OpinionType;
  format: string;
};

type RenderingChoice =
  | { outcome: "shown"; reason: "independent"; primaryId: string }
  | {
      outcome: "other-edition";
      reason: "separate" | "same-writing";
      primaryId: string;
    };

export type Rendering =
  | RenderingChoice
  | {
      outcome: "held";
      reason:
        "unresolved-overlap" | "unknown-role" | "decoded-markup" | "not-parsed";
      primaryId: string | null;
    };

// Nothing ties two anonymous separate writings to one judge, so each stands alone.
const family = ({ row, type }: Writing) => {
  const author = row.author_str.trim();
  return JSON.stringify([
    type,
    row.author_id || null,
    row.author_id ? null : author,
    ROW_CLASS[type].separate && !row.author_id && author === "" ? row.id : null,
  ]);
};
const citation = "html_with_citations";

export const chooseRenderings = (input: readonly Writing[]) => {
  const ordered = input.toSorted(compareOpinionOrder);
  const preferred = new Map<string, (typeof ordered)[number]>();
  for (const w of ordered) {
    const key = family(w);
    const first = preferred.get(key);
    if (!first || (w.format === citation && first.format !== citation)) {
      preferred.set(key, w);
    }
  }
  const principal = ordered.find(
    (w) =>
      ROW_CLASS[w.type].body === "argumentation" &&
      !ROW_CLASS[w.type].separate &&
      preferred.get(family(w)) === w,
  );
  const choices = new Map<string, RenderingChoice>();
  for (const w of ordered) {
    const edition = preferred.get(family(w)) ?? panic("Missing writing");
    const sameFormat = edition.format === w.format ? w : edition;
    const target =
      w.type === "010combined" && principal ? principal : sameFormat;
    choices.set(
      w.row.id,
      w === target
        ? { outcome: "shown", reason: "independent", primaryId: w.row.id }
        : {
            outcome: "other-edition",
            reason: w.type === target.type ? "same-writing" : "separate",
            primaryId: target.row.id,
          },
    );
  }
  return choices;
};
