import type { ReactNode } from "react";

import { AI_DISCLOSURES } from "@stll/api-contract/ai-disclosure";
import type { ReaderAiDisclosureContext } from "@stll/api-contract/ai-disclosure";
import type { UiLocale } from "@stll/locales";
import { AiLabel } from "@stll/ui/ai-label";

import {
  HOST_AI_DISCLOSURE_TITLES,
  HOST_AI_DISCLOSURES,
} from "./host-ai-disclosures";
import type { HostAiDisclosureContext } from "./host-ai-disclosures";
import { useReaderMessages } from "./reader-adapters";

/**
 * The shared AI mark, worded from the host's reader messages: the reader
 * names a disclosure context and the host's catalogue supplies its sentence,
 * so no call site can pass a sentence of its own.
 */
export const ReaderAiLabel = ({
  context,
  label,
}: {
  context: ReaderAiDisclosureContext;
  /** The mark's visible words, already translated. */
  label: ReactNode;
}) => {
  const messages = useReaderMessages();
  return (
    <AiLabel
      disclosure={messages[AI_DISCLOSURES[context].messageKey]}
      label={label}
      title={messages["aiDisclosure.title"]}
    />
  );
};

/**
 * The mark on what a model wrote about the open decision, at the decision's
 * head: its card first says what the words are worth, then carries the
 * official disclosure.
 */
export const DecisionAiLabel = ({ label }: { label: ReactNode }) => {
  const messages = useReaderMessages();
  return (
    <AiLabel
      disclosure={messages[AI_DISCLOSURES.caseLaw.messageKey]}
      explanation={messages["caseLaw.viewer.aiWordsDetail"]}
      label={label}
      title={messages["caseLaw.viewer.aiWordsTitle"]}
    />
  );
};

/**
 * The same mark on a host's own surface outside the shared reader (the
 * desktop app's billing drafts): the surface names its context and the
 * window's language, and the sentence comes from the shared host catalogue,
 * so no call site can word a disclosure of its own.
 */
export const HostAiLabel = ({
  context,
  label,
  locale,
}: {
  context: HostAiDisclosureContext;
  /** The mark's visible words, already translated. */
  label: string;
  /** The language the surface is shown in. */
  locale: UiLocale;
}) => (
  <AiLabel
    disclosure={HOST_AI_DISCLOSURES[context][locale]}
    label={label}
    title={HOST_AI_DISCLOSURE_TITLES[locale]}
  />
);
