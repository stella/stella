import {
  OUTLOOK_AI_FROM_MAX_CHARS,
  OUTLOOK_AI_INTENT_MAX_CHARS,
  OUTLOOK_AI_SUBJECT_MAX_CHARS,
  truncateOutlookAIInput,
} from "@stll/api-contract/outlook-ai";

import type { MailSnapshot } from "@/types";

export const buildAISummaryRequest = ({
  language,
  text,
}: {
  language?: string | undefined;
  text: string;
}) => ({
  text: truncateOutlookAIInput(text),
  ...(language ? { language } : {}),
});

const emailContext = (snapshot: MailSnapshot) => {
  // An address longer than the endpoint takes is not a usable sender; a long
  // subject is cut, since its start carries the meaning.
  const sender = snapshot.from?.email;
  const originalFrom =
    sender && sender.length <= OUTLOOK_AI_FROM_MAX_CHARS ? sender : undefined;
  return {
    originalBody: truncateOutlookAIInput(snapshot.bodyText),
    originalSubject: snapshot.subject.slice(0, OUTLOOK_AI_SUBJECT_MAX_CHARS),
    ...(originalFrom ? { originalFrom } : {}),
  };
};

/** A question about the email, answered from its matter when one is given. */
export const buildAIAskRequest = ({
  language,
  question,
  skill,
  snapshot,
  workspaceId,
}: {
  language?: string | undefined;
  question: string;
  /** The selection id of the skill the answer follows. */
  skill: string | null;
  snapshot: MailSnapshot;
  workspaceId: string | null;
}) => ({
  question: question.slice(0, OUTLOOK_AI_INTENT_MAX_CHARS),
  ...emailContext(snapshot),
  ...(skill === null ? {} : { skill }),
  ...(workspaceId ? { workspaceId } : {}),
  ...(language ? { language } : {}),
});

/** A reply or a new email. The matter goes along only with a skill, which may
 *  belong to it: a draft draws on no documents. */
export const buildAIDraftRequest = ({
  intent,
  language,
  skill,
  snapshot,
  workspaceId,
}: {
  intent: string;
  language?: string | undefined;
  skill: string | null;
  snapshot: MailSnapshot;
  workspaceId: string | null;
}) => ({
  intent,
  ...emailContext(snapshot),
  ...(skill === null ? {} : { skill, ...(workspaceId ? { workspaceId } : {}) }),
  ...(language ? { language } : {}),
});
