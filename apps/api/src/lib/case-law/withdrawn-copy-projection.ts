import { panic } from "better-result";

import {
  chatDecisionPassagesIn,
  findCanonicalChatResourceHrefs,
} from "@stll/api-contract";
import { isUuid } from "@stll/uuid-codec";

import type {
  chatMessages,
  chatThreadCompactions,
  chatThreads,
  legalReaderAnnotations,
  legalReaderAnswerMessages,
  legalReaderAnswers,
  skillBuilds,
} from "@/api/db/schema";
import { titleWasTyped } from "@/api/lib/ai-generation/thread-title";
import { readArtefactOrigin } from "@/api/lib/chat/artefact-provenance";
import { proveTextOnlyPersistedChatMessageContent } from "@/api/lib/chat/persisted-message-content";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

import { isDecisionReferenceKey } from "./withdrawn-copy-fields";
import { quoteFieldsForProjection } from "./withdrawn-copy-registry";

const annotationQuoteFields = quoteFieldsForProjection("annotation");

type DecisionReferences = Set<string>;

/** In place of the withdrawn ids when the status read gave no answer. */
export const WITHDRAWAL_STATUS_UNREAD = "withdrawal-status-unread";

/** Explicit identities survive nested tool snapshots and citation links. */
export const decisionReferencesIn = (value: unknown): DecisionReferences => {
  const references: DecisionReferences = new Set();
  const visit = (item: unknown, key: string): void => {
    if (typeof item === "string") {
      if (isDecisionReferenceKey(key) && isUuid(item)) {
        references.add(item.toLowerCase());
      }
      for (const { decisionId } of chatDecisionPassagesIn(item)) {
        if (isUuid(decisionId)) {
          references.add(decisionId.toLowerCase());
        }
      }
      for (const { target } of findCanonicalChatResourceHrefs(item)) {
        if (target.type === "case_law_decision" && isUuid(target.resource.id)) {
          references.add(target.resource.id.toLowerCase());
        }
      }
      return;
    }
    if (Array.isArray(item)) {
      for (const child of item) {
        visit(child, key);
      }
      return;
    }
    if (typeof item === "object" && item !== null) {
      let taggedId: unknown;
      if (
        "targetType" in item &&
        item.targetType === "decision" &&
        "targetId" in item
      ) {
        taggedId = item.targetId;
      } else if (
        "type" in item &&
        item.type === "case_law_decision" &&
        "id" in item
      ) {
        taggedId = item.id;
      }
      if (typeof taggedId === "string" && isUuid(taggedId)) {
        references.add(taggedId.toLowerCase());
      }
      for (const [childKey, child] of Object.entries(item)) {
        visit(child, childKey);
      }
    }
  };
  visit(value, "");
  return references;
};

/** Source capture brands only identities the canonical reference parser validated. */
export const sourceDecisionIdsIn = (value: unknown) =>
  [...decisionReferencesIn(value)].map(brandPersistedCaseLawDecisionId);

/**
 * Which decisions a batch hides. An unread status hides every decision, so a
 * copy is never shown on a verdict nobody gave.
 */
type HiddenDecisions =
  { type: "withdrawn"; ids: ReadonlySet<string> } | { type: "status-unread" };

/** A batch's verdict is shared by all projections assembled from that batch. */
export class WithdrawnCopyProjection {
  private readonly hidden: HiddenDecisions;
  private readonly label: string;

  constructor(
    decisionIds: readonly string[] | typeof WITHDRAWAL_STATUS_UNREAD,
    label: string,
  ) {
    this.hidden =
      decisionIds === WITHDRAWAL_STATUS_UNREAD
        ? { type: "status-unread" }
        : {
            type: "withdrawn",
            ids: new Set(decisionIds.map((id) => id.toLowerCase())),
          };
    this.label = label;
  }

  /** The marker for a copy whose references could not all be read. */
  uncheckedMarker(): string {
    return this.label;
  }

  /** Whether nothing is known about any decision, rather than who is hidden. */
  get statusUnread(): boolean {
    return this.hidden.type === "status-unread";
  }

  private hides(decisionId: string): boolean {
    switch (this.hidden.type) {
      case "withdrawn":
        return this.hidden.ids.has(decisionId.toLowerCase());
      case "status-unread":
        return true;
      default:
        this.hidden satisfies never;
        return panic("Unhandled withdrawal verdict");
    }
  }

