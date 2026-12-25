import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";
import { stableStringify } from "@stll/stable-stringify";

import type { SafeId } from "@/api/lib/branded-types";
import type { DocumentSource } from "@/api/lib/document-source";
import { brandPersistedEntityVersionId } from "@/api/lib/safe-id-boundaries";
import { uuidV8FromSha256Hex } from "@/api/lib/uuid-v8";

type ComparisonVersionIdentity = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  userId: SafeId<"user">;
  filePropertyId: SafeId<"property">;
  source: Extract<DocumentSource, { kind: "comparison" }>;
};

/** Immutable comparison inputs identify one saved artifact, including on retry. */
export const comparisonVersionId = (identity: ComparisonVersionIdentity) => {
  const digest = hashSha256Hex(
    stableStringify({
      operation: "documents.compare",
      revisionFormat: "folio-exact",
      ...identity,
    }),
  );
  return brandPersistedEntityVersionId(uuidV8FromSha256Hex(digest));
};
