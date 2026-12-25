import { panic, Result, TaggedError } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { CHAT_TITLE_SOURCE, chatThreads } from "@/api/db/schema";
import type { ChatTitleSource } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { ModelOperationId } from "@/api/lib/ai-generation/model-operation-registry";
import { aiTitlingMayReplace } from "@/api/lib/ai-generation/thread-title";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import type { WithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-projection";
import {
  ARTEFACT_SOURCE_DECISION_LIMIT,
  generatedOrigin,
} from "@/api/lib/chat/artefact-provenance";
import type {
  ArtefactOrigin,
  GeneratedOrigin,
} from "@/api/lib/chat/artefact-provenance";
import { enqueueChatThreadSearchRepairs } from "@/api/lib/search/projection-repair-queue";

export class ArtefactSourceLimitError extends TaggedError(
  "ArtefactSourceLimitError",
)<{
  message: string;
}> {}

type ArtefactSources = {
  decisionIds: readonly SafeId<"caseLawDecision">[];
  inputs: readonly ArtefactOrigin[];
};

/** Sources are captured before dispatch, and tools may extend the same context. */
class GenerationContext {
  readonly #decisions = new Set<string>();
  #coverage: GeneratedOrigin["coverage"] = "complete";
  #admission: Result<void, ArtefactSourceLimitError> = Result.ok(undefined);
  readonly generator: ModelOperationId;
  constructor(generator: ModelOperationId) {
    this.generator = generator;
  }
  include({
    decisionIds,
    inputs,
  }: ArtefactSources): Result<void, ArtefactSourceLimitError> {
    if (this.#admission.isErr()) {
      return Result.err(this.#admission.error);
    }
    for (const id of decisionIds) {
      const added = this.#addDecision(id);
      if (added.isErr()) {
        return added;
      }
    }
    for (const input of inputs) {
      switch (input.type) {
        case "authored":
          break;
        case "legacy":
          this.#coverage = "legacy-input";
          break;
        case "generated":
          for (const id of input.decisionIds) {
            const added = this.#addDecision(id);
            if (added.isErr()) {
              return added;
            }
          }
          if (input.coverage === "legacy-input") {
            this.#coverage = "legacy-input";
          }
          break;
        default:
          input satisfies never;
          panic("Unhandled artefact input origin");
      }
    }
    return this.snapshot().map(() => undefined);
  }
  #addDecision(id: string): Result<void, ArtefactSourceLimitError> {
    this.#decisions.add(id.toLowerCase());
    if (this.#decisions.size > ARTEFACT_SOURCE_DECISION_LIMIT) {
      this.#admission = Result.err(
        new ArtefactSourceLimitError({
          message: "Generated artefact provenance exceeds its decision limit",
        }),
      );
    }
    return this.#admission;
  }
  snapshot(): Result<GeneratedOrigin, ArtefactSourceLimitError> {
    // A tool may ignore include's result; a failed context must never publish.
    if (this.#admission.isErr()) {
      return Result.err(this.#admission.error);
    }
    const parsed = v.safeParse(generatedOrigin, {
      type: "generated",
      generator: this.generator,
      decisionIds: [...this.#decisions].toSorted(),
      coverage: this.#coverage,
    });
    if (!parsed.success) {
      return panic("Invalid generated artefact source identity");
    }
    return Result.ok(parsed.output);
  }
}

const readValue = Symbol("readArtefactValue");
class Artefact<T> {
  readonly #value: T;
  readonly #origin: Exclude<ArtefactOrigin, { type: "legacy" }>;
  constructor(value: T, origin: Exclude<ArtefactOrigin, { type: "legacy" }>) {
    this.#value = value;
    this.#origin = origin;
  }
  [readValue]() {
    return { value: this.#value, origin: this.#origin };
  }
}
export type ArtefactValue<T> = Artefact<T>;

type GenerateArtefactOptions<T> = {
  generator: ModelOperationId;
  sources: ArtefactSources;
  generate: (context: GenerationContext) => T | Promise<T>;
};

type GenerateArtefactResult<T> = Result<
  ArtefactValue<T>,
  ArtefactSourceLimitError
>;

/** No defaults: even a model with no decision inputs states an explicit set. */
export const generateArtefact = async <T>({
  generator,
  sources,
  generate,
}: GenerateArtefactOptions<T>): Promise<GenerateArtefactResult<T>> => {
  const context = new GenerationContext(generator);
  const included = context.include(sources);
  if (included.isErr()) {
    return Result.err(included.error);
  }
  const value = await generate(context);
  return context.snapshot().map((origin) => new Artefact(value, origin));
};

export const authorArtefact = <T>(value: T): ArtefactValue<T> =>
  new Artefact(value, { type: "authored" });

/**
 * The value of an artefact no stored decision fed, for an answer its caller
 * returns and never stores. Nothing it came from can be withdrawn, so it
 * needs no projection; one that cites decisions must be read through one.
 */
export const readUnsourcedArtefact = <T>(artefact: ArtefactValue<T>): T => {
  const { value, origin } = artefact[readValue]();
  if (origin.type === "generated" && origin.decisionIds.length > 0) {
    return panic(
      "A sourced artefact is read through its withdrawal projection",
    );
  }
  return value;
};

type ReadArtefactTextOptions = {
  value: string;
  origin: ArtefactOrigin;
  projection: WithdrawnCopyProjection;
};
/** Status and localized markers belong to the existing withdrawn-copy owner. */
export const readArtefactText = ({
  value,
  origin,
  projection,
}: ReadArtefactTextOptions): string => {
  switch (origin.type) {
    case "legacy":
    case "authored":
      return value;
    case "generated":
      return projection.marker({ decisionIds: origin.decisionIds }) ?? value;
    default:
      origin satisfies never;
      return panic("Unhandled artefact read origin");
  }
};

type ProjectArtefactTextOptions = {
  artefact: ArtefactValue<string>;
  projection: WithdrawnCopyProjection;
};
export const projectArtefactText = ({
  artefact,
  projection,
}: ProjectArtefactTextOptions): string =>
  readArtefactText({ ...artefact[readValue](), projection });

type WriteThreadArtefactTitleOptions = {
  tx: Transaction;
  threadId: SafeId<"chatThread">;
  expected: { title: string; source: ChatTitleSource };
  recordAuditEvent: AuditRecorder;
  artefact: ArtefactValue<string>;
};
/** Value, origin and the title's ownership discriminator change atomically. */
export const writeThreadArtefactTitle = async ({
  tx,
  threadId,
  expected,
  recordAuditEvent,
  artefact,
}: WriteThreadArtefactTitleOptions): Promise<boolean> => {
  const { value, origin } = artefact[readValue]();
  const generated = origin.type === "generated";
  if (generated && !aiTitlingMayReplace(expected.source)) {
    return false;
  }
  const updated = await tx
    .update(chatThreads)
    .set({
      title: value,
      titleSource: generated ? CHAT_TITLE_SOURCE.AI : CHAT_TITLE_SOURCE.USER,
      generationProvenance: sql`jsonb_set(coalesce(nullif(${chatThreads.generationProvenance}, 'null'::jsonb), '{"version":1,"slots":{}}'::jsonb), '{slots,title}', ${JSON.stringify(origin)}::text::jsonb, true)`,
    })
    .where(
      and(
        eq(chatThreads.id, threadId),
        eq(chatThreads.title, expected.title),
        eq(chatThreads.titleSource, expected.source),
        generated
          ? eq(chatThreads.titleSource, CHAT_TITLE_SOURCE.DEFAULT)
          : undefined,
      ),
    )
    .returning({ id: chatThreads.id, workspaceId: chatThreads.workspaceId });
  const row = updated.at(0);
  if (row === undefined) {
    return false;
  }
  await enqueueChatThreadSearchRepairs(tx, [row.id]);
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
    resourceId: row.id,
    workspaceId: row.workspaceId,
    changes: {
      titleChanged: { old: false, new: true },
      titleSource: {
        old: expected.source,
        new: generated ? CHAT_TITLE_SOURCE.AI : CHAT_TITLE_SOURCE.USER,
      },
    },
  });
  return true;
};
