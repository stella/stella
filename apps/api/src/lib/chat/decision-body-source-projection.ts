import { panic } from "better-result";
import * as v from "valibot";

import {
  collectionBodyProvenanceSchemaOf,
  collectionPublicationSchema,
  DECISION_BODY_TEXT_SOURCE,
  decisionBodySourceSchema,
} from "@stll/api-contract/case-law-body-source";
import type { DecisionBodySource } from "@stll/api-contract/case-law-body-source";

import {
  CHAT_PROJECTION_METADATA_KEY,
  projectionBranch,
} from "./projection-fields";

const [hostBody, collectionBody] =
  decisionBodySourceSchema.options satisfies readonly [
    v.GenericSchema,
    v.GenericSchema,
  ];

const [completePublication, sectionPublication, unclassifiedPublication] =
  collectionPublicationSchema.options satisfies readonly [
    v.GenericSchema,
    v.GenericSchema,
    v.GenericSchema,
  ];

const publicUrl = (schema: typeof collectionBody.entries.sourceUrl) =>
  v.pipe(
    schema,
    v.metadata({
      [CHAT_PROJECTION_METADATA_KEY]: { role: "publicUrl" },
    }),
  );

const projectedSource = v.strictObject({
  ...collectionBody.entries.source.entries,
  id: v.pipe(
    collectionBody.entries.source.entries.id,
    v.metadata({
      [CHAT_PROJECTION_METADATA_KEY]: { role: "passthroughId" },
    }),
  ),
});
// A payload states a publisher link as `source_url`, here as everywhere else.
const publicationFields = {
  source: projectedSource,
  sourceDocumentId: v.pipe(
    completePublication.entries.sourceDocumentId,
    v.metadata({
      [CHAT_PROJECTION_METADATA_KEY]: { role: "passthroughId" },
    }),
  ),
  source_url: publicUrl(completePublication.entries.sourceUrl),
};
const publicationProjection = v.variant("extent", [
  projectionBranch(
    v.strictObject({
      ...v.omit(completePublication, ["sourceUrl"]).entries,
      ...publicationFields,
    }),
  ),
  projectionBranch(
    v.strictObject({
      ...v.omit(sectionPublication, ["sourceUrl"]).entries,
      ...publicationFields,
    }),
  ),
  projectionBranch(
    v.strictObject({
      ...v.omit(unclassifiedPublication, ["sourceUrl"]).entries,
      ...publicationFields,
    }),
  ),
]);
const provenance = collectionBodyProvenanceSchemaOf(publicationProjection);

/**
 * Publication IDs and URLs stay public handles. The shape is the canonical
 * one with each publisher link under `source_url`; `withPublisherLinkKeys`
 * builds it from the canonical value.
 */
export const decisionBodySourceProjection = v.variant("textSource", [
  projectionBranch(hostBody),
  projectionBranch(
    v.strictObject({
      ...v.omit(collectionBody, ["sourceUrl"]).entries,
      source: projectedSource,
      provenance: v.variant(
        "coverage",
        provenance.options.map(projectionBranch),
      ),
      source_url: publicUrl(collectionBody.entries.sourceUrl),
    }),
  ),
]);

/** The canonical attribution with each publisher link under `source_url`. */
export const withPublisherLinkKeys = (bodySource: DecisionBodySource) => {
  switch (bodySource.textSource) {
    case DECISION_BODY_TEXT_SOURCE.HOST:
      return bodySource;
    case DECISION_BODY_TEXT_SOURCE.COLLECTION: {
      const { sourceUrl, provenance: attribution, ...body } = bodySource;
      return {
        ...body,
        source_url: sourceUrl,
        provenance: {
          ...attribution,
          records: attribution.records.map(
            ({ sourceUrl: link, ...record }) => ({
              ...record,
              source_url: link,
            }),
          ),
        },
      };
    }
    default:
      bodySource satisfies never;
      return panic("Unhandled decision body source");
  }
};
