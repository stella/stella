import { Fragment } from "react";

import { panic } from "better-result";

import { MiddleTruncate } from "@stll/ui/middle-truncate";
import { TaskName } from "@stll/ui/task-name";
import { TruncatedText } from "@stll/ui/truncated-text";

import type { EntityKind } from "@/lib/types";

/**
 * `line`: one line. `wrapped`: a file's name takes a second line, for a narrow
 * list on a screen that cannot hover. `full`: all of a file's name, for the
 * row the reader opened.
 */
export type EntryNameFit = "line" | "wrapped" | "full";

type EntryNameProps = {
  fit: EntryNameFit;
  kind: EntityKind;
  name: string;
};

/** Breaks a name after its separators before it breaks inside a word. */
const WrappedName = ({ clamp, name }: { clamp: boolean; name: string }) => {
  const parts = Array.from(name.matchAll(/[^_.-]+[_.-]?|[_.-]/gu), (match) => (
    <Fragment key={match.index}>
      {match.index > 0 && <wbr />}
      {match[0]}
    </Fragment>
  ));
  // As wide as the name and aligned to the name's own start: where the page
  // reads the other way, a cut line aligned to the page's start loses its
  // ellipsis.
  const className =
    "w-fit text-start [overflow-wrap:anywhere] whitespace-normal";
  return clamp ? (
    <TruncatedText
      className={className}
      dir="auto"
      hint={false}
      lines={2}
      title={name}
    >
      {parts}
    </TruncatedText>
  ) : (
    <span className={className} dir="auto">
      {parts}
    </span>
  );
};

/**
 * An entry's name in the tree. On one line, the kind decides which end
 * survives a narrow column, never the name: a folder can have a dot and a file
 * no extension. A folder is told apart by how its name starts, a file by how
 * it ends (its version, date, extension).
 */
export const EntryName = ({ fit, kind, name }: EntryNameProps) => {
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
      return fit === "line" ? (
        <MiddleTruncate value={name} />
      ) : (
        <WrappedName clamp={fit === "wrapped"} name={name} />
      );
    default:
      kind satisfies never;
      return panic(`Unknown entry kind: ${String(kind)}`);
  }
};
