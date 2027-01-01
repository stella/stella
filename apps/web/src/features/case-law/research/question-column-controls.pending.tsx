import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { PlusIcon } from "@stll/ui/icons";

import { PendingText } from "@/components/pending-text";

/**
 * The question controls while the reader's questions are still being read:
 * the add button's face, which keeps its glyph alone in a narrow row as the
 * button does. The results toolbar's loading view draws the same face before
 * its page is there.
 */
export const QuestionColumnControlsPending = ({
  label,
}: {
  label?: string | undefined;
}) => (
  <div aria-label={label} role="status">
    {label === undefined && (
      <span className="sr-only">
        <PendingText id="common.loading" />
      </span>
    )}
    <ButtonFace size="xs" variant="muted">
      <PlusIcon className="size-3" />
      <span className="hidden @2xl/results-toolbar:inline">
        <FaceLabelPending className="w-16" />
      </span>
    </ButtonFace>
  </div>
);
