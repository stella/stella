import { NodeViewWrapper } from "@tiptap/react";
import type { NodeViewProps } from "@tiptap/react";

import { cn } from "@stll/ui/utils";

import { InlinePill } from "@/components/inline-pill";

export const TemplateFieldMentionNode = (props: NodeViewProps) => {
  const label =
    typeof props.node.attrs["label"] === "string"
      ? props.node.attrs["label"]
      : "";
  const path =
    typeof props.node.attrs["id"] === "string" ? props.node.attrs["id"] : "";

  return (
    <NodeViewWrapper className="inline w-fit">
      <InlinePill
        className={cn(props.selected && "ring-ring ring-1")}
        size="text"
        tone="info"
      >
        {label || path}
      </InlinePill>
    </NodeViewWrapper>
  );
};
