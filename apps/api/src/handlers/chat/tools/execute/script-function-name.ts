import { panic } from "better-result";

import type { ChatScriptReadToolName } from "@/api/handlers/chat/tools/execute/chat-read-script-policy";
import { parseInputRefPath } from "@/api/handlers/chat/tools/registry-adapter/input-ref-path";
import { READ_TOOL_REF_FIELD_MAP } from "@/api/handlers/chat/tools/registry-adapter/ref-field-map";
import type { InputRefParam } from "@/api/handlers/chat/tools/registry-adapter/ref-field-map";

/** The prefix code mode gives every tool it exposes to a script. */
export const SCRIPT_FUNCTION_PREFIX = "external_";

/**
 * The name a script calls a read by. Prompt text names reads through this, so
 * a read that is renamed, removed or kept out of scripts fails to compile
 * there instead of leaving a name the model cannot call.
 */
export const scriptReadName = <TName extends ChatScriptReadToolName>(
  toolName: TName,
) => `${SCRIPT_FUNCTION_PREFIX}${toolName}` as const;

/** The top-level input a script read takes a chat ref of `kind` in. */
export const scriptReadRefParam = (
  toolName: ChatScriptReadToolName,
  kind: InputRefParam["kind"],
): string => {
  const inputRefs: readonly InputRefParam[] =
    READ_TOOL_REF_FIELD_MAP[toolName].inputRefs;
  const ref =
    inputRefs.find((candidate) => candidate.kind === kind) ??
    panic(`Script read ${toolName} takes no ${kind} ref`);
  return (
    parseInputRefPath(ref.param).at(0)?.key ??
    panic(`Script read ${toolName} declares an empty ref path`)
  );
};
