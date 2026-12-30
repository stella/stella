import { panic } from "better-result";

import { type LocaleInputText, parseLocaleMinorUnits } from "@stll/money";

/** What to credit of one original line. */
export type LineCreditChoice =
  | { type: typeof NO_LINE_CREDIT }
  | { type: "full" }
  | { type: "amount"; input: LocaleInputText };

/** The choice that leaves a line out of the credit note. */
export const NO_LINE_CREDIT = "none";

export type CreditableLine = {
  id: string;
  netAmount: number;
  unreservedLineNet: number | null;
  releasedAt: string | null;
  creditedById: string | null;
};

/**
 * A line can be credited while it still bills its work and no other credit
 * note credits it in full; the API refuses the rest.
 */
export const isCreditableLine = (line: CreditableLine) =>
  line.releasedAt === null &&
  line.creditedById === null &&
  line.unreservedLineNet !== 0;

export const lineNetLimit = (line: CreditableLine) =>
  line.unreservedLineNet ?? Math.abs(line.netAmount);

export const canCreditInFull = (line: CreditableLine) =>
  lineNetLimit(line) === Math.abs(line.netAmount);

export type CreditLineInput =
  | { type: "full"; lineId: string }
  | { type: "amount"; lineId: string; netAmountMinor: number };

export type CreditAmountProblem =
  "invalid_format" | "not_positive" | "more_than_line";

type CreditLinesResult =
  | { type: "ok"; creditLines: CreditLineInput[] }
  | { type: "empty" }
  | { type: "invalid"; lineId: string; problem: CreditAmountProblem };

type CreditLinesOptions = {
  lines: readonly CreditableLine[];
  choices: ReadonlyMap<string, LineCreditChoice>;
  currency: string;
  locale: string;
};

/** Never turn a full credit into a manual amount: only one releases work. */
export const choiceFor = (
  choices: ReadonlyMap<string, LineCreditChoice>,
  line: CreditableLine,
): LineCreditChoice => {
  const choice = choices.get(line.id) ?? { type: "full" };
  return choice.type === "full" && !canCreditInFull(line)
    ? { type: NO_LINE_CREDIT }
    : choice;
};

/**
 * The `creditLines` a credit note is created with, in line order. An amount
 * is typed in major units of the invoice currency and may not exceed the
 * line's unreserved net amount.
 */
export const creditLinesOf = ({
  lines,
  choices,
  currency,
  locale,
}: CreditLinesOptions): CreditLinesResult => {
  const creditLines: CreditLineInput[] = [];
  for (const line of lines.filter(isCreditableLine)) {
    const choice = choiceFor(choices, line);
    switch (choice.type) {
      case "none":
        break;
      case "full":
        creditLines.push({ type: "full", lineId: line.id });
        break;
      case "amount": {
        const amount = parseLocaleMinorUnits({
          amount: choice.input,
          currency,
          locale,
        });
        if (amount.isErr()) {
          return {
            type: "invalid",
            lineId: line.id,
            problem: "invalid_format",
          };
        }
        if (amount.value <= 0) {
          return { type: "invalid", lineId: line.id, problem: "not_positive" };
        }
        if (amount.value > lineNetLimit(line)) {
          return {
            type: "invalid",
            lineId: line.id,
            problem: "more_than_line",
          };
        }
        creditLines.push({
          type: "amount",
          lineId: line.id,
          netAmountMinor: amount.value,
        });
        break;
      }
      default:
        choice satisfies never;
        return panic("Unknown line credit choice");
    }
  }
  return creditLines.length === 0
    ? { type: "empty" }
    : { type: "ok", creditLines };
};
