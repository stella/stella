import type { ReadDecisionTextFields } from "@stll/api-contract/case-law-text-field";
import {
  decisionBodyContent,
  decisionBodyWithFulltext,
  decisionRenderedBlocks,
  decisionSupplementDiagnostic,
  topMatterBlocks,
} from "@stll/decision-reader/reader-text-pieces.logic";
import { isCaseNumberLine } from "@stll/legal-ast/case-number-line";
import { plainTextOf } from "@stll/legal-ast/document-ast";
import type { Block, DocumentAst } from "@stll/legal-ast/document-ast";

/** Stored, fetched and development payloads use the same rendered-body test. */
export const resolveDecisionBodyPayload = async ({
  ast,
  textFields,
  readFulltext,
  unavailable = false,
}: {
  ast: DocumentAst | null;
  textFields: ReadDecisionTextFields;
  readFulltext: () =>
    | { payload: string | null; unavailable: boolean }
    | Promise<{ payload: string | null; unavailable: boolean }>;
  unavailable?: boolean;
}) => {
  const projection = decisionBodyContent({
    ast,
    textFields,
    fulltext: null,
  });
  if (projection.content.type === "ast") {
    return { ast, projection, fulltext: null, unavailable };
  }
  const hostDiagnostic =
    ast === null ? null : decisionSupplementDiagnostic(ast.blocks, []);
  if (hostDiagnostic !== null) {
    return {
      ast,
      projection: { ...projection, supplementDiagnostic: hostDiagnostic },
      fulltext: null,
      unavailable,
    };
  }
  const text = await readFulltext();
  const completed = decisionBodyWithFulltext(
    projection,
    text.payload,
    ast !== null,
  );
  return {
    ast,
    projection: completed,
    fulltext: completed.supplementDiagnostic === null ? text.payload : null,
    unavailable: unavailable || text.unavailable,
  };
};

type ResolvedBody = Awaited<ReturnType<typeof resolveDecisionBodyPayload>>;

/** Attach an optional read to an already selected empty-body projection. */
export const withDecisionBodyFulltext = (
  body: ResolvedBody,
  text: { payload: string | null; unavailable: boolean },
): ResolvedBody => {
  const projection = decisionBodyWithFulltext(
    body.projection,
    text.payload,
    body.ast !== null,
  );
  if (projection.supplementDiagnostic !== null) {
    return { ...body, projection };
  }
  return {
    ...body,
    projection,
    fulltext: text.payload,
    unavailable: body.unavailable || text.unavailable,
  };
};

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
  textFields,
}: {
  selected: ResolvedBody;
  cleared: boolean;
  unavailable: boolean;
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
    textFields,
    readFulltext: () => ({ payload: null, unavailable }),
  });
};

const printedText = (block: Block): string =>
  block.type === "paragraph"
    ? plainTextOf(block.inlines).replace(/\s+/gu, " ").trim()
    : "";

/** Two case number lines with the same words under the same anchor. */
const repeatsCaseNumberLine = (line: Block, block: Block): boolean =>
  isCaseNumberLine(line) &&
  isCaseNumberLine(block) &&
  line.anchorId === block.anchorId &&
  printedText(line) === printedText(block);

/** A collection addition either keeps every identity or returns the exact host baseline. */
export const preserveHostTopMatter = (
  host: ResolvedBody,
  fallback: ResolvedBody,
): ResolvedBody => {
  const topMatter = {
    legalSentence:
      host.projection.topMatter.legalSentence ??
      fallback.projection.topMatter.legalSentence,
    abstract:
      host.projection.topMatter.abstract ??
      fallback.projection.topMatter.abstract,
    liftedBlockIds: new Set<string>(),
  };
  const hostBlocks = host.ast?.blocks ?? host.projection.visibleBlocks;
  const extraTopMatter = topMatterBlocks(topMatter).filter(
    (block) => !hostBlocks.includes(block),
  );
  topMatter.liftedBlockIds = new Set(
    topMatterBlocks(topMatter).map(({ id }) => id),
  );
  // The collection's copy of a case number line the host already prints goes;
  // a line with other words or another anchor is the publisher's own text.
  const bodyBlocks = fallback.projection.bodyBlocks.filter(
    (block) => !hostBlocks.some((line) => repeatsCaseNumberLine(line, block)),
  );
  const blocks = [...extraTopMatter, ...hostBlocks, ...bodyBlocks];
  const template = fallback.ast ?? host.ast;
  const ast = template === null ? null : { ...template, blocks };
  const projection = decisionBodyWithFulltext(
    {
      ast,
      topMatter,
      visibleBlocks: [
        ...extraTopMatter,
        ...host.projection.visibleBlocks,
        ...bodyBlocks,
      ],
      bodyBlocks,
      reservedBlocks: blocks,
    },
    fallback.fulltext,
    true,
  );
  const diagnostic = decisionSupplementDiagnostic(
    hostBlocks,
    decisionRenderedBlocks(projection),
  );
  if (diagnostic !== null) {
    return {
      ...host,
      projection: { ...host.projection, supplementDiagnostic: diagnostic },
    };
  }
  return { ...fallback, ast, projection };
};
