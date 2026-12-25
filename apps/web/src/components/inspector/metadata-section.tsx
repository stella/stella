import { type ReactNode, type Ref, useState } from "react";
import { flushSync } from "react-dom";

import { useTranslations } from "use-intl";

import {
  Accordion,
  AccordionItem,
  AccordionPanel,
  AccordionTrigger,
} from "@stll/ui/accordion";

/**
 * One fact about a document: its name at the start, its value beside it. Every
 * row of the tab shares these two edges. A row with a control inside passes
 * phrasing content only, so the row may stand inside a button.
 */
export const MetadataRow = ({
  children,
  label,
  marked = false,
}: {
  children: ReactNode;
  label: ReactNode;
  /** Whether the tab's opening lines point at this row. */
  marked?: boolean;
}) => {
  const t = useTranslations();
  return (
    <span className="grid grid-cols-[8.5rem_minmax(0,1fr)] items-start gap-x-3 px-2 py-1.5 text-start text-sm leading-5">
      <span className="text-muted-foreground min-w-0 wrap-break-word">
        {label}
        {marked && (
          <>
            <span
              aria-hidden="true"
              className="bg-warning ms-1.5 inline-block size-1.5 rounded-full align-middle"
            />
            <span className="sr-only">
              {` (${t("inspector.metadata.documentProperties.unusual.heading")})`}
            </span>
          </>
        )}
      </span>
      <span className="text-foreground min-w-0 wrap-break-word">
        {children}
      </span>
    </span>
  );
};

/** A value that is not known. */
export const MetadataBlank = () => (
  <span className="text-muted-foreground">—</span>
);

/** The one item of a fold's accordion. */
const FOLD_VALUE = "fold";

export type MetadataFoldState = readonly [
  open: boolean,
  setOpen: (open: boolean) => void,
];

const nextFrame = async () =>
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve());
  });

/**
 * Opens a fold from elsewhere in the tab and brings it into view. The last
 * fold of the tab has room below it only once it has grown, so the scroll
 * waits for that.
 */
export const revealFold = async (
  fold: HTMLElement | null,
  open: () => void,
) => {
  flushSync(open);
  if (fold === null) {
    return;
  }
  fold.querySelector("button")?.focus({ preventScroll: true });
  // The panel starts to grow in the frame after the one it mounts in.
  await nextFrame();
  await nextFrame();
  await Promise.allSettled(
    fold.getAnimations({ subtree: true }).map(async ({ finished }) => {
      await finished;
    }),
  );
  fold.scrollIntoView({ block: "start" });
};

type MetadataFoldProps = {
  children: ReactNode;
  /** The owner's open state, when something else in the tab opens the fold. */
  openState?: MetadataFoldState | undefined;
  ref?: Ref<HTMLDivElement> | undefined;
  /** What the fold holds, said without opening it: a count, a name. */
  summary?: string | number | undefined;
  title: string;
};

/**
 * A part of the tab most readers never open. It is one quiet line until then,
 * and what it holds mounts, and is requested, with the first opening.
 */
export const MetadataFold = ({
  children,
  openState,
  ref,
  summary,
  title,
}: MetadataFoldProps) => {
  const ownState = useState(false);
  const [open, setOpen] = openState ?? ownState;
  return (
    <div className="border-t px-4" ref={ref}>
      <Accordion
        hiddenUntilFound={false}
        onValueChange={(value) => setOpen(value.length > 0)}
        value={open ? [FOLD_VALUE] : []}
      >
        <AccordionItem value={FOLD_VALUE}>
          <AccordionTrigger
            size="sm"
            {...(summary === undefined ? {} : { trailing: summary })}
          >
            {title}
          </AccordionTrigger>
          <AccordionPanel size="sm">
            {/* The rows bring their own inset. */}
            <div className="-mx-4">{children}</div>
          </AccordionPanel>
        </AccordionItem>
      </Accordion>
    </div>
  );
};
