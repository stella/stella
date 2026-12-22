import type {
  FactDetailChanges,
  FactDetails,
  ListItem,
} from "@/features/avt/types";

/** The facts of a list: its items typed as facts, in list order. */
export const factItems = (items: readonly ListItem[]): ListItem[] =>
  items.filter((item) => item.itemType === "fact");

/**
 * Facts held out of scoring first: they are the ones waiting on a reviewer.
 * Stable otherwise, so the list keeps its own order.
 */
export const orderHeldFirst = <T extends Pick<ListItem, "factDetails">>(
  facts: readonly T[],
): T[] =>
  facts.toSorted(
    (a, b) =>
      Number(b.factDetails?.scoring === "held") -
      Number(a.factDetails?.scoring === "held"),
  );

/** The details a fact has before anyone describes it. */
export const UNDESCRIBED_FACT = {
  occurredOn: null,
  occurredOnPrecision: null,
  evidenceKind: null,
  medium: null,
  interpretationNote: null,
  scoring: "included",
  confidence: null,
} as const satisfies FactDetails;

/** A fact's detail with one edit applied, as shown until the save settles. */
export const withFactDetailChanges = (
  details: FactDetails | null,
  changes: FactDetailChanges,
): FactDetails => ({ ...(details ?? UNDESCRIBED_FACT), ...changes });

type ItemsPage = { items: Pick<ListItem, "id" | "factDetails">[] };

/** Pages of a list's items with one fact's detail replaced. */
export const withFactDetails = <P extends ItemsPage>(
  pages: readonly P[],
  itemEntityId: ListItem["id"],
  details: FactDetails | null,
): P[] =>
  pages.map((page) => ({
    ...page,
    items: page.items.map((item) =>
      item.id === itemEntityId ? { ...item, factDetails: details } : item,
    ),
  }));
