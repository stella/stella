import type { ReactNode } from "react";

import { createChatCommandLedger } from "@stll/api-contract/chat-command-ledger";

const { ThreadDrafts } = await import("@/components/thread-drafts");
const { getChatDrafts } = await import("@/native/chat-drafts");

type DraftDestination = Parameters<ReturnType<typeof getChatDrafts>["open"]>[0];

/**
 * The thread's drafts around a card, already read from the device, so the
 * card is on screen with the first render.
 */
export const openCardDrafts = async (destination: DraftDestination) => {
  const editor = getChatDrafts().open(destination);
  const { promise, resolve } = Promise.withResolvers<undefined>();
  const read = () => {
    if (editor.snapshot()) {
      resolve(undefined);
    }
  };
  const unsubscribe = editor.subscribe(read);
  read();
  await promise;
  const commands = createChatCommandLedger({
    digest: async (text) => await Promise.resolve(text),
  });
  return {
    close: unsubscribe,
    CardDrafts: ({ children }: { children: ReactNode }) => (
      <ThreadDrafts
        commands={commands}
        destination={destination}
        dictated={undefined}
        keptId={undefined}
        refreshing={false}
        shareId={undefined}
      >
        {children}
      </ThreadDrafts>
    ),
  };
};
