import { useRef, useState } from "react";

import { useIsMounted } from "@stll/ui/effects";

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
  const [saving, setSaving] = useState(false);
  const revision = useRef(0);
  const isMounted = useIsMounted();

  const submit = async () => {
    const submitted = revision.current;
    setSaving(true);
    const saved = await onSubmit(text.trim());
    if (isMounted()) {
      setSaving(false);
      // A retry or a slow response may finish after another edit.
      if (saved && revision.current === submitted) {
        onClose();
      }
    }
  };

  return {
    text,
    saving,
    edit: (value: string) => {
      revision.current++;
      setText(value);
    },
    save: () => {
      if (!saving) {
        detached(submit(), "claim-review.save-text");
      }
    },
  };
};
