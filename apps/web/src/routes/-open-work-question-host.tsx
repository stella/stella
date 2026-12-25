import { useState } from "react";

import { useMountEffect } from "@stll/ui/effects";

import { detached } from "@/lib/detached";
import type { OpenWorkQuestion } from "@/routes/-open-work-question";

/** Mounts the question about open work once the page is on screen, so it is
 *  there before anybody has work to ask about. */
export const OpenWorkQuestionHost = () => {
  const [Question, setQuestion] = useState<typeof OpenWorkQuestion | null>(
    null,
  );
  useMountEffect(() => {
    const load = async () => {
      const loaded = await import("@/routes/-open-work-question");
      setQuestion(() => loaded.OpenWorkQuestion);
    };
    detached(load(), "open-work-question.load");
  });
  return Question === null ? null : <Question />;
};
