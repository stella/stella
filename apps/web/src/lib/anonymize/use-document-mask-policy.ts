import { useQuery } from "@tanstack/react-query";

import type { FilePreviewPolicy } from "@/lib/anonymize/file-anonymization-policy";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { anonymizationAllowlistOptions } from "@/lib/workspaces/queries/anonymization-allowlist";
import { anonymizationTermsOptions } from "@/lib/workspaces/queries/anonymization-terms";
import { documentMaskOptions } from "@/lib/workspaces/queries/document-mask";

type DocumentPolicyOptions = {
  workspaceId: string;
  fieldId: string | null;
  entityId: string | null;
  enabled: boolean;
};

// The facet can manage matter terms without a document. Neither viewer may
// start detecting with just one or two of the three policy reads.
export const useDocumentMaskPolicy = ({
  workspaceId,
  fieldId,
  entityId,
  enabled,
}: DocumentPolicyOptions) => {
  const termsQuery = useQuery({
    ...anonymizationTermsOptions(workspaceId),
    enabled,
  });
  const termsQueryView = queryView(termsQuery);
  useQueryViewError(termsQueryView, "useDocumentMaskPolicy:terms");
  const allowlistQuery = useQuery({
    ...anonymizationAllowlistOptions({ workspaceId, entityId }),
    enabled: enabled && fieldId !== null,
  });
  const allowlistQueryView = queryView(allowlistQuery);
  useQueryViewError(allowlistQueryView, "useDocumentMaskPolicy:exceptions");
  const documentMaskQuery = useQuery({
    ...documentMaskOptions({ workspaceId, fieldId }),
    enabled: enabled && fieldId !== null,
  });
  const documentMaskView = queryView(documentMaskQuery);
  useQueryViewError(documentMaskView, "useDocumentMaskPolicy:organization");
  const policy =
    enabled &&
    fieldId !== null &&
    documentMaskQuery.status === "success" &&
    termsQuery.status === "success" &&
    allowlistQuery.status === "success"
      ? ({
          organization: documentMaskQuery.data,
          vocabulary: termsQuery.data,
          allowlist: allowlistQuery.data,
        } satisfies FilePreviewPolicy)
      : null;
  const policyError =
    termsQuery.isError || allowlistQuery.isError || documentMaskQuery.isError;
  return {
    policy,
    policyError,
    termsQuery,
    termsQueryView,
    allowlistQuery,
    allowlistQueryView,
    documentMaskQuery,
    documentMaskView,
  };
};
