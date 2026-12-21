import type { QueryClient } from "@tanstack/react-query";

import { collectFileAnonymizationTerms } from "@/lib/anonymize/file-anonymization-policy.logic";
import {
  anonymizationAllowlistOptions,
  fetchAnonymizationAllowlist,
} from "@/lib/workspaces/queries/anonymization-allowlist";
import {
  anonymizationTermsOptions,
  fetchAnonymizationTerms,
} from "@/lib/workspaces/queries/anonymization-terms";

type DetectFileAnonymizationTermsOptions = {
  text: string;
  workspaceId: string;
  entityId: string | null;
} & ({ purpose: "preview"; queryClient: QueryClient } | { purpose: "export" });

export const detectFileAnonymizationTerms = async (
  options: DetectFileAnonymizationTermsOptions,
) => {
  const { workspaceId, entityId, text } = options;
  // A staleTime of zero still joins a pending preview. Each export needs
  // both reads to start after the user requested or confirmed it.
  const [vocabulary, allowlist, { anonymizeChatTextInWorker }] =
    await Promise.all([
      options.purpose === "export"
        ? fetchAnonymizationTerms(workspaceId)
        : options.queryClient.query(anonymizationTermsOptions(workspaceId)),
      options.purpose === "export"
        ? fetchAnonymizationAllowlist({ workspaceId, entityId })
        : options.queryClient.query(
            anonymizationAllowlistOptions({ workspaceId, entityId }),
          ),
      import("@/lib/anonymize/anonymize-chat-worker-client"),
    ]);
  const excludedCanonicals = allowlist.entries.map(
    ({ canonical }) => canonical,
  );
  const detected = await anonymizeChatTextInWorker({
    text,
    workspaceId,
    excludedCanonicals,
  });
  return collectFileAnonymizationTerms({
    detected: detected.pairs,
    vocabulary: vocabulary.entries,
    excludedCanonicals,
  });
};
