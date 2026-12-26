import * as v from "valibot";

import {
  BLOCK_DIRECTIVE_KINDS,
  type BlockDirectiveKind,
} from "@stll/template-conditions";

export const CLAUSE_LIST_KINDS = ["bullet", "ordered"] as const;
export type ClauseListKind = (typeof CLAUSE_LIST_KINDS)[number];

type ExactUnion<TLeft, TRight> = [
  Exclude<TLeft, TRight>,
  Exclude<TRight, TLeft>,
] extends [never, never]
  ? true
  : never;

const clauseListKindSchema = v.union([
  v.literal(CLAUSE_LIST_KINDS[0]),
  v.literal(CLAUSE_LIST_KINDS[1]),
]);
true satisfies ExactUnion<
  v.InferOutput<typeof clauseListKindSchema>,
  ClauseListKind
>;

const blockDirectiveKindSchema = v.union([
  v.literal(BLOCK_DIRECTIVE_KINDS[0]),
  v.literal(BLOCK_DIRECTIVE_KINDS[1]),
  v.literal(BLOCK_DIRECTIVE_KINDS[2]),
  v.literal(BLOCK_DIRECTIVE_KINDS[3]),
  v.literal(BLOCK_DIRECTIVE_KINDS[4]),
  v.literal(BLOCK_DIRECTIVE_KINDS[5]),
]);
true satisfies ExactUnion<
  v.InferOutput<typeof blockDirectiveKindSchema>,
  BlockDirectiveKind
>;

export const createClauseBodySchema = (limits: {
  clauseExpectedBodyTextChars: number;
  clauseExpectedBodyParagraphs: number;
  clauseNumberingLevelMin: number;
  clauseNumberingLevelMax: number;
}) => {
  const clauseRunSchema = v.object({
    text: v.pipe(v.string(), v.maxLength(limits.clauseExpectedBodyTextChars)),
    bold: v.exactOptional(v.boolean()),
    italic: v.exactOptional(v.boolean()),
  });

  const clauseParagraphSchema = v.strictObject({
    text: v.pipe(v.string(), v.maxLength(limits.clauseExpectedBodyTextChars)),
    style: v.exactOptional(v.pipe(v.string(), v.maxLength(128))),
    level: v.exactOptional(v.pipe(v.number(), v.integer())),
    runs: v.exactOptional(v.pipe(v.array(clauseRunSchema), v.maxLength(1000))),
    listKind: v.exactOptional(clauseListKindSchema),
    numbering: v.exactOptional(
      v.strictObject({
        kind: v.literal("levelOnly"),
        ilvl: v.pipe(
          v.number(),
          v.integer(),
          v.minValue(limits.clauseNumberingLevelMin),
          v.maxValue(limits.clauseNumberingLevelMax),
        ),
      }),
    ),
    isDirective: v.exactOptional(v.boolean()),
    directiveKind: v.exactOptional(blockDirectiveKindSchema),
    directiveExpression: v.exactOptional(v.pipe(v.string(), v.maxLength(2048))),
  });

  return v.pipe(
    v.array(clauseParagraphSchema),
    v.minLength(1),
    v.maxLength(limits.clauseExpectedBodyParagraphs),
  );
};

export type ClauseBody = v.InferOutput<
  ReturnType<typeof createClauseBodySchema>
>;
export type ClauseParagraph = ClauseBody[number];
export type ClauseRun = NonNullable<ClauseParagraph["runs"]>[number];
