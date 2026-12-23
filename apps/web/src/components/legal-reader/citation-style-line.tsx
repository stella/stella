import { useId, useRef, useState } from "react";

import { useTranslations } from "use-intl";

import type { ReleasedCitationStyleId } from "@stll/api-contract/citation-styles";
import { Button } from "@stll/ui/button";
import { CheckIcon, ChevronDownIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { CITATION_STYLE_NAMES } from "@/lib/organization/citation-style-names";

type CitationStyleLineProps = {
  /** The style the copies above are written in. */
  style: ReleasedCitationStyleId;
  choices: readonly ReleasedCitationStyleId[];
  onChoose: (style: ReleasedCitationStyleId) => void;
};

/**
 * The style a copy is written in, at the foot of its preview: a press opens
 * the others in place. It never takes the focus on a press, which would drop
 * the reader's selected words.
 */
export const CitationStyleLine = ({
  choices,
  onChoose,
  style,
}: CitationStyleLineProps) => {
  const t = useTranslations();
  const listId = useId();
  const lineRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-1" ref={lineRef}>
      <Button
        aria-controls={open ? listId : undefined}
        aria-expanded={open}
        aria-label={`${t("settings.organization.citationStyle.title")}: ${t(CITATION_STYLE_NAMES[style])}`}
        className="block w-full"
        focusRing="inside"
        onClick={() => setOpen(!open)}
        onMouseDown={(event) => event.preventDefault()}
        variant="plain"
      >
        <span className="text-muted-foreground hover:text-foreground text-2xs flex items-center gap-1 rounded-sm px-2 py-1">
          <TruncatedText hint={false}>
            {t(CITATION_STYLE_NAMES[style])}
          </TruncatedText>
          <ChevronDownIcon
            aria-hidden="true"
            className={cn("size-3 shrink-0", open && "rotate-180")}
          />
        </span>
      </Button>
      {open && (
        <div
          aria-label={t("settings.organization.citationStyle.title")}
          id={listId}
          role="group"
        >
          {choices.map((choice) => (
            <Button
              aria-pressed={choice === style}
              className="block w-full"
              focusRing="inside"
              key={choice}
              onClick={(event) => {
                // The choice leaves with the list: a keyboard reader goes on
                // from the line, which now names the new style.
                if (event.currentTarget.matches(":focus")) {
                  lineRef.current?.querySelector("button")?.focus();
                }
                setOpen(false);
                if (choice !== style) {
                  onChoose(choice);
                }
              }}
              onMouseDown={(event) => event.preventDefault()}
              variant="plain"
            >
              <span className="hover:bg-accent text-2xs flex items-center gap-1.5 rounded-sm px-2 py-1.5 text-start">
                <CheckIcon
                  aria-hidden="true"
                  className={cn(
                    "size-3 shrink-0",
                    choice !== style && "invisible",
                  )}
                />
                {t(CITATION_STYLE_NAMES[choice])}
              </span>
            </Button>
          ))}
        </div>
      )}
    </div>
  );
};
