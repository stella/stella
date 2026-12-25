import type { ReactNode } from "react";

import { CheckIcon } from "../icons";
import { cn } from "../lib/utils";
import { DocumentMark } from "./document-mark";
import {
  SETUP_DONE_MARK_CLASS_NAME,
  SETUP_SURFACE_CLASS_NAME,
  type SetupDoneContract,
  type SetupSurfaceContract,
} from "./setup-stage.shared";
import { TruncatedText } from "./truncated-text";

/** One picture: its pieces settle in one after another when it opens. */
export const SetupScene = ({
  children,
  name,
}: {
  children: ReactNode;
  name: string;
}) => (
  <div className="absolute inset-0" data-setup-scene={name} key={name}>
    {children}
  </div>
);

/** A solid piece on the glass, such as a window, a card or a message. */
export const SetupSurface = ({ children, className }: SetupSurfaceContract) => (
  <div className={cn(SETUP_SURFACE_CLASS_NAME, className)}>{children}</div>
);

/** How much of a text the reader gets: all of it, a blur that says it is
 *  left out, or nothing. */
export type SetupFocusState = "gone" | "hidden" | "shown";

/** Text a choice shows or hides: it stays in place and leaves focus. */
export const SetupFocus = ({
  children,
  className,
  focus,
}: {
  children: ReactNode;
  className?: string;
  focus: SetupFocusState;
}) => (
  <span className={className} data-setup-focus={focus}>
    {children}
  </span>
);

/** What the product just did, such as a version it saved. */
export const SetupDone = ({ className, label }: SetupDoneContract) => (
  <SetupSurface
    className={cn("flex items-center gap-3 py-3 ps-3 pe-5", className)}
  >
    <span className={cn(SETUP_DONE_MARK_CLASS_NAME, "text-success-foreground")}>
      <CheckIcon className="size-4" />
    </span>
    <span className="text-sm font-medium">{label}</span>
  </SetupSurface>
);

/**
 * A Word document of the sample matter, its middle clause marked. Give it
 * more room than the stage has: it runs off the edge, as an open document
 * does.
 */
export const SetupDocument = ({
  className,
  clause,
  clauseFocus = "shown",
  clauseAfter,
  clauseBefore,
  matter,
}: {
  className: string;
  clause: string;
  /** The line after the clause; none where the clause ends the page. */
  clauseAfter?: string | undefined;
  clauseBefore: string;
  /** Whether the marked clause is in the document, or yet to be pasted. */
  clauseFocus?: SetupFocusState;
  matter: string;
}) => (
  <SetupSurface className={cn("flex flex-col overflow-hidden", className)}>
    <span className="flex items-center gap-2 border-b px-5 py-3 text-sm font-medium">
      <DocumentMark className="size-5 shrink-0" kind="word" />
      <TruncatedText hint={false}>
        <bdi>{matter}.docx</bdi>
      </TruncatedText>
    </span>
    <span className="flex flex-col gap-5 py-8 ps-9 pe-34 text-base leading-relaxed">
      <span className="text-2xl font-light tracking-tight">{matter}</span>
      <span>{clauseBefore}</span>
      <span
        className={cn(
          "relative isolate -mx-3 rounded-lg px-3 py-2 before:absolute before:inset-0 before:-z-10 before:rounded-lg before:bg-(--option-blue)/12 before:opacity-0 before:transition-opacity before:duration-300 motion-reduce:before:transition-none",
          clauseFocus === "shown" && "before:opacity-100",
        )}
      >
        {clauseFocus === "shown" ? null : (
          <span
            className="absolute start-3 top-3 h-5 w-0.5 bg-(--option-blue)"
            data-setup-caret=""
          />
        )}
        <SetupFocus focus={clauseFocus}>{clause}</SetupFocus>
      </span>
      {clauseAfter !== undefined && <span>{clauseAfter}</span>}
    </span>
  </SetupSurface>
);
