import { useRef, useState } from "react";

import { useIsMounted } from "@stll/ui/effects";

import { useSingleFlight } from "@/hooks/use-single-flight";
import { detached } from "@/lib/detached";

type TextSubmissionOptions = {
  initial?: string;
  onSubmit: (text: string) => Promise<boolean>;
  onAcknowledged?: () => void;
};

/** For text that remains editable during a write. The caller reports
 * refusals and owns the refresh. Only the submitted revision can clear. */
export const useTextSubmission = ({
  initial = "",
  onSubmit,
  onAcknowledged,
}: TextSubmissionOptions) => {
  const [draft, setDraft] = useState({ text: initial });
  const current = useRef(draft);
  const mounted = useIsMounted();
  const flight = useSingleFlight();

  const edit = (text: string) => {
    // Capture edits synchronously even when React batches a change back to
    // the original text with the completion of a save.
    const next = { text };
    current.current = next;
    setDraft(next);
  };
  const submit = async () => {
    const submitted = current.current;
    const saved = await onSubmit(submitted.text.trim());
    if (saved && mounted() && current.current === submitted) {
      edit("");
      onAcknowledged?.();
    }
  };
  return {
    text: draft.text,
    edit,
    saving: flight.pending,
    save: () => {
      detached(flight.run(submit), "text-submission.save");
    },
  };
};
