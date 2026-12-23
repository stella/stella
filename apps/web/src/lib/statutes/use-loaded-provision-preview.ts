import { useQuery } from "@tanstack/react-query";

import { queryView } from "@/lib/query-view.logic";
import type { ProvisionPreviewKey } from "@/lib/statutes/provision-preview";
import { provisionPreviewOptions } from "@/lib/statutes/provision-preview";

/**
 * The preview a peek or card has read, for the link beside it, or null until
 * then. It never asks for one, so a page of links reads no wording; the card
 * that reads it reports its failure.
 */
export const useLoadedProvisionPreview = (key: ProvisionPreviewKey) => {
  const view = queryView(
    useQuery({ ...provisionPreviewOptions(key), enabled: false }),
  );
  return view.type === "items" ? view.items : null;
};
