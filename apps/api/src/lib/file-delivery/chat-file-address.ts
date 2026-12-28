import * as v from "valibot";

import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";

/**
 * How a run names a file its own chat already holds where a tool takes a
 * download URL. It is an address, not a grant: only a call of a run may use
 * it, and only for a file of that run's chat. A stored `stella://file::` part
 * does not parse as a URL, which the tool's input requires.
 */
const CHAT_FILE_ADDRESS_PREFIX = "stella://chat-file/";

const chatFileIdSchema = resourceIdSchema("userFile");

export const chatFileAddress = (id: SafeId<"userFile">): string =>
  `${CHAT_FILE_ADDRESS_PREFIX}${id}`;

/** The chat file an address names; null for every other URL. */
export const chatFileIdFromAddress = (
  url: string,
): SafeId<"userFile"> | null => {
  if (!url.startsWith(CHAT_FILE_ADDRESS_PREFIX)) {
    return null;
  }
  const id = v.safeParse(
    chatFileIdSchema,
    url.slice(CHAT_FILE_ADDRESS_PREFIX.length),
  );
  return id.success ? id.output : null;
};
