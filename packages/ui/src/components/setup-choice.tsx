import { createContext, use, useId } from "react";
import type { ReactNode } from "react";

import { panic } from "better-result";

import { LockIcon } from "../icons";
import { Label } from "./label";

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
  description: string;
  /** Under the card, lined up with its text: controls that belong to the
   *  answer (a download, a model, a key). */
  details?: ReactNode;
  disabled?: boolean;
  /** Someone else decided; the note says who. */
  locked?: boolean;
  /** At the card's end: the marks of what the answer brings. */
  marks?: ReactNode;
  /** What the answer needs, or why it is not offered. */
  note?: string | undefined;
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
  note,
  onChoose,
  title,
  value,
}: ChoiceCardProps) => {
  const name = use(ChoiceName) ?? panic("A ChoiceCard needs a ChoiceGroup");
  const card = (
    <Label variant="choice-card">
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
        <span className="text-muted-foreground mt-0.5 block text-sm leading-relaxed text-pretty">
          {description}
        </span>
        {note === undefined ? null : (
          <span
            className="text-muted-foreground mt-1 flex items-center gap-1.5 text-xs"
            role="note"
          >
            {locked ? <LockIcon className="size-3.5 shrink-0" /> : null}
            {note}
          </span>
        )}
      </span>
      {marks === undefined ? null : (
        <span
          aria-hidden="true"
          className="flex shrink-0 items-center gap-2 self-center"
        >
          {marks}
        </span>
      )}
    </Label>
  );
  // One wrapper whether or not details show, so details appearing on a
  // choice keep its radio, and the focus on it, in place. The card's
  // padding, radio and gap: the details start where its text does.
  return (
    <div className="flex flex-col gap-2">
      {card}
      {details === undefined ? null : <div className="ps-10">{details}</div>}
    </div>
  );
};
