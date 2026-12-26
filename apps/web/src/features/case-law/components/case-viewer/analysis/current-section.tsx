import { useState } from "react";

import { useTranslations } from "use-intl";

import { ReaderAiLabel } from "@stll/decision-reader/reader-ai-label";
import { Button } from "@stll/ui/button";
import { useObservedValue } from "@stll/ui/effects-dom";
import { ChevronUpIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { useReaderSection } from "@/components/legal-reader/reader-section-provider";

/** The heading a margin note prints, as it is written. */
const NOTE_HEADING_ATTRIBUTE = "data-note-heading";

/** What the page's floating controls cover at the foot of the notes. */
const COVERED_FOOT = "0px 0px -15% 0px";

/**
 * Whether a note beside the text already shows this name. Asked of the
 * browser's own clipping, so a heading cut by the top edge no longer counts
 * and the section takes over in the same place.
 */
const useNamedByNote = (
  section: HTMLElement | null,
  name: string | null,
): boolean =>
  useObservedValue<HTMLElement, boolean>(
    section,
    (element, emit) => {
      const column = element.parentElement;
      if (column === null || name === null) {
        emit(false);
        return () => undefined;
      }
      const visible = new Set<Element>();
      const watched = new Set<Element>();
      const intersections = new IntersectionObserver(
        (entries) => {
          for (const { isIntersecting, target } of entries) {
            if (isIntersecting) {
              visible.add(target);
            } else {
              visible.delete(target);
            }
          }
          emit(visible.size > 0);
        },
        { rootMargin: COVERED_FOOT, threshold: 0.99 },
      );
      const watch = () => {
        const headings = new Set(
          [...column.querySelectorAll(`[${NOTE_HEADING_ATTRIBUTE}]`)].filter(
            (heading) =>
              heading.getAttribute(NOTE_HEADING_ATTRIBUTE)?.toLowerCase() ===
              name.toLowerCase(),
          ),
        );
        for (const heading of watched) {
          if (!headings.has(heading)) {
            intersections.unobserve(heading);
            watched.delete(heading);
            visible.delete(heading);
          }
        }
        for (const heading of headings) {
          if (!watched.has(heading)) {
            intersections.observe(heading);
            watched.add(heading);
          }
        }
        // Each heading newly watched reports by itself, on the next frame.
        if (visible.size === 0 && watched.size === 0) {
          emit(false);
        }
      };
      const notes = new MutationObserver(watch);
      notes.observe(column, { childList: true, subtree: true });
      watch();
      return () => {
        intersections.disconnect();
        notes.disconnect();
      };
    },
    [name],
    false,
  );

/**
 * The heading of the passage under the reader's eye, held at the top of the
 * text while they scroll, with its parent for the path: the decision's own,
 * or a marked one of the AI notes where the court printed none. A click
 * returns to where the section starts. Pinned at the top of the notes column
 * beside the text, inside the scroll container so `sticky` can hold it;
 * nothing shows until a heading has scrolled past the top, nor while a note
 * below shows the same name; the keyboard still reaches it there.
 */
export const CurrentSection = () => {
  const t = useTranslations();
  const { current, jumpBack, parent } = useReaderSection();
  const [section, setSection] = useState<HTMLElement | null>(null);
  const namedByNote = useNamedByNote(section, current?.label ?? null);

  return (
    // Out of the flow (a sticky box of no height) at the top of the notes
    // column, so the notes keep their places and the text stays untouched.
    <div className="sticky top-0 z-10 h-0" ref={setSection}>
      <div
        aria-hidden={current === null}
        data-slot="reader-current-section"
        className={cn(
          "bg-background absolute inset-x-0 top-0 py-2 transition-opacity duration-150",
          current === null || namedByNote
            ? "pointer-events-none opacity-0"
            : "opacity-100",
          namedByNote &&
            "has-focus-visible:pointer-events-auto has-focus-visible:opacity-100",
        )}
        inert={current === null}
      >
        {/* The category's colour marks the section on its start edge; the
            reader's sans face for chrome inherits into the button. */}
        <div
          className="reader-chrome flex border-s-[3px]"
          style={{
            borderInlineStartColor:
              current === null
                ? "transparent"
                : `var(${current.color ?? "--border"})`,
          }}
        >
          <Button
            className="group/plain flex flex-1"
            disabled={current === null}
            disabledReason={t("caseLaw.analysis.noCurrentSection")}
            onClick={jumpBack}
            tooltip={
              current === null ? undefined : t("caseLaw.analysis.backToSection")
            }
            variant="plain"
          >
            <span className="text-foreground-strong-muted group-hover/plain:text-foreground flex w-full items-center gap-1.5 py-1 ps-2.5 pe-2 text-xs">
              <span className="min-w-0 flex-1 text-xs">
                {parent !== null && (
                  <span className="text-muted-foreground text-2xs block">
                    {parent.label}
                  </span>
                )}
                <TruncatedText className="font-medium">
                  {current?.label}
                  {current?.title !== undefined && ` ${current.title}`}
                </TruncatedText>
              </span>
              <ChevronUpIcon
                aria-hidden="true"
                className="text-muted-foreground size-3.5 shrink-0"
              />
            </span>
          </Button>
          {current?.ai !== undefined && (
            <span className="text-2xs shrink-0 self-center pe-2">
              <ReaderAiLabel context="caseLaw" label={current.ai.label} />
            </span>
          )}
        </div>
      </div>
    </div>
  );
};
