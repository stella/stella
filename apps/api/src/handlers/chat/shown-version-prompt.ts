import { panic } from "better-result";

import type { ChatMessageMetadata } from "@/api/handlers/chat/persisted-chat-types";
import type { ShownVersion } from "@/api/lib/entity-versions/shown-version";

/** The version a question was asked on, as it is stored with the question. */
export const askedOnVersionOf = (
  shown: ShownVersion | undefined,
): ChatMessageMetadata["askedOnVersion"] =>
  shown === undefined || shown.type === "unavailable"
    ? undefined
    : {
        entityId: shown.entityId,
        fieldId: shown.fieldId,
        versionId: shown.versionId,
        versionNumber: shown.versionNumber,
        shownAs: shown.type,
      };

/** Which version of the open file the turn's tools read. */
export type OpenFileReader =
  | { type: "version_on_screen"; readContent: string; readDocument: string }
  /** A run on the member's computer: its stella tools know no screen. */
  | {
      type: "current_version";
      /** Whether the run was given the version on screen some other way: its
       *  file in the run's folder, or the text its editor shows. */
      onScreen: "given" | "not_given";
    }
  /** Nothing to read with: the prompt and the messages are all it has. */
  | { type: "none" };

type ShownVersionLinesOptions = {
  messages: readonly { metadata?: ChatMessageMetadata | undefined }[];
  reader: OpenFileReader;
  shown: ShownVersion | undefined;
};

/** What a reader of an earlier version is told about it. */
const earlierVersionLine = (
  reader: OpenFileReader,
  versionNumber: number,
): string => {
  const open = `VERSION ON SCREEN: The user has version ${versionNumber} of this file open, which is not its current version.`;
  const aboutIt = `State in the answer that it is about version ${versionNumber}, not the current one.`;
  switch (reader.type) {
    case "none":
      return `${open} ${aboutIt}`;
    case "current_version": {
      const tools = `stella's tools return the text of the current version only: never present it as version ${versionNumber}`;
      return reader.onScreen === "given"
        ? `${open} ${aboutIt} ${tools}, and say so where the answer uses it.`
        : `${open} Only the current version can be read in this run. ${tools}, and state in the answer that it is about the current version because version ${versionNumber} could not be read.`;
    }
    case "version_on_screen": {
      const { readContent, readDocument } = reader;
      return `${open} ${aboutIt}\n\`${readContent}\` and \`${readDocument}\` return version ${versionNumber} for it. If it cannot be read, say so; never answer from another version in its place. Read another version only when the user asks about it or about what changed: list the versions with \`include_versions\` in \`${readDocument}\`, pass the version's id, and name every version you used. A playbook review checks the current version: say so before you start one.`;
    }
    default:
      reader satisfies never;
      return panic(`Unhandled reader: ${String(reader)}`);
  }
};

/**
 * What the model has to know about versions of the open file. Empty for a
 * chat that only ever had the current version on screen, so an ordinary turn
 * carries nothing about versions.
 */
export const shownVersionLines = ({
  messages,
  reader,
  shown,
}: ShownVersionLinesOptions): string[] => {
  if (shown === undefined) {
    return [];
  }
  if (shown.type === "unavailable") {
    return [
      "VERSION ON SCREEN: The version of this file the user has open no longer exists, so it cannot be read. Say so, and never answer from another version in its place.",
    ];
  }
  const lines: string[] = [];
  if (shown.type === "earlier") {
    lines.push(earlierVersionLine(reader, shown.versionNumber));
  }
  const askedBefore = new Set(
    messages.flatMap(({ metadata }) => {
      const asked = metadata?.askedOnVersion;
      return asked?.entityId === shown.entityId &&
        asked.versionId !== shown.versionId
        ? [asked.versionNumber]
        : [];
    }),
  );
  if (askedBefore.size > 0) {
    const numbers = [...askedBefore]
      .toSorted((a, b) => a - b)
      .map((versionNumber) => `version ${versionNumber}`)
      .join(", ");
    lines.push(
      `EARLIER QUESTIONS: Some earlier questions in this chat were asked with ${numbers} on screen; version ${shown.versionNumber}${shown.type === "current" ? ", the current one," : ""} is on screen now. Their answers describe the version they were asked on: read the file again before you quote it or rely on them, and say which version the answer is about.`,
    );
  }
  return lines;
};
