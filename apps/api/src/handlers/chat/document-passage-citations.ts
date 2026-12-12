import { Result } from "better-result";

import { CHAT_DOCUMENT_PASSAGE_MAX_CHARS } from "@stll/api-contract";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import type { SafeId } from "@stll/api-contract/safe-id";
import { withTimeout } from "@stll/concurrency/with-timeout";
import { locateDocumentPassage } from "@stll/legal-ast/passage-locate";

import type { ScopedDb } from "@/api/db/safe-db";
import type { ChatPassageStamper } from "@/api/handlers/chat/passage-stamper";
import {
  CHAT_ENTITY_REF_PREFIX,
  CHAT_UNRESOLVED_REF_HREF,
  type ChatRefRegistry,
  type EntityTarget,
} from "@/api/lib/chat/ref-registry";
import { loadCurrentExtractedContents } from "@/api/lib/document-content-provenance";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { authorizedWorkspaceIds } from "@/api/lib/workspaces/authorized-workspace-ids";

/**
 * The destination of a matter document's link that quotes a passage as its
 * title: `#stella-entity-ref=ent_3 "the quoted words")` in
 * `[label](#stella-entity-ref=ent_3 "the quoted words")`. The prompt asks for
 * this spelling (`DOCUMENT_PASSAGE_CITATIONS_RULE`); group 1 is the ref,
 * group 2 the quote. The match starts at the href, not the link's opening
 * paren: the stream releases text before an href while it holds the href and
 * its title up to the closing paren. The quote is bounded well past the
 * href's own bound so a long title cannot make the scan expensive; past that
 * bound it is not a passage link at all.
 */
const PASSAGE_LINK_REGEX = new RegExp(
  `${CHAT_ENTITY_REF_PREFIX.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&")}([^\\s)"]+)[ \\t]+"([^"\\n]{1,2000})"[ \\t]*\\)`,
  "gu",
);

/**
 * The text a document passage is checked against, and how the reader can
 * show it: a PDF opens at the highlighted passage; any other file only as a
 * whole, so a verified quote of it links the document.
 */
export type DocumentPassageSource = {
  text: string;
  view:
    | {
        type: "pdf";
        entityVersionId: SafeId<"entityVersion">;
        fieldId: SafeId<"field">;
      }
    | { type: "whole-document" };
};

/** Readable documents' passage sources, by `entityKey`. */
export type DocumentPassageSources = ReadonlyMap<string, DocumentPassageSource>;

const entityKey = ({ entityId, workspaceId }: EntityTarget) =>
  `${workspaceId}:${entityId}`;

/**
 * How many documents one answer's passage links may load. An answer quotes a
 * handful; a document past the bound keeps its plain document link.
 */
export const DOCUMENT_PASSAGE_TURN_DOCUMENTS_MAX = 16;

/**
 * The stream waits on a lookup before it shows the text that needs it, so a
 * slow read may cost a quote its passage link but never stall the answer.
 */
const DOCUMENT_PASSAGE_LOOKUP_TIMEOUT_MS = 1500;

const DOCUMENT_PASSAGE_LOOKUP_FAILED_SINK = failureSink({
  event: "chat.document_passage_lookup_failed",
  expected: [],
});

type DocumentPassageStamperOptions = {
  /** Resolves the model's refs; only a ref this turn bound names a document. */
  refRegistry: Pick<
    ChatRefRegistry,
    "resolveEntityRefTargets" | "toSourceCitationHref"
  >;
  /** Reads the documents through the member's own access. */
  load: (targets: readonly EntityTarget[]) => Promise<DocumentPassageSources>;
  timeoutMs?: number | undefined;
};

/**
 * Turns an answer's quoted document links into passage citations.
 *
 * A quote found in the document's current text becomes a source citation
 * (`pdf-passage`) that opens the PDF at the passage, or the plain document
 * link for a file the reader cannot highlight in. A quote the document does
 * not hold renders as plain text (`CHAT_UNRESOLVED_REF_HREF`): it never
 * points at a document as its source. A document that could not be read in
 * time keeps its plain document link; its quote was not checked, so it is not
 * offered as a passage either.
 */
