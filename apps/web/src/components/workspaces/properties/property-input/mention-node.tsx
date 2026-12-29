import { useSuspenseQuery } from "@tanstack/react-query";
import { NodeViewWrapper } from "@tiptap/react";
import type { NodeViewProps } from "@tiptap/react";

import { cn } from "@stll/ui/utils";

import { InlinePill } from "@/components/inline-pill";
import { usePropertyDisplayName } from "@/lib/workspaces/property-display-name";
import { propertiesOptions } from "@/lib/workspaces/queries/properties";

type MentionNodeProps = NodeViewProps & {
  workspaceId: string;
};

type MentionAttrs = {
  id: string;
  label: string;
  mentionSuggestionChar: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const readMentionAttrs = (value: unknown): MentionAttrs => {
  if (!isRecord(value)) {
    return { id: "", label: "", mentionSuggestionChar: "@" };
  }

  const id = value["id"];
  const label = value["label"];
  const mentionSuggestionChar = value["mentionSuggestionChar"];

  return {
    id: typeof id === "string" ? id : "",
    label: typeof label === "string" ? label : "",
    mentionSuggestionChar:
      typeof mentionSuggestionChar === "string" ? mentionSuggestionChar : "@",
  };
};

export const MentionNode = ({ workspaceId, ...props }: MentionNodeProps) => {
  const attributes = readMentionAttrs(props.node.attrs);
  const displayName = usePropertyDisplayName();
  const { data: property } = useSuspenseQuery({
    ...propertiesOptions(workspaceId),
    select: (data) => data.find((item) => item.id === attributes.id),
  });

  return (
    <NodeViewWrapper className="inline w-fit">
      <InlinePill
        className={cn(props.selected && "ring-ring ring-1")}
        size="text"
        tone="info"
      >
        {property === undefined ? attributes.label : displayName(property)}
      </InlinePill>
    </NodeViewWrapper>
  );
};
