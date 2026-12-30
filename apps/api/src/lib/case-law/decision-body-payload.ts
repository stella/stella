import type { ReadDecisionTextFields } from "@stll/api-contract/case-law-text-field";
import {
  decisionBodyContent,
  decisionBodyWithFulltext,
  decisionRenderedBlocks,
  decisionSupplementDiagnostic,
  topMatterBlocks,
} from "@stll/decision-reader/reader-text-pieces.logic";
import { printedCaseNumber } from "@stll/legal-ast/case-law-reader";
import {
  documentParts,
  withUniqueBlockIdentities,
} from "@stll/legal-ast/document-ast";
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

/** Two case number lines with the same words under the same anchor. */
const repeatsCaseNumberLine = (line: Block, block: Block): boolean =>
  line.anchorId === block.anchorId &&
  printedCaseNumber(line) !== null &&
  printedCaseNumber(line) === printedCaseNumber(block);

const comparableWords = (text: string) => text.replace(/\s+/gu, " ").trim();

/**
 * The host's document with the collection's judgment below it. The host keeps
 * every identity; a collection block that shares one gets its own, so a shared
 * anchor never costs the judgment.
 */
export const preserveHostTopMatter = (
  host: ResolvedBody,
  fallback: ResolvedBody,
  textFields: ReadDecisionTextFields,
): ResolvedBody => {
  const hostBlocks = host.ast?.blocks ?? host.projection.visibleBlocks;
  const hostMatter = host.projection.topMatter;
  const collectionMatter = fallback.projection.topMatter;
  const hostWords = {
    legalSentence: new Set<string>(),
    abstract: new Set<string>(),
  };
  for (const section of ["legalSentence", "abstract"] as const) {
    const source = hostMatter[section];
    if (source?.type === "text") {
      hostWords[section].add(comparableWords(source.text));
      for (const block of source.blocks) {
        hostWords[section].add(comparableWords(block.text));
      }
    }
  }
  for (const [block, section] of hostMatter.sectionByBlock) {
    hostWords[section].add(comparableWords(block.plainText));
  }
  // The collection's copy of a case number line the host already prints goes;
  // a line with other words or another anchor is the publisher's own text.
  // Further editions stay separate on the wire and never supply primary fields.
  const { editions } = documentParts(fallback.ast ?? { blocks: [] });
  const editionBlocks = new Set(editions.flatMap((edition) => edition.blocks));
  const added = {
    topMatter: topMatterBlocks({
      legalSentence:
        hostWords.legalSentence.size === 0
          ? collectionMatter.legalSentence
          : null,
      abstract:
        hostWords.abstract.size === 0 ? collectionMatter.abstract : null,
    }),
    body: fallback.projection.bodyBlocks.flatMap((block): Block[] => {
      if (
        editionBlocks.has(block) ||
        host.projection.visibleBlocks.some((line) =>
          repeatsCaseNumberLine(line, block),
        )
      ) {
        return [];
      }
      const section = collectionMatter.sectionByBlock.get(block);
      if (
        section === undefined ||
        hostWords[section].size === 0 ||
        block.type !== "paragraph"
      ) {
        return [block];
      }
      if (hostWords[section].has(comparableWords(block.plainText))) {
        return [];
      }
      // A late comment stays where it was printed, without claiming the host field.
      const { role: _role, ...paragraph } = block;
      return [paragraph];
    }),
  };
  const addedBlocks = [...added.topMatter, ...added.body, ...editionBlocks];
  // The host comes first, so it is never the one to give up an identity.
  const identities = withUniqueBlockIdentities(
    [...hostBlocks, ...addedBlocks].map(({ anchorId, id }) => ({
      anchorId,
      id,
    })),
  ).slice(hostBlocks.length);
  const identityOf = new Map<Block, (typeof identities)[number] | undefined>(
    addedBlocks.map((block, index) => [block, identities.at(index)]),
  );
  const keyed = <T extends Block>(block: T): T => ({
    ...block,
    ...identityOf.get(block),
  });
  // Moving a leading table or contents list can make it visible on the next read.
  const visibleIds = new Set(host.projection.visibleBlocks.map(({ id }) => id));
  const insertAt =
    hostBlocks.findLastIndex(({ id }) => !visibleIds.has(id)) + 1;
  const blocks = [
    ...hostBlocks.slice(0, insertAt),
    ...added.topMatter.map(keyed),
    ...hostBlocks.slice(insertAt),
    ...added.body.map(keyed),
  ];
  const template = fallback.ast ?? host.ast;
  const ast =
    template === null
      ? null
      : {
          ...template,
          blocks,
          ...(editions.length > 0
            ? {
                furtherEditions: editions.map((edition) => ({
                  ...edition,
                  blocks: edition.blocks.map(keyed),
                })),
              }
            : {}),
        };
  // Resolve the final identities and section positions just as the client will.
  const projection = decisionBodyWithFulltext(
    decisionBodyContent({ ast, textFields, fulltext: null }),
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
