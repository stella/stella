import type { ChatAnonResult } from "@stll/anonymize-chat";
import type { ListedTerm } from "@stll/anonymize-chat/listed-terms";

export type AnonymizeChatWorkerRequest = {
  id: number;
  locale?: string | undefined;
  text: string;
  workspaceId: string;
  /** Terms whose passages the result reports next to the detected names. */
  listedTerms?: readonly ListedTerm[];
  excludedCanonicals?: readonly string[];
};

export type AnonymizeChatWorkerResult = ChatAnonResult & {
  listed: readonly { original: string; label: string }[];
};

export type AnonymizeChatWorkerResponse =
  | { id: number; ok: true; result: AnonymizeChatWorkerResult }
  | { id: number; ok: false; error: string };
