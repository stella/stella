import { AI_DISCLOSURES } from "@stll/api-contract/ai-disclosure";
import type {
  AiDisclosureContext,
  ReaderAiDisclosureContext,
} from "@stll/api-contract/ai-disclosure";
import { AiLabel } from "@stll/ui/ai-label";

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
  label: string;
}) => {
  const messages = useReaderMessages();
  return (
    <AiLabel
      disclosure={messages[AI_DISCLOSURES[context].messageKey]}
      label={label}
    />
  );
};

type HostAiDisclosureMessages<C extends AiDisclosureContext> = Readonly<
  Record<(typeof AI_DISCLOSURES)[C]["messageKey"], string>
>;

/**
 * The same mark on a host's own surface outside the shared reader (the
 * desktop app's billing drafts): the surface names its context and hands over
 * its catalogue's sentence under that context's message key, as a reader host
 * does through its reader messages, so the sentence still comes from the
 * context and not from the call site.
 */
export const HostAiLabel = <C extends AiDisclosureContext>({
  context,
  label,
  messages,
}: {
  context: C;
  /** The mark's visible words, already translated. */
  label: string;
  /** The host catalogue's sentence for `context`, under its message key. */
  messages: HostAiDisclosureMessages<C>;
}) => {
  const key: (typeof AI_DISCLOSURES)[C]["messageKey"] =
    AI_DISCLOSURES[context].messageKey;
  return <AiLabel disclosure={messages[key]} label={label} />;
};
