import { panic } from "better-result";

import type { ReadDecisionTextFields } from "@stll/api-contract/case-law-text-field";
import {
  decisionBodyContent,
  decisionBodyWithFulltext,
  topMatterBlocks,
} from "@stll/decision-reader/reader-text-pieces.logic";
import type { TopMatterSource } from "@stll/decision-reader/reader-text-pieces.logic";
import type { DecisionPrimaryReferenceType } from "@stll/legal-ast/decision-identifier";
import {
  type Block,
  type DocumentAst,
  withUniqueBlockIdentities,
} from "@stll/legal-ast/document-ast";

/** Stored, fetched and development payloads use the same rendered-body test. */
export const resolveDecisionBodyPayload = async ({
  ast,
  caseNumberType,
  textFields,
  readFulltext,
  unavailable = false,
}: {
  ast: DocumentAst | null;
  caseNumberType: DecisionPrimaryReferenceType;
  textFields: ReadDecisionTextFields;
  readFulltext: () =>
    | { payload: string | null; unavailable: boolean }
    | Promise<{ payload: string | null; unavailable: boolean }>;
  unavailable?: boolean;
}) => {
  const projection = decisionBodyContent({
    ast,
    caseNumberType,
    textFields,
    fulltext: null,
  });
  if (projection.content.type === "ast") {
    return { ast, projection, fulltext: null, unavailable };
  }
  const text = await readFulltext();
  return {
    ast,
    projection: decisionBodyWithFulltext(projection, text.payload),
    fulltext: text.payload,
    unavailable: unavailable || text.unavailable,
  };
};

type ResolvedBody = Awaited<ReturnType<typeof resolveDecisionBodyPayload>>;

/** Attach an optional read to an already selected empty-body projection. */
export const withDecisionBodyFulltext = (
  body: ResolvedBody,
  text: { payload: string | null; unavailable: boolean },
): ResolvedBody => ({
  ...body,
  projection: decisionBodyWithFulltext(body.projection, text.payload),
  fulltext: text.payload,
  unavailable: body.unavailable || text.unavailable,
});

const resolvedBodies = new WeakMap<object, ResolvedBody>();

/** Reuse the response's exact selected projection without adding wire fields. */
export const withResolvedDecisionBody = <T extends object>(
  read: T,
  body: ResolvedBody,
): T => {
  resolvedBodies.set(read, body);
  return read;
};

export const resolvedDecisionBodyOf = (
  read: object,
): ResolvedBody | undefined => resolvedBodies.get(read);

/** Clear a deselected payload without retaining its old reader projection. */
export const selectedDecisionBodyPayload = async ({
  selected,
  cleared,
  unavailable,
  caseNumberType,
  textFields,
}: {
  selected: ResolvedBody;
  cleared: boolean;
  unavailable: boolean;
  caseNumberType: DecisionPrimaryReferenceType;
  textFields: ReadDecisionTextFields;
}): Promise<ResolvedBody> => {
  if (!cleared) {
    return selected;
  }
  if (selected.ast === null && !selected.fulltext) {
    return { ...selected, fulltext: null, unavailable };
  }
  return await resolveDecisionBodyPayload({
    ast: null,
    caseNumberType,
    textFields,
    readFulltext: () => ({ payload: null, unavailable }),
  });
};

/** Keep every previously displayed host paragraph and annotation identity. */
export const preserveHostTopMatter = (
  host: ResolvedBody,
  fallback: ResolvedBody,
): ResolvedBody => {
  const selected = {
    legalSentence:
      host.projection.topMatter.legalSentence ??
      fallback.projection.topMatter.legalSentence,
    abstract:
      host.projection.topMatter.abstract ??
      fallback.projection.topMatter.abstract,
    liftedBlockIds: new Set<string>(),
  };
  const hostBlocks =
    host.ast === null ? host.projection.visibleBlocks : host.ast.blocks;
  const extraTopMatter = topMatterBlocks(selected).filter(
    (block) => !hostBlocks.includes(block),
  );
  // Old host blocks claim identities before any newly supplied paragraphs.
  const originals = [
    ...hostBlocks,
    ...extraTopMatter,
    ...fallback.projection.bodyBlocks,
  ];
  const unique = withUniqueBlockIdentities(originals);
  const replacements = new Map<Block, Block>(
    originals.map((block, index) => [
      block,
      unique[index] ?? panic("Lost a selected reader block"),
    ]),
  );
  const replace = (block: Block): Block =>
    replacements.get(block) ?? panic("Lost a selected reader block");
  const remap = (source: TopMatterSource | null): TopMatterSource | null => {
    if (source?.type !== "blocks") {
      return source;
    }
    return {
      type: "blocks",
      blocks: source.blocks.map((block) => {
        const selectedBlock = replace(block);
        if (selectedBlock.type !== "paragraph") {
          return panic("Lost selected publisher top matter");
        }
        return selectedBlock;
      }),
    };
  };
  const topMatter = {
    legalSentence: remap(selected.legalSentence),
    abstract: remap(selected.abstract),
    liftedBlockIds: new Set<string>(),
  };
  topMatter.liftedBlockIds = new Set(
    topMatterBlocks(topMatter).map(({ id }) => id),
  );
  const template = fallback.ast ?? host.ast;
  const blocks = [
    ...extraTopMatter,
    ...hostBlocks,
    ...fallback.projection.bodyBlocks,
  ].map(replace);
  return {
    ...fallback,
    ast: template === null ? null : { ...template, blocks },
    projection: decisionBodyWithFulltext(
      {
        visibleBlocks: [
          ...extraTopMatter,
          ...host.projection.visibleBlocks,
          ...fallback.projection.bodyBlocks,
        ].map(replace),
        topMatter,
        bodyBlocks: fallback.projection.bodyBlocks.map(replace),
        reservedBlocks: blocks,
      },
      fallback.fulltext,
    ),
  };
};
