import { Fragment } from "react";

import { panic } from "better-result";

import { TaskName } from "@stll/ui/task-name";
import { TruncatedText } from "@stll/ui/truncated-text";

import type { EntityKind } from "@/lib/types";

type EntryNameProps = {
  kind: EntityKind;
  name: string;
};

/** Wrap at separators before breaking a long word. Keep the actual name intact for copying. */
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
      return (
        <TruncatedText
          className="font-medium [overflow-wrap:anywhere] whitespace-normal"
          dir="auto"
          lines={2}
          title={name}
          hint={false}
        >
          {Array.from(name.matchAll(/[^_.-]+[_.-]?|[_.-]/gu), (match) => (
            <Fragment key={match.index}>
              {match.index > 0 && <wbr />}
              {match[0]}
            </Fragment>
          ))}
        </TruncatedText>
      );
    default:
      kind satisfies never;
      return panic(`Unknown entry kind: ${String(kind)}`);
  }
};
