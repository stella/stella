import { createContext, use, useId } from "react";
import type { ReactNode } from "react";

import { panic } from "better-result";

import { LockIcon } from "../icons";
import { cn } from "../lib/utils";
import {
  CHOICE_CARD_BOX_CLASS_NAME,
  CHOICE_CARD_LABEL_CLASS_NAME,
} from "./label-classes";

/**
 * How a setup screen offers a choice, on every surface: one card per answer
 * with its radio, one radio group per choice. Only this file draws radios
 * and choice cards for setup (`no-hand-rolled-setup-choice`).
 */

/** The `name` the radios of one choice share. */
const ChoiceName = createContext<string | null>(null);

/** One choice: its cards in one radio group named `label`, so the arrow
 *  keys move between the answers and Tab enters and leaves the group. */
export const ChoiceGroup = ({
  children,
  label,
}: {
  children: ReactNode;
  label: string;
}) => {
  const name = useId();
  return (
    <ChoiceName value={name}>
      <div aria-label={label} className="flex flex-col gap-3" role="radiogroup">
        {children}
      </div>
    </ChoiceName>
  );
};

type ChoiceCardProps = {
  checked: boolean;
  /** One short line: what the answer means or, where it is not offered, why.
   *  There is no second one, so a choice reads at a glance. */
  description: string;
  /** Controls that belong to the answer (a download, a model, a key). They
   *  show inside the card, once it is chosen. */
  details?: ReactNode;
  disabled?: boolean;
  /** Someone else decided; the description says who. */
  locked?: boolean;
  /** At the card's end, where the card has room beside the text: the marks of
   *  what the answer brings, all of them named in the description. */
  marks?: ReactNode;
  onChoose: () => void;
  title: string;
  value: string;
};

/** One answer of a choice with its name and what it means, as a card of
 *  its own inside a `ChoiceGroup`. */
export const ChoiceCard = ({
  checked,
  description,
  details,
  disabled = false,
  locked = false,
  marks,
  onChoose,
  title,
  value,
}: ChoiceCardProps) => {
  const name = use(ChoiceName) ?? panic("A ChoiceCard needs a ChoiceGroup");
  return (
    <div
      className={cn("@container/choice", CHOICE_CARD_BOX_CLASS_NAME)}
      data-checked={checked ? "" : undefined}
      data-slot="choice-card"
    >
      <label className={CHOICE_CARD_LABEL_CLASS_NAME}>
        <input
          checked={checked}
          className="accent-primary mt-0.5 size-4 shrink-0"
          disabled={disabled}
          name={name}
          onChange={onChoose}
          type="radio"
          value={value}
        />
        <span className="min-w-0 flex-1">
          <span className="text-foreground block text-sm font-medium">
            {title}
          </span>
          <span className="text-muted-foreground mt-0.5 flex gap-1.5 text-sm leading-relaxed text-pretty">
            {locked ? (
              <span className="flex h-lh items-center">
                <LockIcon className="size-3.5 shrink-0" />
              </span>
            ) : null}
            {description}
          </span>
        </span>
        {marks === undefined ? null : (
          <span
            aria-hidden="true"
            className="hidden shrink-0 items-center gap-2 self-center @sm/choice:flex"
          >
            {marks}
          </span>
        )}
      </label>
      {/* The label's padding, radio and gap: the details start where its text
          does. */}
      {checked && details !== undefined ? (
        <div className="ps-10 pe-3 pb-3">{details}</div>
      ) : null}
    </div>
  );
};
