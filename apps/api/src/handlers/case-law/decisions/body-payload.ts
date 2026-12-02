import { panic } from "better-result";

import type { ReadDecisionTextFields } from "@stll/api-contract/case-law-text-field";
import {
  decisionBodyContent,
  decisionBodyWithFulltext,
  decisionGeneratedBlockIdentities,
  topMatterBlocks,
} from "@stll/decision-reader/reader-text-pieces.logic";
import type { TopMatterSource } from "@stll/decision-reader/reader-text-pieces.logic";
import type { DecisionPrimaryReferenceType } from "@stll/legal-ast/decision-identifier";
import { omitDerivablePlainText } from "@stll/legal-ast/document-ast";
import type {
  Block,
  DocumentAst,
  ReaderIdentityProjection,
} from "@stll/legal-ast/document-ast";
import { projectionDigest as digestAst } from "@stll/legal-ast/projection-digest";

const completedBody = (
  projection: ReturnType<typeof decisionBodyContent>,
  fulltext: string | null,
  unavailable: boolean,
  priorRefusal: Extract<
    ReaderIdentityProjection,
    { type: "refused" }
  > | null = null,
) => {
  const refused = projection.identityProjection.type === "refused";
  const supplementRefusal: Extract<
    ReaderIdentityProjection,
    { type: "refused" }
  > | null =
    projection.identityProjection.type === "refused"
      ? projection.identityProjection
      : priorRefusal;
  return {
    ast: projection.ast,
    projection,
    fulltext: refused ? null : fulltext,
    unavailable: unavailable || supplementRefusal !== null,
    supplementRefusal,
  };
};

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
  if (
    projection.content.type === "ast" ||
    projection.identityProjection.type === "refused"
  ) {
    return completedBody(projection, null, unavailable);
  }
  const text = await readFulltext();
  return completedBody(
    decisionBodyWithFulltext(projection, text.payload),
    text.payload,
    unavailable || text.unavailable,
  );
};

type ResolvedBody = Awaited<ReturnType<typeof resolveDecisionBodyPayload>>;

/** The AST marker and digest cross the same public serialization boundary. */
export const decisionBodyReadProjection = async ({
  body,
  documentAst,
  fulltext,
  projectionDigest,
  astProjection,
  redacted,
}: {
  body: ResolvedBody;
  documentAst: unknown;
  fulltext: string | null;
  projectionDigest: string | null;
  astProjection: "wire" | "internal";
  redacted: boolean;
}) => {
  let readerDocumentAst = documentAst;
  if (body.ast !== null) {
    readerDocumentAst =
      astProjection === "wire" ? omitDerivablePlainText(body.ast) : body.ast;
  }
  let readerProjectionDigest = projectionDigest;
  const state = body.projection.identityProjection;
  if (redacted || state.type === "refused") {
    readerProjectionDigest = null;
  } else if (state.hostIdentities === "escaped" && body.ast !== null) {
    readerProjectionDigest = await digestAst(body.ast);
  }
  return {
    documentAst: readerDocumentAst,
    projectionDigest: readerProjectionDigest,
    fulltext: state.type === "refused" ? null : fulltext,
  };
};

/** Attach an optional read to an already selected empty-body projection. */
export const withDecisionBodyFulltext = (
  body: ResolvedBody,
  text: { payload: string | null; unavailable: boolean },
): ResolvedBody =>
  completedBody(
    decisionBodyWithFulltext(body.projection, text.payload),
    text.payload,
    body.unavailable || text.unavailable,
    body.supplementRefusal,
  );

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

/** Canonical collection additions keep their identities; colliding host identities escape once. */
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
  const hostIdentities = new Set(hostBlocks);
  const generated = [...extraTopMatter, ...fallback.projection.bodyBlocks];
  const identities = decisionGeneratedBlockIdentities(hostBlocks, generated);
  if (identities.type === "refused") {
    return { ...host, unavailable: true, supplementRefusal: identities };
  }
  const replace = (block: Block): Block =>
    hostIdentities.has(block) ? identities.host(block) : block;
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
  const escaped =
    identities.changed ||
    [
      host.projection.identityProjection,
      fallback.projection.identityProjection,
    ].some(
      (state) =>
        state.type === "projected" && state.hostIdentities === "escaped",
    );
  const identityProjection: ReaderIdentityProjection = {
    type: "projected",
    hostIdentities: escaped ? "escaped" : "original",
  };
  const ast =
    template === null
      ? null
      : { ...template, blocks, readerIdentityProjection: identityProjection };
  return completedBody(
    decisionBodyWithFulltext(
      {
        ast,
        identityProjection,
        visibleBlocks: [
          ...extraTopMatter,
          ...host.projection.visibleBlocks,
          ...fallback.projection.bodyBlocks,
        ].map(replace),
        topMatter,
        bodyBlocks: fallback.projection.bodyBlocks,
        reservedBlocks: blocks,
      },
      fallback.fulltext,
    ),
    fallback.fulltext,
    fallback.unavailable || host.unavailable,
  );
};
