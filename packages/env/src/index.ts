import { panic, TaggedError } from "better-result";
import * as v from "valibot";

export const ENV_BUILDER_PACKAGE = "@stll/env";
export const ENV_BUILDER_NAMES: ReadonlySet<string> = new Set([
  "createServerEnv",
  "createClientEnv",
]);

export type EnvValidationIssue = {
  readonly path: string;
  readonly message: string;
};

export class EnvValidationError extends TaggedError("EnvValidationError")<{
  issues: readonly EnvValidationIssue[];
  message: string;
}> {}

type EnvSchemaEntry = v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>;
type EnvSchemaShape = Record<string, EnvSchemaEntry>;
type ClientEnvShapeConstraint<TPrefix extends string, TShape> = {
  [K in keyof TShape]: K extends `${TPrefix}${string}` ? EnvSchemaEntry : never;
};

export type ServerEnvOptions<TShape extends EnvSchemaShape> = {
  readonly server: TShape;
  readonly runtimeEnv: Record<string, unknown>;
  readonly emptyStringAsUndefined?: boolean;
};

export type ClientEnvOptions<
  TPrefix extends string,
  TShape extends EnvSchemaShape &
    ClientEnvShapeConstraint<NoInfer<TPrefix>, TShape>,
> = {
  readonly clientPrefix: TPrefix;
  readonly client: TShape;
  readonly runtimeEnv: Record<string, unknown>;
  readonly emptyStringAsUndefined?: boolean;
};

type EnvOutput<TShape extends EnvSchemaShape> = Readonly<
  v.InferOutput<v.ObjectSchema<TShape, undefined>>
>;

const collectNormalizedSource = (
  keys: readonly string[],
  runtimeEnv: Record<string, unknown>,
  emptyStringAsUndefined: boolean,
): Record<string, unknown> => {
  const entries: [string, unknown][] = [];
  for (const key of keys) {
    if (!Object.hasOwn(runtimeEnv, key)) {
      continue;
    }
    const value = runtimeEnv[key];
    if (emptyStringAsUndefined && value === "") {
      continue;
    }
    entries.push([key, value]);
  }
  return Object.fromEntries(entries);
};

const formatIssuePath = (
  path: readonly { readonly key: unknown }[] | undefined,
): string => {
  if (!path || path.length === 0) {
    return "<root>";
  }
  return path.map((segment) => String(segment.key)).join(".");
};

const parseEnvShape = <TShape extends EnvSchemaShape>(
  shape: TShape,
  runtimeEnv: Record<string, unknown>,
  emptyStringAsUndefined: boolean,
): EnvOutput<TShape> => {
  const keys = Object.keys(shape);
  const input = collectNormalizedSource(
    keys,
    runtimeEnv,
    emptyStringAsUndefined,
  );
  const parsed = v.safeParse(v.object(shape), input);
  if (!parsed.success) {
    // Only record key paths and schema messages; never include raw values.
    const issues: EnvValidationIssue[] = parsed.issues.map((issue) => ({
      path: formatIssuePath(issue.path),
      message: issue.message,
    }));
    const summary = issues
      .map((issue) => `${issue.path}: ${issue.message}`)
      .join("; ");
    const error = new EnvValidationError({
      issues,
      message: `Invalid environment variables: ${summary}`,
    });
    panic(error.message);
  }
  return parsed.output;
};

export const createServerEnv = <TShape extends EnvSchemaShape>({
  server,
  runtimeEnv,
  emptyStringAsUndefined = false,
}: ServerEnvOptions<TShape>): EnvOutput<TShape> =>
  parseEnvShape(server, runtimeEnv, emptyStringAsUndefined);

export const createClientEnv = <
  TPrefix extends string,
  TShape extends EnvSchemaShape &
    ClientEnvShapeConstraint<NoInfer<TPrefix>, TShape>,
>({
  clientPrefix,
  client,
  runtimeEnv,
  emptyStringAsUndefined = false,
}: ClientEnvOptions<TPrefix, TShape>): EnvOutput<TShape> => {
  if (clientPrefix.length === 0) {
    panic("Client environment prefix must be non-empty.");
  }
  for (const key of Object.keys(client)) {
    if (!key.startsWith(clientPrefix)) {
      panic(
        `Client environment variable "${key}" must start with "${clientPrefix}".`,
      );
    }
  }
  return parseEnvShape(client, runtimeEnv, emptyStringAsUndefined);
};