export const createDocumentPassageStamper = ({
  refRegistry,
  load,
  timeoutMs = DOCUMENT_PASSAGE_LOOKUP_TIMEOUT_MS,
}: DocumentPassageStamperOptions): ChatPassageStamper => {
  const loaded = new Map<string, DocumentPassageSource>();
  const attempted = new Set<string>();

  const targetOf = (ref: string): EntityTarget | null => {
    const resolved = refRegistry.resolveEntityRefTargets([ref]);
    return Result.isOk(resolved) ? (resolved.value.at(0) ?? null) : null;
  };

  const documentLink = (ref: string) => `${CHAT_ENTITY_REF_PREFIX}${ref})`;

  return {
    prepare: async (text) => {
      if (!text.includes(CHAT_ENTITY_REF_PREFIX)) {
        return;
      }
      const pending = new Map<string, EntityTarget>();
      for (const [, ref = ""] of text.matchAll(PASSAGE_LINK_REGEX)) {
        const target = targetOf(ref);
        if (target === null) {
          continue;
        }
        const key = entityKey(target);
        if (
          !attempted.has(key) &&
          attempted.size + pending.size < DOCUMENT_PASSAGE_TURN_DOCUMENTS_MAX
        ) {
          pending.set(key, target);
        }
      }
      if (pending.size === 0) {
        return;
      }
      for (const key of pending.keys()) {
        attempted.add(key);
      }
      const read = await Result.tryPromise(
        async () =>
          await withTimeout(async () => await load([...pending.values()]), {
            label: "chat document passage lookup",
            timeoutMs,
          }),
      );
      if (Result.isError(read)) {
        observeFailure(read.error, {
          sink: DOCUMENT_PASSAGE_LOOKUP_FAILED_SINK,
        });
        return;
      }
      for (const key of pending.keys()) {
        const source = read.value.get(key);
        if (source !== undefined) {
          loaded.set(key, source);
        }
      }
    },
    stamp: (text) =>
      text.includes(CHAT_ENTITY_REF_PREFIX)
        ? text.replaceAll(
            PASSAGE_LINK_REGEX,
            (_link, ref: string, quote: string) => {
              const target = targetOf(ref);
              const source =
                target === null ? undefined : loaded.get(entityKey(target));
              if (target === null || source === undefined) {
                return documentLink(ref);
              }
              if (locateDocumentPassage(source.text, quote) === null) {
                return `${CHAT_UNRESOLVED_REF_HREF})`;
              }
              const passage = quote.trim();
              if (
                source.view.type === "whole-document" ||
                passage.length > CHAT_DOCUMENT_PASSAGE_MAX_CHARS
              ) {
                return documentLink(ref);
              }
              return `${refRegistry.toSourceCitationHref({
                type: "pdf-passage",
                workspaceId: target.workspaceId,
                entityId: target.entityId,
                entityVersionId: source.view.entityVersionId,
                fieldId: source.view.fieldId,
                text: passage,
              })})`;
            },
          )
        : text,
  };
};

type LoadDocumentPassageSourcesOptions = {
  accessibleWorkspaceIds: ReadonlySet<string>;
  organizationId: SafeId<"organization">;
  scopedDb: ScopedDb;
};

/**
 * The documents' current extracted text, read under the member's own matter
 * access: a ref from this turn only names a document, the read decides
 * whether the member may still see it.
 */
export const loadDocumentPassageSources =
  ({
    accessibleWorkspaceIds,
    organizationId,
    scopedDb,
  }: LoadDocumentPassageSourcesOptions) =>
  async (targets: readonly EntityTarget[]): Promise<DocumentPassageSources> => {
    const requested = targets.filter((target) =>
      accessibleWorkspaceIds.has(target.workspaceId),
    );
    if (requested.length === 0) {
      return new Map();
    }
    const requestedKeys = new Set(requested.map(entityKey));
    const rows = await scopedDb(async (tx) => {
      const workspaceIds = (
        await authorizedWorkspaceIds(tx, {
          organizationId,
          workspaceIds: [
            ...new Set(requested.map((target) => target.workspaceId)),
          ],
        })
      ).unwrap("The scoped workspace authorization read must succeed");
      return await loadCurrentExtractedContents(tx, {
        entityIds: requested.map(({ entityId }) => entityId),
        organizationId,
        workspaceIds,
      });
    });
    const sources = new Map<string, DocumentPassageSource>();
    for (const row of rows) {
      const key = entityKey(row);
      if (!requestedKeys.has(key)) {
        continue;
      }
      sources.set(key, {
        text: row.text,
        view:
          row.sourceMimeType === PDF_MIME_TYPE
            ? {
                type: "pdf",
                entityVersionId: row.currentVersionId,
                fieldId: row.sourceFieldId,
              }
            : { type: "whole-document" },
      });
    }
    return sources;
  };
