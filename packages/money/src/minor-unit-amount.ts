/** The minor-unit brand and the predicate that grants it. */

declare const __cents: unique symbol;

export type CentsAmount = number & {
  readonly [__cents]: "CentsAmount";
};

/** The brand is nominal: every safe integer is a valid minor-unit amount. */
export const isMinorUnitAmount = (value: number): value is CentsAmount =>
  Number.isSafeInteger(value);
