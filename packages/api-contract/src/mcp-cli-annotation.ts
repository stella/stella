import * as v from "valibot";

export const MAX_REQUEST_TIMEOUT_MS = 600_000;

type DiscriminatorSubcommand = {
  command: string;
  destructive?: boolean;
  include?: readonly string[];
  required?: readonly string[];
};

export type McpCliAnnotation<Scope extends string> = {
  feature?: string;
  featureId?: string;
  command: readonly string[];
  additionalScopes?: readonly Scope[];
  downloadable?: true;
  requestTimeoutMs?: number;
  excluded?: true;
  scope?: Scope;
  itemsKey?: string;
  columns?: readonly string[];
  windowedText?: { textPath: string };
  paginationless?: true;
  perEntryCursor?: true;
  inputOnly?: readonly string[];
  discriminator?: {
    prop: string;
    subcommands: Record<string, DiscriminatorSubcommand>;
  };
  flagRename?: Record<string, string>;
  localFileBase64Prop?: string;
  confirmPassthrough?: true;
  composite?: CompositeView;
};

type CompositeSection = {
  title: string;
  rows: string;
  columns: readonly string[];
};

type CompositeView = {
  summary: readonly string[];
  sections: readonly [CompositeSection, ...CompositeSection[]];
};

const strings = v.pipe(v.array(v.string()), v.readonly());
const feature = v.pipe(v.string(), v.minLength(1), v.maxLength(128));
const path = v.pipe(v.string(), v.minLength(1));
const subcommand = v.object({
  command: v.string(),
  destructive: v.exactOptional(v.boolean()),
  include: v.exactOptional(strings),
  required: v.exactOptional(strings),
});

const section = v.object({
  title: v.string(),
  /** A [] segment spreads an array into rows. */
  rows: path,
  /** A ^. prefix reads a column from the record that contributed the row. */
  columns: strings,
});

// The API owns the scopes. The independent CLI uses their generated snapshot.
// Keep the field order stable because the parsed object is serialized directly.
export const mcpCliAnnotationSchema = <Scope extends string>(
  scopes: readonly Scope[],
): v.GenericSchema<unknown, McpCliAnnotation<Scope>> =>
  v.strictObject({
    command: strings,
    additionalScopes: v.exactOptional(
      v.pipe(v.array(v.picklist(scopes)), v.readonly()),
    ),
    requestTimeoutMs: v.exactOptional(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
        v.maxValue(MAX_REQUEST_TIMEOUT_MS),
      ),
    ),
    excluded: v.exactOptional(v.literal(true)),
    feature: v.exactOptional(feature),
    featureId: v.exactOptional(feature),
    scope: v.exactOptional(v.picklist(scopes)),
    itemsKey: v.exactOptional(v.string()),
    columns: v.exactOptional(strings),
    /** Dot path to the window of text, which can be nested in the result. */
    windowedText: v.exactOptional(v.object({ textPath: path })),
    paginationless: v.exactOptional(v.literal(true)),
    /** A cursor per result cannot drive a single --all loop. */
    perEntryCursor: v.exactOptional(v.literal(true)),
    downloadable: v.exactOptional(v.literal(true)),
    inputOnly: v.exactOptional(strings),
    discriminator: v.exactOptional(
      v.object({
        prop: v.string(),
        subcommands: v.record(v.string(), subcommand),
      }),
    ),
    flagRename: v.exactOptional(v.record(v.string(), v.string())),
    /** The bounded base64 input populated by --file from local bytes. */
    localFileBase64Prop: v.exactOptional(path),
    /** --yes supplies confirm for tools that require it on selected calls. */
    confirmPassthrough: v.exactOptional(v.literal(true)),
    /** Print summary lines followed by one or more result tables. */
    composite: v.exactOptional(
      v.object({
        summary: strings,
        sections: v.pipe(v.tupleWithRest([section], section), v.readonly()),
      }),
    ),
  } satisfies Record<keyof McpCliAnnotation<Scope>, v.GenericSchema>);
