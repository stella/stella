import { panic } from "better-result";

import { MiddleTruncate } from "@stll/ui/middle-truncate";
import { TaskName } from "@stll/ui/task-name";
import { TruncatedText } from "@stll/ui/truncated-text";

import type { EntityKind } from "@/lib/types";

type EntryNameProps = {
  kind: EntityKind;
  name: string;
};

/**
 * An entry's name in the tree, on one line. The kind decides which end
 * survives a narrow column, never the name: a folder can have a dot and a file
 * no extension. A folder is told apart by how its name starts, a file by how
 * it ends (its version, date, extension).
 */
export const EntryName = ({ kind, name }: EntryNameProps) => {
  switch (kind) {
    case "task":
      return (
        <TruncatedText>
          <TaskName name={name} />
        </TruncatedText>
      );
    case "folder":
      return <TruncatedText dir="auto">{name}</TruncatedText>;
    case "document":
    case "link":
    case "message":
      return <MiddleTruncate value={name} />;
    default:
      kind satisfies never;
      return panic(`Unknown entry kind: ${String(kind)}`);
  }
};
