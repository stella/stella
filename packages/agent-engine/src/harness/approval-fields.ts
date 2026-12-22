import type { ChatLocalRunApprovalField } from "@stll/api-contract/chat-local-run-approval-paths";
import {
  CHAT_LOCAL_RUN_TOOL_NAMES,
  type ChatLocalRunToolName,
  isChatLocalRunToolName,
  parseChatLocalRunToolCall,
} from "@stll/api-contract/chat-local-run-tool";

import {
  approvalPathNames,
  PATH_FIELDS,
  type TouchedPath,
  touchedPaths,
  withInputPaths,
} from "./approval-paths";
import type { HarnessToolCall } from "./events";
import { spelledOutText, spelledOutValue } from "./shown-text";
import { runRelativePath } from "./step-output";

/**
 * What an action was given that nothing else on its approval shows, each
 * value under the harness's own name for it.
 */

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Every text a value holds, at any depth. */
const textsIn = (value: unknown): string[] => {
  if (typeof value === "string") {
    return [value];
  }
  return typeof value === "object" && value !== null
    ? Object.values(value).flatMap(textsIn)
    : [];
};

/** A value as its field draws it; one that is there but empty still reads. */
const fieldText = (value: unknown): string =>
  typeof value === "string" && value !== ""
    ? value
    : JSON.stringify(value, null, 2);

/**
 * The texts the step of a native call draws, each as often as it draws it,
 * or `null` for a tool with no display of its own: its step is only a name.
 */
const drawnTexts = (
  name: ChatLocalRunToolName,
  input: unknown,
): string[] | null => {
  const spelled = spelledOutValue(input);
  if (name === CHAT_LOCAL_RUN_TOOL_NAMES.commandExecution) {
    // The approval carries the command whole.
    return textsIn(spelled);
  }
  const call = parseChatLocalRunToolCall(name, spelled);
  if (call?.name !== CHAT_LOCAL_RUN_TOOL_NAMES.nativeTool) {
    return textsIn(call?.input);
  }
  const { detail, tool } = call.input;
  if (detail === undefined) {
    return null;
  }
  // The kind picks the step's title and is no text of the call.
  const { kind: _kind, ...drawn } = detail;
  return [tool, ...textsIn(drawn)];
};

type UnshownFieldsOptions = {
  toolCall: HarnessToolCall;
  /** What the harness said it gave the call; `undefined` when it did not. */
  given: unknown;
  paths: readonly TouchedPath[];
  workspaceDir: string;
};

/**
 * What a call was given, `given`, that chat would not show of it. A tool with
 * no display of its own shows all it was given, a value that is `null` or
 * empty too. A display cuts what is long and leaves out what it does not
 * know: that is shown here, but for a path, which stands in the approval's
 * own list, and a value that says nothing. A tool of a connected server
 * carries its arguments whole.
 */
export const unshownFields = ({
  toolCall: { name, input },
  given,
  paths,
  workspaceDir,
}: UnshownFieldsOptions): ChatLocalRunApprovalField[] => {
  if (!isChatLocalRunToolName(name)) {
    // Its call holds named arguments only: anything else is shown here.
    return given === undefined || given === null || isPlainRecord(given)
      ? []
      : [{ name: "input", value: fieldText(given) }];
  }
  if (name === CHAT_LOCAL_RUN_TOOL_NAMES.fileChange) {
    return [];
  }
  const relative = withInputPaths(given, (file) =>
    runRelativePath(file, workspaceDir),
  );
  const entries = (
    typeof relative === "object" && relative !== null
      ? Object.entries(relative)
      : [["input", relative] as const]
  ).flatMap(([field, value]: readonly [string, unknown]) =>
    value === undefined ? [] : [{ field, value }],
  );
  const drawn = drawnTexts(name, input);
  const givenTexts = textsIn(relative);
  const step =
    drawn ??
    textsIn(parseChatLocalRunToolCall(name, spelledOutValue(input))?.input);
  // A name or title the harness gave beside the input, where a step cuts it.
  const cut = textsIn(input)
    .filter(
      (text) =>
        !step.includes(spelledOutText(text)) && !givenTexts.includes(text),
    )
    .map((value) => ({ name: "name", value }));
  if (drawn === null) {
    return [
      ...entries.map(({ field, value }) => ({
        name: field || "input",
        value: fieldText(value),
      })),
      ...cut,
    ];
  }
  const listed = new Set(approvalPathNames(paths, workspaceDir));
  const pathFields: ReadonlySet<string> = new Set(PATH_FIELDS);
  const isListed = (value: unknown) =>
    textsIn(value).every((file) =>
      approvalPathNames(touchedPaths([file], workspaceDir), workspaceDir).every(
        (named) => listed.has(named),
      ),
    );
  const undrawn = [...drawn];
  /** Whether the step draws `text`; each text it draws stands for one value. */
  const isDrawn = (text: string) => {
    const at = undrawn.indexOf(spelledOutText(text));
    if (at !== -1) {
      undrawn.splice(at, 1);
    }
    return at !== -1;
  };
  return [
    ...entries.flatMap(({ field, value }) =>
      value === null ||
      value === "" ||
      (pathFields.has(field) && isListed(value)) ||
      isDrawn(fieldText(value))
        ? []
        : [{ name: field || "input", value: fieldText(value) }],
    ),
    ...cut,
  ];
};

/**
 * What `given` holds that `read`, the same value as its schema read it, does
 * not: a field of a newer harness is shown under its own name, as it came. An
 * absent (`null`) one says nothing.
 */
export const unreadFields = (
  given: unknown,
  read: unknown,
  within = "",
): ChatLocalRunApprovalField[] => {
  if (Array.isArray(given) && Array.isArray(read)) {
    return given.flatMap((entry: unknown, index) =>
      unreadFields(entry, read[index], `${within}${String(index)}.`),
    );
  }
  if (!isPlainRecord(given) || !isPlainRecord(read)) {
    return [];
  }
  return Object.entries(given).flatMap(([name, value]) => {
    if (Object.hasOwn(read, name)) {
      return unreadFields(value, read[name], `${within}${name}.`);
    }
    return value === null || value === undefined
      ? []
      : [{ name: `${within}${name}` || "input", value: fieldText(value) }];
  });
};
