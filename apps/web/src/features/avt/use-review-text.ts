import { useRef, useState } from "react";

import { useIsMounted } from "@stll/ui/effects";

import { useSingleFlight } from "@/hooks/use-single-flight";
import { detached } from "@/lib/detached";

type ReviewTextOptions = {
  initial: string;
  onSubmit: (text: string) => Promise<boolean>;
  onClose: () => void;
};

export const useReviewText = ({
  initial,
  onSubmit,
  onClose,
}: ReviewTextOptions) => {
  const [text, setText] = useState(initial);
  const flight = useSingleFlight();
  const revision = useRef(0);
  const isMounted = useIsMounted();

  const submit = async () => {
    const submitted = revision.current;
    const saved = await onSubmit(text.trim());
    // A retry or a slow response may finish after another edit.
    if (saved && isMounted() && revision.current === submitted) {
      onClose();
    }
  };

  return {
    text,
    saving: flight.pending,
    edit: (value: string) => {
      revision.current++;
      setText(value);
    },
    save: () => {
      detached(flight.run(submit), "claim-review.save-text");
    },
  };
};
