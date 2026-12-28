import { useTranslations } from "use-intl";

import { Heading } from "@stll/ui/heading";
import { LinkIcon } from "@stll/ui/icons";
import { TaskName } from "@stll/ui/task-name";
import { TruncatedText } from "@stll/ui/truncated-text";

import { getEntityLinkResource } from "@/components/workspaces/tasks/task-links.logic";
import type { EntityLinkResourceInput } from "@/components/workspaces/tasks/task-links.logic";

// -- Links section --

type EntityRef = EntityLinkResourceInput & {
  name: string | null;
  kind: string;
};

type LinksSectionProps = {
  linkedFrom: { targetEntity: EntityRef }[];
  linkedTo: { sourceEntity: EntityRef }[];
};

export const LinksSection = ({ linkedFrom, linkedTo }: LinksSectionProps) => {
  const t = useTranslations("tasks");

  if (linkedFrom.length === 0 && linkedTo.length === 0) {
    return null;
  }

  return (
    <div className="border-t px-4 py-3">
      <Heading className="mb-2" level={3} tone="muted" variant="note">
        {t("linkedEntities")}
      </Heading>
      <div className="space-y-1">
        {linkedFrom.map((link) => (
          <LinkedEntityRow
            key={getEntityLinkResource(link.targetEntity).id}
            kind={link.targetEntity.kind}
            name={link.targetEntity.name}
          />
        ))}
        {linkedTo.map((link) => (
          <LinkedEntityRow
            key={getEntityLinkResource(link.sourceEntity).id}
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
}: {
  name: string | null;
  kind: string;
}) => {
  const t = useTranslations("workspaces");
  return (
    <div className="flex items-center gap-2 rounded-sm px-1 py-0.5 text-sm">
      <LinkIcon className="text-muted-foreground size-3" />
      <TruncatedText>
        {kind === "task" ? (
          <TaskName name={name} />
        ) : (
          (name ?? t("defaultName"))
        )}
      </TruncatedText>
      <span className="text-muted-foreground text-xs">{kind}</span>
    </div>
  );
};
