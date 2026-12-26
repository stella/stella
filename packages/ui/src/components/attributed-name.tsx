"use client";

import type { ReactElement, ReactNode } from "react";

import { cn } from "../lib/utils";

/** Who wrote a heading that the document did not print, already translated. */
export type NameAuthor = { label: string };

/** A heading as one line of text, with its author where it has one. */
export const nameWithAuthor = (
  name: string,
  ai: NameAuthor | undefined,
): string => (ai === undefined ? name : `${name} (${ai.label})`);

type AttributedNameProps = {
  /** Undefined for a heading the document printed. */
  ai: NameAuthor | undefined;
  /** The heading's words. */
  children: ReactNode;
  /**
   * What the words stand in: a button, or plain text. It is handed the words
   * with their author, so its accessible name always says who wrote them.
   */
  control: (content: ReactNode) => ReactElement;
  /** The visible mark, a control of its own that follows the first one. */
  mark: (label: string) => ReactElement;
  markClassName?: string | undefined;
  /**
   * The author of the heading this one is read together with, whose mark is
   * already on screen: one visible mark then stands for both. The name still
   * says its own author.
   */
  markedWith?: NameAuthor | undefined;
};

/**
 * A heading that may be a model's. The words reach the page only together
 * with their author: said inside the control, shown beside it or beside the
 * heading it is read with.
 */
export const AttributedName = ({
  ai,
  children,
  control,
  mark,
  markClassName,
  markedWith,
}: AttributedNameProps) =>
  ai === undefined ? (
    control(children)
  ) : (
    <>
      {control(
        <>
          {children}
          <span className="sr-only">{` (${ai.label})`}</span>
        </>,
      )}
      {markedWith?.label !== ai.label && (
        <span
          className={cn("text-2xs shrink-0", markClassName)}
          data-slot="heading-ai-mark"
        >
          {mark(ai.label)}
        </span>
      )}
    </>
  );
