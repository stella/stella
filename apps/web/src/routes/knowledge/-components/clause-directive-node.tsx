import { NodeViewWrapper } from "@tiptap/react";
import type { NodeViewProps } from "@tiptap/react";

import { isBlockDirectiveKind } from "@stll/template-conditions";

import { DirectiveLabel } from "@/features/knowledge/views/templates/paragraph-rendering";

export const ClauseDirectiveNodeView = ({ node }: NodeViewProps) => {
  const kind = isBlockDirectiveKind(node.attrs["kind"])
    ? node.attrs["kind"]
    : "if";
  const expression =
    typeof node.attrs["expression"] === "string"
      ? node.attrs["expression"]
      : "";

  return (
    <NodeViewWrapper
      className="clause-directive my-0.5 cursor-grab py-1.5 ps-3 select-none"
      contentEditable={false}
      data-drag-handle
    >
      <DirectiveLabel expression={expression} kind={kind} />
    </NodeViewWrapper>
  );
};
