import { TruncatedText } from "@stll/ui/truncated-text";

import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import type { EntityKind } from "@/lib/types";

type Option = {
  kind: EntityKind;
  fileName: string | null;
  mimeType: string | null;
  status?: string | null;
  label: string;
};

export const EntityOptionLabel = ({
  kind,
  fileName,
  mimeType,
  status,
  label,
}: Option) => (
  <span className="flex min-w-0 items-center gap-2">
    <EntityKindIcon
      className="size-4 shrink-0"
      kind={kind}
      fileName={fileName}
      mimeType={mimeType}
      status={status}
    />
    <TruncatedText className="min-w-0">
      <bdi>{label}</bdi>
    </TruncatedText>
  </span>
);
