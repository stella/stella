import { useKeyedState, useLatestCallback } from "@stll/ui/effects";

import { objectKey } from "@/lib/object-key";

/**
 * Whether the editor shows the document it was given last. While it loads
 * one, the document from before stays on screen. A document given a second
 * time loads again, so each time it is given starts over.
 */
export const useShownDocument = (given: ArrayBuffer | undefined) => {
  const [isDocumentShown, setIsDocumentShown] = useKeyedState(
    given && objectKey(given),
    false,
  );
  return {
    isDocumentShown,
    /**
     * The editor loaded a document. The callback changes over with the effect
     * that starts the editor's next load, and a setter of an earlier document
     * does nothing, so a late report never stands for a later load.
     */
    noteDocumentLoaded: useLatestCallback(() => {
      setIsDocumentShown(true);
    }),
  };
};
