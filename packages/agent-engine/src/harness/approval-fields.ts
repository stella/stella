import {
  spelledOutText,
  spelledOutValue,
} from "@stll/api-contract/chat-local-run-shown-text";
import {
  localRunProposedPlan,
  localRunToolView,
} from "@stll/api-contract/chat-local-run-steps";
import {
  CHAT_LOCAL_RUN_TOOL_NAMES,
  type ChatLocalRunToolName,
  isChatLocalRunToolName,
  parseChatLocalRunToolCall,
} from "@stll/api-contract/chat-local-run-tool";

import {
  type ApprovalField,
  approvalPathNames,
  PATH_FIELDS,
  type TouchedPath,
  touchedPath,
  touchedPaths,
  withInputPaths,
} from "./approval-paths";
import type { HarnessToolCall } from "./events";
import { runRelativePath } from "./step-output";

/**
 * What an action was given that nothing else on its approval shows, each
 * value under the harness's own name for it.
 */

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const wholeField = (name: string, value: string): ApprovalField => ({
  type: "value",
  name: name || "input",
  value,
  shows: "whole",
});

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
  const view = localRunToolView({ name, input: spelled, output: undefined });
  if (
    name === CHAT_LOCAL_RUN_TOOL_NAMES.nativeTool &&
    view?.titleKind === null
  ) {
    return null;
  }
  // The type picks the sentence the texts stand in and is no text of the call.
  const { type: _type, ...drawn } = view?.subtitle ?? { type: null };
  return textsIn([drawn, localRunProposedPlan({ name, input: spelled })]);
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
 * carries its arguments whole, and a change of files says what it does in
 * `changeFields`.
 */
export const unshownFields = ({
  toolCall: { name, input },
  given,
  paths,
  workspaceDir,
}: UnshownFieldsOptions): ApprovalField[] => {
  if (!isChatLocalRunToolName(name)) {
    // Its call holds named arguments only: anything else is shown here.
    return given === undefined || given === null || isPlainRecord(given)
      ? []
      : [wholeField("input", fieldText(given))];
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
  const step = [
    ...(drawn ?? []),
    ...textsIn(parseChatLocalRunToolCall(name, spelledOutValue(input))?.input),
  ];
  // A name or title the harness gave beside the input, where a step cuts it.
  const cut = textsIn(input)
    .filter(
      (text) =>
        !step.includes(spelledOutText(text)) && !givenTexts.includes(text),
    )
    .map((value) => wholeField("name", value));
  if (drawn === null) {
    return [
      ...entries.map(({ field, value }) => wholeField(field, fieldText(value))),
      ...cut,
    ];
  }
  const listed = new Set(approvalPathNames(paths, workspaceDir));
  const pathFields: ReadonlySet<string> = new Set(PATH_FIELDS);
  /** Whether `value` is nothing but paths the approval lists. */
  const isListed = (value: unknown): boolean =>
    Array.isArray(value)
      ? value.every((file) => typeof file === "string" && isListed(file))
      : typeof value === "string" &&
        approvalPathNames(
          touchedPaths([value], workspaceDir),
          workspaceDir,
        ).every((named) => listed.has(named));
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
        : [wholeField(field, fieldText(value))],
    ),
    ...cut,
  ];
};

type SaidFieldsOptions = {
  toolCall: HarnessToolCall;
  /** What the harness wrote about the call, each under its name for it. */
  said: readonly { name: string; value: unknown }[];
  /** What the approval shows already. */
  fields: readonly ApprovalField[];
};

/**
 * What a harness wrote about a call beside its input, but for a text the
 * approval shows already. It may be of any length: as much shows as fits.
 */
export const saidFields = ({
  toolCall: { name: tool, input },
  said,
  fields,
}: SaidFieldsOptions): ApprovalField[] => {
  const drawn = isChatLocalRunToolName(tool) ? drawnTexts(tool, input) : null;
  const shown = new Set([
    ...(drawn ?? textsIn(spelledOutValue(input))),
    ...fields.flatMap((field) =>
      field.type === "value" ? [spelledOutText(field.value)] : [],
    ),
  ]);
  return said.flatMap(({ name, value }) => {
    const text = fieldText(value);
    if (value === "" || shown.has(spelledOutText(text))) {
      return [];
    }
    shown.add(spelledOutText(text));
    return [{ type: "value" as const, name, value: text, shows: "part" }];
  });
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
): ApprovalField[] => {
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
      : [wholeField(`${within}${name}`, fieldText(value))];
  });
};

/** Every value `given` holds that holds no other, under its whole name. */
const leavesOf = (
  given: unknown,
  within = "",
): { name: string; value: unknown }[] =>
  typeof given === "object" && given !== null && Object.keys(given).length > 0
    ? Object.entries(given).flatMap(([name, value]: [string, unknown]) =>
        leavesOf(value, within === "" ? name : `${within}.${name}`),
      )
    : [{ name: within, value: given }];

/** What a change of files does to one of them, as its harness gave it. */
export type GivenChange = {
  kind: Extract<ApprovalField, { type: "change" }>["kind"];
  path: string;
  movedTo?: string | undefined;
  /** The file's diff; empty where the harness gave none. */
  content: string;
  /** The texts the diff was made from: `given` holds them again. */
  drawn: readonly string[];
};

type ChangeFieldsOptions = {
  changes: readonly GivenChange[];
  given: unknown;
  /** The folder the call works in, if it is known. */
  cwd: string | null;
  workspaceDir: string;
};

/**
 * What a change of files was given: each change, then what no change says. A
 * file may be of any length, so each text shows as much as fits.
 */
export const changeFields = ({
  changes,
  given,
  cwd,
  workspaceDir,
}: ChangeFieldsOptions): ApprovalField[] => {
  const fields = changes.map(({ kind, path, movedTo, content }) => ({
    type: "change" as const,
    kind,
    path: touchedPath(path, cwd),
    movedTo: movedTo === undefined ? null : touchedPath(movedTo, cwd),
    content,
  }));
  const nameOf = (place: TouchedPath) =>
    approvalPathNames([place], workspaceDir).join("");
  const named = new Set(
    fields.flatMap(({ path, movedTo }) =>
      movedTo === null ? [nameOf(path)] : [nameOf(path), nameOf(movedTo)],
    ),
  );
  const pathFields: ReadonlySet<string> = new Set(PATH_FIELDS);
  const drawn = changes.flatMap((change) => change.drawn);
  /** Takes `text` off the drawn ones: each stands for one value. */
  const isDrawn = (text: string) => {
    const at = drawn.indexOf(text);
    if (at !== -1) {
      drawn.splice(at, 1);
    }
    return at !== -1;
  };
  const rest = leavesOf(given).flatMap(({ name, value }) => {
    if (value === undefined || (name === "" && typeof value === "object")) {
      return [];
    }
    if (typeof value !== "string") {
      return [{ name, value: fieldText(value) }];
    }
    // `paths.0` and `edits.0.path` are paths, by the last of their names.
    const field = name.split(".").findLast((part) => !/^\d+$/u.test(part));
    if (field !== undefined && pathFields.has(field)) {
      const place = nameOf(touchedPath(value, cwd));
      return named.has(place) ? [] : [{ name, value: place }];
    }
    return isDrawn(value) ? [] : [{ name, value: fieldText(value) }];
  });
  return [
    ...fields,
    ...rest.map(({ name, value }) => ({
      type: "value" as const,
      name: name || "input",
      value,
      shows: "part" as const,
    })),
  ];
};
