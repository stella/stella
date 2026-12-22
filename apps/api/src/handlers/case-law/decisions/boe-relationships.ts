import * as v from "valibot";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import type { parseEsTcBoeDetail } from "@stll/case-law-parsers/es-tc-boe";

import {
  boundedString,
  nullableBoundedString,
} from "@/api/lib/search/response-text-bounds";
import { isUnknownArray } from "@/api/lib/type-guards";

type StoredDetail = NonNullable<ReturnType<typeof parseEsTcBoeDetail>>;
type StoredVote = StoredDetail["votes"][number];
type StoredMention = StoredDetail["provisionMentions"][number];
const blockId = boundedString(24);
const voteSchema = v.strictObject({
  role: v.picklist([
    "dissent",
    "concurring",
    "unknown",
  ] satisfies StoredVote["role"][]),
  byline: boundedString(2048),
  authors: v.variant("type", [
    v.strictObject({ type: v.literal("unknown") }),
    v.strictObject({
      type: v.literal("corroborated"),
      names: v.pipe(
        v.array(boundedString(256)),
        v.minLength(1),
        v.maxLength(16),
      ),
    }),
  ]),
  headingBlockId: blockId,
  bodyBlockIds: v.pipe(v.array(blockId), v.maxLength(256)),
} satisfies Record<keyof StoredVote, v.GenericSchema>);

const offset = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const span = { start: offset, end: offset };
const work = nullableBoundedString(512);
const coordinate = {
  ...span,
  work,
  qualifier: v.exactOptional(boundedString(256)),
};
const article = boundedString(128);
const mentionSchema = v.variant("type", [
  v.strictObject({ ...span, type: v.literal("act") }),
  v.strictObject({
    ...span,
    type: v.literal("gap:unverified"),
    spanKind: v.literal("clause"),
    work,
  }),
  v.strictObject({ ...coordinate, type: v.literal("article"), article }),
  v.strictObject({
    ...coordinate,
    type: v.literal("range"),
    from: article,
    to: article,
  }),
]) satisfies v.GenericSchema<unknown, StoredMention>;

// A partial coordinate, author list or body would misrepresent the publisher.
// Count oversized entries as omissions instead of clipping them.
const relationshipList = <T>(
  item: v.GenericSchema<unknown, T>,
  limit: number,
) => ({
  schema: v.strictObject({
    items: v.pipe(v.array(item), v.maxLength(limit)),
    // A malformed stored collection has no knowable count.
    omitted: v.nullable(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
  }),
  project(value: unknown) {
    const items: T[] = [];
    if (!isUnknownArray(value)) {
      return { items, omitted: null };
    }
    for (const candidate of value.slice(0, limit)) {
      const parsed = v.safeParse(item, candidate);
      if (parsed.success) {
        items.push(parsed.output);
      }
    }
    return { items, omitted: value.length - items.length };
  },
});

const mentions = relationshipList(mentionSchema, 64);
const opinions = relationshipList(voteSchema, 8);
const references = relationshipList(boundedString(64), 64);
export const boeRelationshipsSchema = v.strictObject({
  provisionMentions: v.exactOptional(mentions.schema),
  votes: v.exactOptional(opinions.schema),
  correctsBoeIds: v.exactOptional(references.schema),
  correctedByBoeIds: v.exactOptional(references.schema),
  referencedBoeIds: v.exactOptional(references.schema),
});

export function projectBoeRelationships(
  adapterKey: string,
  metadata: Record<string, unknown>,
) {
  if (adapterKey !== ADAPTER_KEYS.ES_TC_BOE) {
    return { metadata };
  }
  const {
    provisionMentions,
    votes,
    correctsBoeIds,
    correctedByBoeIds,
    referencedBoeIds,
    ...rest
  } = metadata;
  if (
    provisionMentions === undefined &&
    votes === undefined &&
    correctsBoeIds === undefined &&
    correctedByBoeIds === undefined &&
    referencedBoeIds === undefined
  ) {
    return { metadata };
  }
  return {
    metadata: rest,
    boeRelationships: {
      ...(provisionMentions === undefined
        ? {}
        : { provisionMentions: mentions.project(provisionMentions) }),
      ...(votes === undefined ? {} : { votes: opinions.project(votes) }),
      ...(correctsBoeIds === undefined
        ? {}
        : { correctsBoeIds: references.project(correctsBoeIds) }),
      ...(correctedByBoeIds === undefined
        ? {}
        : { correctedByBoeIds: references.project(correctedByBoeIds) }),
      ...(referencedBoeIds === undefined
        ? {}
        : { referencedBoeIds: references.project(referencedBoeIds) }),
    },
  };
}
