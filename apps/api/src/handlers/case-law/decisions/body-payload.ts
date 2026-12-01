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

/** Keep the host's displayed publisher text and its original annotation anchors. */
export const preserveHostTopMatter = (
  host: ResolvedBody,
  fallback: ResolvedBody,
): ResolvedBody => {
  if (
    host.projection.topMatter.legalSentence === null &&
    host.projection.topMatter.abstract === null
  ) {
    return fallback;
  }
  const selected = {
    legalSentence:
      host.projection.topMatter.legalSentence ??
      fallback.projection.topMatter.legalSentence,
    abstract:
      host.projection.topMatter.abstract ??
      fallback.projection.topMatter.abstract,
    liftedBlockIds: new Set<string>(),
  };
  const leading = topMatterBlocks(selected);
  // Host blocks claim their identities first. The existing identity owner
  // rekeys only colliding fallback blocks, leaving saved host marks intact.
  const originals = [...leading, ...fallback.projection.bodyBlocks];
  const blocks = withUniqueBlockIdentities(originals);
  const replacements = new Map<Block, Block>(
    originals.map((block, index) => [
      block,
      blocks[index] ?? panic("Lost a selected reader block"),
    ]),
  );
  const remap = (source: TopMatterSource | null): TopMatterSource | null => {
    if (source?.type !== "blocks") {
      return source;
    }
    return {
      type: "blocks",
      blocks: source.blocks.map((block) => {
        const selectedBlock = replacements.get(block);
        if (selectedBlock?.type !== "paragraph") {
          return panic("Lost selected publisher top matter");
        }
        return selectedBlock;
      }),
    };
  };
  const topMatter = {
    legalSentence: remap(selected.legalSentence),
    abstract: remap(selected.abstract),
    liftedBlockIds: new Set(
      blocks.slice(0, leading.length).map(({ id }) => id),
    ),
  };
  const template = fallback.ast ?? host.ast;
  return {
    ...fallback,
    ast: template === null ? null : { ...template, blocks },
    projection: {
      visibleBlocks: blocks,
      topMatter,
      bodyBlocks: blocks.slice(leading.length),
      content: fallback.projection.content,
    },
  };
};
