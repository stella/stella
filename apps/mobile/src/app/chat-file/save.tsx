import { useLocalSearchParams } from "expo-router";

import { SaveToMatterSheet } from "@/components/save-to-matter-sheet";
import { saveChatFile } from "@/state/chat-file-save";

/** A file an answer delivered, saved into the chat's own matter at first. */
const SaveChatFileScreen = () => {
  const { fileId, matterId, name, threadId } = useLocalSearchParams<{
    fileId: string;
    matterId?: string;
    name: string;
    threadId: string;
  }>();
  return (
    <SaveToMatterSheet
      fileName={name}
      matterId={matterId ?? null}
      save={async (target) =>
        await saveChatFile({ fetch, fileId, threadId, ...target })
      }
      sizeBytes={null}
    />
  );
};

export default SaveChatFileScreen;
