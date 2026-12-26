import { useLocalSearchParams } from "expo-router";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";

import { SaveToMatterSheet } from "@/components/save-to-matter-sheet";
import { saveDocumentPart } from "@/state/document-file";

/**
 * One part of a document's file (an attachment, a file in an archive, a
 * mailbox's message), saved into the document's own matter at first.
 */
const SavePartScreen = () => {
  const { fieldId, name, part, size, workspaceId } = useLocalSearchParams<{
    workspaceId: string;
    fieldId: string;
    part: string;
    name: string;
    size: string;
  }>();
  return (
    <SaveToMatterSheet
      fileName={name}
      matterId={workspaceId}
      save={async (target) =>
        await saveDocumentPart({ fetch, workspaceId, fieldId, part, ...target })
      }
      sizeBytes={parseIntegerToken(size, { sign: "unsigned" }).unwrapOr(0)}
    />
  );
};

export default SavePartScreen;
