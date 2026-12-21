import { collectFileAnonymizationTerms } from "@/lib/anonymize/file-anonymization-policy.logic";
import { fetchAnonymizationAllowlist } from "@/lib/workspaces/queries/anonymization-allowlist";
import { fetchAnonymizationTerms } from "@/lib/workspaces/queries/anonymization-terms";

export type FilePreviewPolicy = {
  vocabulary: Awaited<ReturnType<typeof fetchAnonymizationTerms>>;
  allowlist: Awaited<ReturnType<typeof fetchAnonymizationAllowlist>>;
};

type DetectFileAnonymizationTermsOptions = {
  text: string;
  workspaceId: string;
} & (
  | { purpose: "preview"; policy: FilePreviewPolicy }
  | { purpose: "export"; entityId: string | null }
);

export const detectFileAnonymizationTerms = async (
  options: DetectFileAnonymizationTermsOptions,
) => {
  const { workspaceId, text } = options;
  // A staleTime of zero still joins a pending preview. Each export needs
  // both reads to start after the user requested or confirmed it.
  const [vocabulary, allowlist, { anonymizeChatTextInWorker }] =
    await Promise.all([
      options.purpose === "export"
        ? fetchAnonymizationTerms(workspaceId)
        : options.policy.vocabulary,
      options.purpose === "export"
        ? fetchAnonymizationAllowlist({
            workspaceId,
            entityId: options.entityId,
          })
        : options.policy.allowlist,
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
