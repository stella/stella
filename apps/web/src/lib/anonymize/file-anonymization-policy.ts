import type { QueryClient } from "@tanstack/react-query";

import { collectFileAnonymizationTerms } from "@/lib/anonymize/file-anonymization-policy.logic";
import { anonymizationAllowlistOptions } from "@/lib/workspaces/queries/anonymization-allowlist";
import { anonymizationTermsOptions } from "@/lib/workspaces/queries/anonymization-terms";

type DetectFileAnonymizationTermsOptions = {
  text: string;
  workspaceId: string;
  entityId: string | null;
  queryClient: QueryClient;
  purpose: "preview" | "export";
};

export const detectFileAnonymizationTerms = async ({
  text,
  workspaceId,
  entityId,
  queryClient,
  purpose,
}: DetectFileAnonymizationTermsOptions) => {
  // An export (including a confirmed retry) needs the current policy even
  // when the inspector has a fresh-looking preview from before a policy edit.
  const freshness = purpose === "export" ? { staleTime: 0 } : {};
  const [vocabulary, allowlist, { anonymizeChatTextInWorker }] =
    await Promise.all([
      queryClient.query({
        ...anonymizationTermsOptions(workspaceId),
        ...freshness,
      }),
      queryClient.query({
        ...anonymizationAllowlistOptions({ workspaceId, entityId }),
        ...freshness,
      }),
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
