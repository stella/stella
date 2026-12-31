import { useTranslations } from "use-intl";

import { isEntityKind } from "@stll/api-contract";
import { Button } from "@stll/ui/button";
import { TaskName } from "@stll/ui/task-name";
import { TruncatedText } from "@stll/ui/truncated-text";

import { useReferenceActivation } from "@/components/references/reference-chip";
import { EntityIcon } from "@/components/workspaces/entity-kind-icon";
import { getEntityLinkResource } from "@/components/workspaces/tasks/task-links.logic";
import type { EntityLinkResourceInput } from "@/components/workspaces/tasks/task-links.logic";

// -- Links section --

type EntityRef = EntityLinkResourceInput & {
  name: string | null;
  kind: string;
};

type LinksSectionProps = {
  workspaceId: string;
  linkedFrom: { targetEntity: EntityRef }[];
  linkedTo: { sourceEntity: EntityRef }[];
};

export const LinksSection = ({
  workspaceId,
  linkedFrom,
  linkedTo,
}: LinksSectionProps) => {
  if (linkedFrom.length === 0 && linkedTo.length === 0) {
    return null;
  }

  return (
    <div className="border-t px-4 py-3">
      <div className="space-y-1">
        {linkedFrom.map((link) => (
          <LinkedEntityRow
            key={getEntityLinkResource(link.targetEntity).id}
            workspaceId={workspaceId}
            entityId={link.targetEntity.id}
            kind={link.targetEntity.kind}
            name={link.targetEntity.name}
          />
        ))}
        {linkedTo.map((link) => (
          <LinkedEntityRow
            key={getEntityLinkResource(link.sourceEntity).id}
            workspaceId={workspaceId}
            entityId={link.sourceEntity.id}
            kind={link.sourceEntity.kind}
            name={link.sourceEntity.name}
          />
        ))}
      </div>
    </div>
  );
};

// -- Linked entity row --

const LinkedEntityRow = ({
  name,
  kind,
  workspaceId,
  entityId,
}: {
  workspaceId: string;
  entityId: string;
  name: string | null;
  kind: string;
}) => {
  const t = useTranslations("workspaces");
  const activate = useReferenceActivation({
    entityId,
    entityKind: isEntityKind(kind) ? kind : null,
    label: name ?? t("defaultName"),
    matterId: workspaceId,
    mimeType: null,
    type: "entity",
  });
  return (
    <Button size="row" variant="ghost" onClick={activate}>
      <EntityIcon
        className="size-4 shrink-0"
        source={
          isEntityKind(kind)
            ? { type: "resolved", kind, fileName: name }
            : { type: "unknown" }
        }
      />
      <TruncatedText className="min-w-0 flex-1 text-start">
        {kind === "task" ? (
          <TaskName name={name} />
        ) : (
          (name ?? t("defaultName"))
        )}
      </TruncatedText>
    </Button>
  );
};
