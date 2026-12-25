import type { Err } from "better-result";
import { Panic, Result, UnhandledException } from "better-result";
import * as v from "valibot";

import { wordSchemaRefusal } from "@stll/agent-input";

import type { SafeDbError } from "@/api/db/safe-db-types";
import {
  ChatToolError,
  ChatToolValidationError,
  DatabaseError,
  DatabaseRlsError,
} from "@/api/lib/errors/tagged-errors";
import { toJsonSchema } from "@/api/lib/json-schema/valibot-to-json-schema";
import { extractValibotIssues } from "@/api/mcp/tool-utils";

export type ExecuteToolContract<
  TName extends string = string,
  TInputSchema extends v.GenericSchema = v.GenericSchema,
  TOutputSchema extends v.GenericSchema = v.GenericSchema,
> = {
  input: TInputSchema;
  name: TName;
  output: TOutputSchema;
  schema: v.GenericSchema;
};

export type ExecuteToolFunction<
  TInputSchema extends v.GenericSchema,
  TOutputSchema extends v.GenericSchema,
> = {
  execute: (
    props: ExecuteToolFunctionExecuteProps,
  ) => Promise<v.InferOutput<TOutputSchema>>;
  functionSchema: v.GenericSchema;
  inputSchema: TInputSchema;
  name: string;
  outputSchema: TOutputSchema;
};

type ExecuteToolFunctionExecuteProps = {
  input: unknown;
  signal: AbortSignal;
};

type ExecuteToolError = ChatToolError | SafeDbError;

type ExecuteToolResult<TValue> = Result<TValue, ExecuteToolError>;
type ExecuteToolExecutionError = ExecuteToolError | Panic | UnhandledException;
type ExecuteToolExecutionResult<TValue> = Result<
  TValue,
  ExecuteToolExecutionError
>;

export type ExecuteToolHandler<
  TInputSchema extends v.GenericSchema,
  TOutputSchema extends v.GenericSchema,
> = (
  input: v.InferOutput<TInputSchema>,
  props: ExecuteToolHandlerProps,
) => AsyncGenerator<
  Err<never, ExecuteToolError>,
  ExecuteToolResult<v.InferOutput<TOutputSchema>>,
  unknown
>;

type ExecuteToolHandlerProps = {
  signal: AbortSignal;
};

export const createToolFunction = <
  TName extends string,
  TInputSchema extends v.GenericSchema,
  TOutputSchema extends v.GenericSchema,
>(
  contract: ExecuteToolContract<TName, TInputSchema, TOutputSchema>,
  handler: ExecuteToolHandler<TInputSchema, TOutputSchema>,
): ExecuteToolFunction<TInputSchema, TOutputSchema> => ({
  execute: async ({ input: rawInput, signal }) => {
    signal.throwIfAborted();

    const parsedInput = parseToolValue({
      contractName: contract.name,
      phase: "input",
      schema: contract.input,
      value: rawInput,
    }).unwrap("Tool input must satisfy its registered contract");

    signal.throwIfAborted();

    const rawHandlerResult: ExecuteToolExecutionResult<
      v.InferOutput<TOutputSchema>
    > = await Result.gen(() => handler(parsedInput, { signal })).catch(
      (error: unknown) => Result.err(normalizeThrownError(error)),
    );

    const handlerResult = rawHandlerResult.mapError(mapExecutionError);

    signal.throwIfAborted();

    return parseToolValue({
      contractName: contract.name,
      phase: "output",
      schema: contract.output,
      value: handlerResult.unwrap(
        "Tool execution must succeed before output validation",
      ),
    }).unwrap("Tool output must satisfy its registered contract");
  },
  functionSchema: contract.schema,
  inputSchema: contract.input,
  name: contract.name,
  outputSchema: contract.output,
});

type ParseToolValueProps<TSchema extends v.GenericSchema> = {
  contractName: string;
  phase: "input" | "output";
  schema: TSchema;
  value: unknown;
};

const parseToolValue = <TSchema extends v.GenericSchema>({
  contractName,
  phase,
  schema,
  value,
}: ParseToolValueProps<TSchema>): Result<
  v.InferOutput<TSchema>,
  ChatToolValidationError
> => {
  const parsedValue = v.safeParse(schema, value);
  if (!parsedValue.success) {
    const worded = wordSchemaRefusal(
      { ...toJsonSchema(schema, { errorMode: "ignore" }) },
      extractValibotIssues(parsedValue.issues),
    );
    return Result.err(
      new ChatToolValidationError({
        message: `Invalid ${phase} for ${contractName}: ${worded.message} ${worded.hint}`,
      }),
    );
  }

  return Result.ok(parsedValue.output);
};

const normalizeThrownError = (error: unknown): Panic | UnhandledException => {
  if (Panic.is(error)) {
    return error;
  }

  return new UnhandledException({ cause: error });
};

const mapExecutionError = (error: ExecuteToolExecutionError) => {
  if (Panic.is(error)) {
    return error;
  }

  if (ChatToolError.is(error)) {
    return error;
  }

  if (DatabaseError.is(error)) {
    return new ChatToolError({
      kind: "server-defect",
      message:
        "The tool could not load the requested data because a data operation failed.",
    });
  }

  if (DatabaseRlsError.is(error)) {
    return new ChatToolError({
      kind: "server-defect",
      message:
        "The tool could not load the requested data because the data operation was rejected.",
    });
  }

  return new ChatToolError({
    kind: "server-defect",
    message: "The tool failed while processing the request.",
  });
};