  marker(value: unknown, decisionId?: string | null): string | null {
    if (
      decisionId !== undefined &&
      decisionId !== null &&
      this.hides(decisionId)
    ) {
      return this.label;
    }
    return [...decisionReferencesIn(value)].some((id) => this.hides(id))
      ? this.label
      : null;
  }

  annotation<
    T extends Pick<
      typeof legalReaderAnnotations.$inferSelect,
      "quote" | "body"
    >,
  >(row: T, decisionId: string | null): T {
    const marker = this.marker(null, decisionId);
    return marker === null
      ? row
      : {
          ...row,
          ...Object.fromEntries(
            annotationQuoteFields.map((field) => [field, marker] as const),
          ),
        };
  }

  answer<
    T extends Pick<
      typeof legalReaderAnswers.$inferSelect,
      "decisionId" | "quote" | "continuationSpans"
    >,
  >(row: T): T {
    const marker = this.marker(null, row.decisionId);
    return marker === null
      ? row
      : {
          ...row,
          quote: marker,
          continuationSpans: row.continuationSpans.map((span) => ({
            ...span,
            quote: marker,
          })),
        };
  }

  answerMessage<
    T extends Pick<
      typeof legalReaderAnswerMessages.$inferSelect,
      "role" | "content" | "citations"
    >,
  >(row: T, decisionId: string): T {
    if (row.role === "user") {
      return row;
    }
    const marker = this.marker(row, decisionId);
    return marker === null ? row : { ...row, content: marker, citations: [] };
  }

  /** Each source that names a withdrawn decision keeps only its reference. */
  skillBuild<T extends Pick<typeof skillBuilds.$inferSelect, "sources">>(
    row: T,
  ): T {
    return {
      ...row,
      sources: row.sources.map((source) => {
        const marker = this.marker(source);
        return marker === null
          ? source
          : { ...source, title: marker, note: marker };
      }),
    };
  }

  threadTitleMarker(row: {
    [key: string]: unknown;
    title: unknown;
    titleSource: unknown;
    subjectDecisionId?: string | null;
    generationProvenance: unknown;
  }): string | null {
    if (titleWasTyped(row.titleSource)) {
      return null;
    }
    const origin = readArtefactOrigin(row.generationProvenance, "title");
    switch (origin.type) {
      case "authored":
        return null;
      case "generated":
        return this.marker([row.title, origin], row.subjectDecisionId);
      case "legacy": {
        const { generationProvenance: _provenance, ...legacy } = row;
        return this.marker(legacy, row.subjectDecisionId);
      }
      default:
        origin satisfies never;
        return panic("Unhandled title origin");
    }
  }

  thread<
    T extends Pick<
      typeof chatThreads.$inferSelect,
      "title" | "titleSource" | "subjectDecisionId"
    > & { recapText?: string | null; generationProvenance: unknown },
  >(row: T): T {
    const titleMarker = this.threadTitleMarker(row);
    const { generationProvenance: _provenance, ...legacy } = row;
    const marker = this.marker(legacy, row.subjectDecisionId);
    if (marker === null && titleMarker === null) {
      return row;
    }
    return {
      ...row,
      title: titleMarker ?? row.title,
      ...(row.recapText === undefined || marker === null
        ? {}
        : { recapText: marker }),
    };
  }

  compaction<
    T extends Pick<
      typeof chatThreadCompactions.$inferSelect,
      "summary" | "summaryMarkdown"
    >,
  >(row: T, decisionId?: string | null): T {
    const marker = this.marker(row, decisionId);
    if (marker === null) {
      return row;
    }
    return {
      ...row,
      summaryMarkdown: marker,
      summary: {
        version: 1,
        goal: marker,
        blocked: [],
        constraints: [],
        criticalContext: [],
        done: [],
        inProgress: [],
        keyDecisions: [],
        modifiedFiles: [],
        nextSteps: [],
        readFiles: [],
      },
    };
  }

  chat<
    T extends {
      role: string;
      content: (typeof chatMessages.$inferSelect)["content"];
    },
  >(row: T, decisionId?: string | null): T {
    if (row.role === "user") {
      return row;
    }
    const marker = this.marker(row.content, decisionId);
    return marker === null
      ? row
      : {
          ...row,
          content: proveTextOnlyPersistedChatMessageContent({
            version: 3,
            data: [{ type: "text", content: marker }],
          }),
        };
  }
}
