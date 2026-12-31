import { useState } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useLayoutMeasurement } from "@stll/ui/effects-dom";
import { TruncatedText } from "@stll/ui/truncated-text";

/**
 * About-text block that clamps long copy (e.g. server-reported MCP
 * `instructions`) to a few lines, with a Show more/less toggle. The
 * toggle only appears when the text actually overflows the clamp.
 */
export const ExpandableText = ({
  text,
  lines = 5,
}: {
  text: string;
  lines?: 3 | 5;
}) => {
  const t = useTranslations();
  const [expanded, setExpanded] = useState(false);
  const [textElement, setTextElement] = useState<HTMLElement | null>(null);

  // Measure only while clamped, so overflow is detected against the
  // line-clamp height. The observer keeps it correct across font loads,
  // panel animation, and width changes; new text is measured again.
  const overflowing = useLayoutMeasurement(
    expanded ? null : textElement,
    (el) => el.scrollHeight > el.clientHeight + 1,
    [text],
    false,
  );

  return (
    <div className="flex flex-col items-start gap-1.5">
      {/* Show more is the way to the rest of the text, so no hint. */}
      <TruncatedText
        className="text-sm leading-relaxed text-pretty"
        hint={false}
        lines={expanded ? "none" : lines}
        ref={setTextElement}
        render={<p />}
      >
        {text}
      </TruncatedText>
      {(overflowing || expanded) && (
        <Button
          aria-expanded={expanded}
          // Pull back the sm button's inline padding + border so the words line up with the text above.
          className="-ms-2.5"
          onClick={() => setExpanded((prev) => !prev)}
          size="sm"
          type="button"
          variant="link"
        >
          {expanded ? t("common.showLess") : t("common.showMore")}
        </Button>
      )}
    </div>
  );
};
