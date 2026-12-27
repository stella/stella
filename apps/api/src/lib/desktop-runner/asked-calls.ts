import { EventType } from "@tanstack/ai";
import * as v from "valibot";

import {
  DESKTOP_RUNNER_DESKTOP_MESSAGE,
  type DesktopRunnerDesktopMessage,
} from "@stll/api-contract/desktop-runner";

import type { SafeId } from "@/api/lib/branded-types";
import { contentLookupKey } from "@/api/lib/content-encryption";
import { exactArgumentsText } from "@/api/lib/desktop-runner/app-calls";
import { isRecord } from "@/api/lib/type-guards";

/**
 * Which call an approval is about. A run's message is stored without the
 * credentials in it, so what identifies the arguments it asks about is taken
 * while the message is still as the computer sent it, and stored beside it as
 * a keyed hash.
 */

/** The hash of the arguments each approval in a message asks about, by request. */
export type AskedHashes = Readonly<Record<string, string>>;

/**
 * The identity of a call an approval is about, from its arguments spelled out
 * as an approval names them. Key order and absent keys do not change it; any
 * other difference does.
 */
export const askedArgumentsHash = async (
  organizationId: SafeId<"organization">,
  spelledOutArguments: unknown,
): Promise<string> =>
  await contentLookupKey(
    organizationId,
    exactArgumentsText(spelledOutArguments),
  );

/** What `message` asks about; `null` when it asks to approve no tool call. */
export const askedHashesOf = async (
  organizationId: SafeId<"organization">,
  message: DesktopRunnerDesktopMessage,
): Promise<AskedHashes | null> => {
  if (
    message.type !== DESKTOP_RUNNER_DESKTOP_MESSAGE.runEvent ||
    message.chunk.type !== EventType.RUN_FINISHED ||
    !isRecord(message.chunk["outcome"]) ||
    !Array.isArray(message.chunk["outcome"]["interrupts"])
  ) {
    return null;
  }
  const interrupts: unknown[] = message.chunk["outcome"]["interrupts"];
  const seen = new Set<unknown>();
  const repeated = new Set<unknown>();
  for (const interrupt of interrupts) {
    const id = isRecord(interrupt) ? interrupt["id"] : undefined;
    (seen.has(id) ? repeated : seen).add(id);
  }
  const hashes = new Map<string, string>();
  for (const interrupt of interrupts) {
    if (
      isRecord(interrupt) &&
      typeof interrupt["id"] === "string" &&
      // Which of several interrupts with one id a card shows is known only
      // once it is drawn, so none is hashed here: the grant is then for the
      // arguments the card shows (`recordAskedCall`).
      !repeated.has(interrupt["id"]) &&
      isRecord(interrupt["metadata"]) &&
      interrupt["metadata"]["kind"] === "approval" &&
      interrupt["metadata"]["approvalKind"] === "mcp_tool"
    ) {
      hashes.set(
        interrupt["id"],
        await askedArgumentsHash(
          organizationId,
          interrupt["metadata"]["input"],
        ),
      );
    }
  }
  return hashes.size === 0 ? null : Object.fromEntries(hashes);
};

const storedHashesSchema = v.object({
  askedHashes: v.record(v.string(), v.string()),
});

/** What was stored beside a message; nothing for one that asked nothing. */
export const storedAskedHashes = (stored: unknown): AskedHashes => {
  const parsed = v.safeParse(storedHashesSchema, stored);
  return parsed.success ? parsed.output.askedHashes : {};
};
