import { panic } from "better-result";
import type * as v from "valibot";

import type { ExactMcpToolArgs } from "@/api/mcp/exact-tool-args";
import { boundaryInputSchema } from "@/api/mcp/opaque-cursor-markers";
import type { UncheckedMcpToolName } from "@/api/mcp/static-tool-definitions";
import type {
  InternalToolErrorResult,
  InternalToolUnwordedValidationResult,
  McpToolHandler,
  McpToolInputSchema,
  WordedMcpToolResponse,
} from "@/api/mcp/tool-types";
import { wordToolResponse } from "@/api/mcp/tool-utils";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";

type ToolInputSource<TSchema extends v.GenericSchema> = {
  readonly inputSchemaSource: { readonly advertisedSchema: TSchema };
};

/**
 * Arguments for a direct call to a tool handler, checked against the input
 * schema the tool advertises: a renamed or removed input fails typecheck
 * where a harness still sends it, instead of a validation error at run time.
 */
export const mcpToolArgs = <
  TSchema extends v.GenericSchema<Record<string, unknown>>,
  const TArgs extends Record<string, unknown>,
>(
  _definition: ToolInputSource<TSchema>,
  args: TArgs & ExactMcpToolArgs<TArgs, v.InferInput<TSchema>>,
): Record<string, unknown> => args;

/** The definition a tool set registers under `name`, with its own types. */
export const mcpToolDefinition = <
  TSet extends { readonly definitions: readonly { readonly name: string }[] },
  const TName extends TSet["definitions"][number]["name"],
>(
  set: TSet,
  name: TName,
): Extract<TSet["definitions"][number], { readonly name: TName }> =>
  set.definitions.find(
    (
      definition,
    ): definition is Extract<
      TSet["definitions"][number],
      { readonly name: TName }
    > => definition.name === name,
  ) ?? panic(`The tool set registers no ${name}`);

/**
 * A tool name taken out of the input types, for a call that sends what the
 * tool's schema refuses (a retired alias, a null the tool tolerates, an
 * unknown code) to test how the tool answers it, or a name only known at run
 * time. A registered name gets the advertised input type at
 * `handleMcpToolCall`; `reason` keeps this exemption visible at the call that
 * takes it, and the census holds each file to its count.
 */
export const uncheckedMcpToolName = (
  name: string,
  _reason: string,
): UncheckedMcpToolName => {
  markUncheckedMcpToolName(name);
  return name;
};

/** Marks a name as sent unchecked; the brand is type-only. */
const markUncheckedMcpToolName: (
  name: string,
) => asserts name is UncheckedMcpToolName = () => undefined;

/** A tool set's definitions and the handlers it dispatches them to. */
type HandledToolSet = {
  readonly definitions: readonly {
    readonly name: string;
    readonly inputSchema?: McpToolInputSchema;
    readonly inputSchemaSource?: unknown;
  }[];
  readonly handlers: Readonly<Record<string, McpToolHandler>>;
};

type ToolSetName<TSet extends HandledToolSet> =
  TSet["definitions"][number]["name"];

/**
 * What the named tool of a set accepts, read from the input schema it
 * advertises. A tool without one takes nothing rather than an open record.
 */
export type McpToolSetInput<TSet extends HandledToolSet, TName extends string> =
  Extract<TSet["definitions"][number], { readonly name: TName }> extends {
    readonly inputSchemaSource: {
      readonly advertisedSchema: infer TSchema extends v.GenericSchema<
        Record<string, unknown>
      >;
    };
  }
    ? v.InferInput<TSchema>
    : never;

type WordedValue<TValue> =
  | Exclude<TValue, InternalToolUnwordedValidationResult>
  | (Extract<TValue, InternalToolUnwordedValidationResult> extends never
      ? never
      : InternalToolErrorResult);

type WordedReturn<TResult> =
  TResult extends Promise<infer TValue>
    ? Promise<WordedValue<TValue>>
    : Promise<WordedValue<TResult>>;

type WordedToolHandler = (call: {
  args: Record<string, unknown>;
  context: AuthorizedMcpRequestContext;
}) => Promise<WordedMcpToolResponse>;

const toolSetHandler = <TSet extends HandledToolSet>(
  set: TSet,
  name: ToolSetName<TSet>,
): WordedToolHandler => {
  const handler =
    set.handlers[name] ?? panic(`The tool set registers no ${name} handler`);
  const definition = set.definitions.find((entry) => entry.name === name);
  const schema =
    definition?.inputSchema === undefined
      ? {}
      : boundaryInputSchema({
          inputSchema: definition.inputSchema,
          inputSchemaSource: definition.inputSchemaSource,
        });
  return async (call) => wordToolResponse(await handler(call), schema);
};

/**
 * A set's handler for `TName`, taking exactly the input that tool advertises:
 * the arguments are read as their own type and refused when they carry a key
 * the input lacks or an open index signature.
 */
type DirectMcpToolHandler<
  TSet extends HandledToolSet,
  TName extends ToolSetName<TSet>,
> = <const TArgs extends object>(call: {
  args: TArgs & ExactMcpToolArgs<TArgs, McpToolSetInput<TSet, TName>>;
  context: AuthorizedMcpRequestContext;
}) => WordedReturn<ReturnType<TSet["handlers"][TName]>>;

/**
 * The handler a tool set dispatches `name` to, called directly with the
 * input that tool advertises: a renamed or removed input fails typecheck
 * where a test still sends it, and so does a name the set does not register.
 * The result keeps the type the handler declares.
 */
export function mcpToolHandler<
  TSet extends HandledToolSet,
  const TName extends ToolSetName<TSet>,
>(set: TSet, name: TName): DirectMcpToolHandler<TSet, TName>;
export function mcpToolHandler(
  set: HandledToolSet,
  name: string,
): WordedToolHandler {
  return toolSetHandler(set, name);
}

/**
 * The same handler taking any arguments, for a call that sends what the
 * tool's schema refuses (a retired alias, a null the tool tolerates, a value
 * it must reject) to test how the tool answers it. The name is still checked
 * against the set; `reason` keeps this exemption visible at the call.
 */
export function uncheckedMcpToolHandler<
  TSet extends HandledToolSet,
  const TName extends ToolSetName<TSet>,
>(
  set: TSet,
  name: TName,
  reason: string,
): (call: {
  args: Record<string, unknown>;
  context: AuthorizedMcpRequestContext;
}) => WordedReturn<ReturnType<TSet["handlers"][TName]>>;
export function uncheckedMcpToolHandler(
  set: HandledToolSet,
  name: string,
  _reason: string,
): WordedToolHandler {
  return toolSetHandler(set, name);
}
