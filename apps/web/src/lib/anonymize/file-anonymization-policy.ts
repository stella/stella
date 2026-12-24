import { sha256Hex } from "@stll/sha256/browser";

import {
  collectFileAnonymizationTerms,
  listedFileTerms,
} from "@/lib/anonymize/file-anonymization-policy.logic";
import { ClientOperationError } from "@/lib/errors/client";
import { fetchAnonymizationAllowlist } from "@/lib/workspaces/queries/anonymization-allowlist";
import { fetchAnonymizationTerms } from "@/lib/workspaces/queries/anonymization-terms";
import { fetchDocumentMask } from "@/lib/workspaces/queries/document-mask";

export type FilePreviewPolicy = {
  organization: Awaited<ReturnType<typeof fetchDocumentMask>>;
  vocabulary: Awaited<ReturnType<typeof fetchAnonymizationTerms>>;
  allowlist: Awaited<ReturnType<typeof fetchAnonymizationAllowlist>>;
};

type DetectFileAnonymizationTermsOptions = {
  text: string;
  workspaceId: string;
} & (
  | { purpose: "preview"; policy: FilePreviewPolicy }
  | { purpose: "export"; fieldId: string; entityId: string | null }
);

export const detectFileAnonymizationTerms = async (
  options: DetectFileAnonymizationTermsOptions,
) => {
  const { workspaceId, text } = options;
  // A staleTime of zero still joins a pending preview. Each export needs
  // both reads to start after the user requested or confirmed it.
  const [organization, vocabulary, allowlist, { anonymizeChatTextInWorker }] =
    await Promise.all([
      options.purpose === "export"
        ? fetchDocumentMask(workspaceId, options.fieldId)
        : options.policy.organization,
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
  if (
    organization.textSha256 !== null &&
    organization.textSha256 !== (await sha256Hex(text))
  ) {
    return await Promise.reject(
      new ClientOperationError({
        action: "document-mask",
        message:
          "The printable document changed while checking the masking policy",
      }),
    );
  }
  const excludedCanonicals = allowlist.entries.map(
    ({ canonical }) => canonical,
  );
  const detected = await anonymizeChatTextInWorker({
    text,
    workspaceId,
    excludedCanonicals,
    listedTerms: listedFileTerms(vocabulary.entries, excludedCanonicals),
  });
  const local = collectFileAnonymizationTerms({
    detected: [...detected.listed, ...detected.pairs],
    vocabulary: vocabulary.entries,
    excludedCanonicals,
  });
  // Matter exceptions cannot cancel a firm-wide mask.
  return [
    ...organization.matches.map(({ surface, label }) => ({
      text: surface,
      label,
    })),
    ...local,
  ];
};
