import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  CHAT_UNAVAILABLE_REF_TEXT,
  type ChatRefRegistry,
  createChatRefRegistry,
  type EntityTarget,
} from "@/api/lib/chat/ref-registry";
import type { ChatRefBinding } from "@/api/lib/chat/ref-token";
import {
  flushFailureObservations,
  resetFailureObservationsForTesting,
} from "@/api/lib/observability/failure-shadow";
import {
  brandPersistedContactId,
  brandPersistedEntityId,
  brandPersistedEntityVersionId,
  brandPersistedFieldId,
  brandPersistedPropertyId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import type { RecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";

const WORKSPACE_IDS = [
  brandPersistedWorkspaceId("01a0df7d-c93a-7105-99f9-c66cf1b14d01"),
  brandPersistedWorkspaceId("01a0df7d-c93a-7105-99f9-c66cf1b14d02"),
] as const;

const entityTarget = (index: number): EntityTarget => ({
  entityId: brandPersistedEntityId(
    `01a0df7d-c93a-7105-99f9-${index.toString(16).padStart(12, "0")}`,
  ),
  workspaceId: WORKSPACE_IDS[index % WORKSPACE_IDS.length] ?? WORKSPACE_IDS[0],
});

const resolveEntity = (registry: ChatRefRegistry, ref: string) => {
  const resolved = registry.resolveEntityRefTargets([ref]);
  return Result.isError(resolved) ? null : (resolved.value.at(0) ?? null);
};

/**
 * One request of a thread: the registry is rebuilt from what earlier
 * requests persisted, the model is shown refs for some targets, and the
 * message persists the bindings of every ref it contains.
 */
const runRequest = ({
  bindings,
  shownTargets,
}: {
  bindings: readonly ChatRefBinding[];
  shownTargets: readonly number[];
}) => {
  const registry = createChatRefRegistry(bindings);
  const shown = shownTargets.map((index) => ({
    index,
    ref: registry.toEntityRef(entityTarget(index)),
  }));
  // A code-mode result: refs sit in arbitrary script output.
  const message = {
    result: { documents: shown.map(({ ref }) => ({ id: ref })) },
  };
  return {
    registry,
    shown,
    persisted: registry.collectRefBindings({ values: [message] }),
  };
};

let analytics: RecordingAnalytics;

beforeEach(() => {
  analytics = installRecordingAnalytics();
});

afterEach(() => {
  analytics.restore();
});

describe("chat refs across the requests of a thread", () => {
  test("a ref keeps its target in every later request, and no spelling names two targets", async () => {
    await assertProperty(
      "a ref keeps its target in every later request, and no spelling names two targets",
      fc.property(
        fc.array(fc.array(fc.nat({ max: 12 }), { maxLength: 6 }), {
          minLength: 1,
          maxLength: 8,
        }),
        (requests) => {
          const bindings: ChatRefBinding[] = [];
          const targetByRef = new Map<string, number>();
          for (const shownTargets of requests) {
            const { registry, shown, persisted } = runRequest({
              bindings,
              shownTargets,
            });
            for (const [ref, index] of targetByRef) {
              expect(resolveEntity(registry, ref)).toEqual(entityTarget(index));
            }
            for (const { index, ref } of shown) {
              const earlier = targetByRef.get(ref);
              expect(earlier === undefined || earlier === index).toBe(true);
              targetByRef.set(ref, index);
            }
            bindings.push(...persisted);
          }
        },
      ),
      {},
    );
  });

  test("a new request that mints first does not hand out a stored spelling", () => {
    const first = runRequest({ bindings: [], shownTargets: [0, 1] });
    const next = createChatRefRegistry(first.persisted);

    // The wrong-document case: another target minted before the stale ref
    // is used must not take `ent_1`.
    expect(next.toEntityRef(entityTarget(7))).toBe("ent_3");
    expect(resolveEntity(next, "ent_1")).toEqual(entityTarget(0));
    expect(next.toEntityRef(entityTarget(1))).toBe("ent_2");
  });

  test("a restored matter keeps its spelling when a tool schema offers it again", () => {
    const first = createChatRefRegistry();
    const matterRef = first.toMatterRef(WORKSPACE_IDS[1]);
    const next = createChatRefRegistry(
      first.collectRefBindings({ values: [{ matter: matterRef }] }),
    );

    expect(next.offerMatterRef(WORKSPACE_IDS[0])).toBe("mat_2");
    expect(next.offerMatterRef(WORKSPACE_IDS[1])).toBe(matterRef);
  });

  test("a ref stored history bound to two targets resolves to neither", () => {
    const registryA = createChatRefRegistry();
    const registryB = createChatRefRegistry();
    const refA = registryA.toEntityRef(entityTarget(0));
    const refB = registryB.toEntityRef(entityTarget(1));
    expect(refA).toBe(refB);

    const next = createChatRefRegistry([
      ...registryA.collectRefBindings({ values: [refA] }),
      ...registryB.collectRefBindings({ values: [refB] }),
    ]);

    expect(resolveEntity(next, refA)).toBeNull();
    expect(next.toEntityRef(entityTarget(0))).toBe("ent_2");
  });

  test("stored ref defects are captured while invalid model refs remain observed", () => {
    const logs = installRecordingLogger();
    resetFailureObservationsForTesting();
    try {
      const registryA = createChatRefRegistry();
      const registryB = createChatRefRegistry();
      const bindingA =
        registryA
          .collectRefBindings({
            values: [registryA.toEntityRef(entityTarget(0))],
          })
          .at(0) ?? expect.unreachable("The registry holds the ref it minted");

      const next = createChatRefRegistry([
        bindingA,
        ...registryB.collectRefBindings({
          values: [registryB.toEntityRef(entityTarget(1))],
        }),
        { ...bindingA, ref: "bogus" },
      ]);
      for (const ref of ["ent_9", "confidential-model-reference"]) {
        expect(
          next.resolveAssistantTextRefs(`[Ghost](#stella-entity-ref=${ref})`),
        ).toBe("[Ghost](#stella-unresolved-ref)");
      }
      flushFailureObservations();

      expect(
        analytics
          .exceptions()
          .map(({ properties }) => [
            properties["error.code"],
            properties["kind"],
            properties["failure.grade"],
            properties["failure.reason"],
          ]),
      ).toEqual([
        ["chat_ref_conflict", "entity", "defect", "tagged_failure"],
        ["chat_ref_malformed", "entity", "defect", "tagged_failure"],
      ]);

      expect(logs.at("WARN")).toEqual([
        {
          severityText: "WARN",
          message: "chat-ref-registry.unresolved",
          attributes: {
            kind: "entity",
            outcome: "unminted",
            refDigest: expect.stringMatching(/^[0-9a-f]{8}$/u),
            refLength: "5",
            refMatchesMintedShape: "true",
          },
        },
        {
          severityText: "WARN",
          message: "chat-ref-registry.unresolved",
          attributes: {
            kind: "entity",
            outcome: "unminted",
            refDigest: expect.stringMatching(/^[0-9a-f]{8}$/u),
            refLength: "28",
            refMatchesMintedShape: "false",
          },
        },
      ]);
      expect(JSON.stringify(logs.at("WARN"))).not.toContain(
        "confidential-model-reference",
      );
      expect(JSON.stringify(logs.at("WARN"))).not.toContain("ent_9");

      expect(
        logs.records
          .filter(({ message }) => message === "failure.observed")
          .map(({ severityText, attributes }) => [
            severityText,
            attributes?.["failure.sink"],
            attributes?.["failure.grade"],
            attributes?.["failure.reason"],
            attributes?.["occurrences"],
          ]),
      ).toEqual([
        ["INFO", "exception.captured", "defect", "tagged_failure", 2],
        [
          "INFO",
          "exception.captured",
          "anticipated",
          "model_output_invalid",
          2,
        ],
      ]);
    } finally {
      resetFailureObservationsForTesting();
      logs.restore();
    }
  });

  test("only whole minted tokens are collected", () => {
    const registry = createChatRefRegistry();
    for (let index = 0; index < 12; index += 1) {
      registry.toEntityRef(entityTarget(index));
    }

    const refs = registry
      .collectRefBindings({ values: ["see ent_12, xent_2 and ent_3x"] })
      .map(({ ref }) => ref);

    expect(refs).toEqual(["ent_12"]);
  });

  test("a source citation ref round-trips through its binding", () => {
    const first = createChatRefRegistry();
    const href = first.toSourceCitationHref({
      type: "pdf-bates",
      bates: "NW-000042",
      entityId: entityTarget(0).entityId,
      entityVersionId: brandPersistedEntityVersionId(
        "01a0df7d-c93a-7105-99f9-c66cf1b14d10",
      ),
      fieldId: brandPersistedFieldId("01a0df7d-c93a-7105-99f9-c66cf1b14d11"),
      pageNumber: 3,
      workspaceId: WORKSPACE_IDS[0],
    });
    const next = createChatRefRegistry(
      first.collectRefBindings({ values: [`[p. 3](${href})`] }),
    );

    expect(next.resolveAssistantTextRefs(`[p. 3](${href})`)).not.toContain(
      "#stella-unresolved-ref",
    );
  });

  test("restoring the same binding twice keeps it, and reports nothing", () => {
    const first = createChatRefRegistry();
    const ref = first.toEntityRef(entityTarget(0));
    const bindings = first.collectRefBindings({ values: [ref] });

    const next = createChatRefRegistry([...bindings, ...bindings]);

    expect(resolveEntity(next, ref)).toEqual(entityTarget(0));
    expect(analytics.exceptions()).toEqual([]);
  });

  test("a target stored under two spellings resolves from both", () => {
    const first = createChatRefRegistry();
    const earlier = first.toEntityRef(entityTarget(0));
    const binding =
      first.collectRefBindings({ values: [earlier] }).at(0) ??
      expect.unreachable("The registry holds the ref it minted");
    // A later spelling of the same target, as a request that could not see
    // the earlier binding leaves behind.
    const later = "ent_5";
    const aliased = createChatRefRegistry([
      binding,
      { ...binding, ref: later },
    ]);

    expect(resolveEntity(aliased, earlier)).toEqual(entityTarget(0));
    expect(resolveEntity(aliased, later)).toEqual(entityTarget(0));
    // The first spelling stays the one the target is shown under.
    expect(aliased.toEntityRef(entityTarget(0))).toBe(earlier);
    // New mints continue past both.
    expect(aliased.toEntityRef(entityTarget(2))).toBe("ent_6");
    expect(analytics.exceptions()).toEqual([]);
  });

  test("binds only refs the model was shown", () => {
    const registry = createChatRefRegistry();
    for (let index = 0; index < 7; index += 1) {
      registry.toEntityRef(entityTarget(index));
    }

    // A citation registers its document for scope without showing its ref.
    registry.toSourceCitationHref({
      type: "pdf-bates",
      bates: "NW-000042",
      entityId: entityTarget(9).entityId,
      entityVersionId: brandPersistedEntityVersionId(
        "01a0df7d-c93a-7105-99f9-c66cf1b14d10",
      ),
      fieldId: brandPersistedFieldId("01a0df7d-c93a-7105-99f9-c66cf1b14d11"),
      pageNumber: 3,
      workspaceId: entityTarget(9).workspaceId,
    });

    // Every shown ref the model writes is bound, wherever it writes it: a
    // script's input, bare prose, a link. `ent_8` was never shown.
    expect(
      registry
        .collectRefBindings({
          values: [
            {
              typescriptCode:
                'external_read_document({ document_id: "ent_1" })',
            },
            "Use ent_7 please, not ent_8",
            "See [the NDA](#stella-entity-ref=ent_2)",
          ],
        })
        .map(({ ref }) => ref)
        .toSorted(),
    ).toEqual(["ent_1", "ent_2", "ent_7"]);
  });

  test("a retired spelling resolves to nothing and is never minted again", () => {
    const registry = createChatRefRegistry([], ["ent_3", "mat_2", "src_1"]);

    expect(resolveEntity(registry, "ent_3")).toBeNull();
    expect(registry.toEntityRef(entityTarget(0))).toBe("ent_4");
    expect(registry.toMatterRef(WORKSPACE_IDS[0])).toBe("mat_3");
    expect(
      registry.resolveAssistantTextRefs("[p. 1](#stella-source-ref=src_1)"),
    ).toContain("#stella-unresolved-ref");
  });

  test("retiring a spelling outranks a binding for it", () => {
    const first = createChatRefRegistry();
    const ref = first.toEntityRef(entityTarget(0));

    const next = createChatRefRegistry(
      first.collectRefBindings({ values: [ref] }),
      [ref],
    );

    expect(resolveEntity(next, ref)).toBeNull();
    expect(next.toEntityRef(entityTarget(0))).toBe("ent_2");
  });

  test("durable text keeps no ref only this thread can read", () => {
    const registry = createChatRefRegistry();
    const document = registry.toEntityRef(entityTarget(0));
    const matter = registry.toMatterRef(WORKSPACE_IDS[1]);
    const contact = registry.toContactRef(
      brandPersistedContactId("01a0df7d-c93a-7105-99f9-c66cf1b14d20"),
    );

    const durable = registry.toDurableRefText(
      `See [the NDA](#stella-entity-ref=${document}), ${document} in ${matter}; ask ${contact} and ent_42`,
    );

    // No token this registry could mint survives.
    expect(durable).not.toMatch(/\b(?:ent|mat|contact|prop|src)_[0-9]+\b/u);
    // What a later thread can resolve becomes a canonical link to it.
    const next = createChatRefRegistry();
    const hydrated = next.hydrateAssistantTextRefs(durable);
    const refs = [...hydrated.matchAll(/#stella-entity-ref=(ent_[0-9]+)/gu)];
    expect(refs.map(([, ref]) => resolveEntity(next, ref ?? ""))).toEqual([
      entityTarget(0),
      entityTarget(0),
    ]);
    expect(hydrated).toContain("#stella-workspace-ref=");
    // What it cannot is neutral text.
    expect(durable.split(CHAT_UNAVAILABLE_REF_TEXT)).toHaveLength(3);
  });
});

test("handled model-authored refs become inert text without an exception", () => {
  const registry = createChatRefRegistry();
  const result = registry.resolveAssistantTextRefs(
    "[unknown](#stella-entity-ref=ent_999)",
  );
  expect(result).toBe("[unknown](#stella-unresolved-ref)");
  expect(analytics.exceptions()).toEqual([]);
});

test("a cell citation needs its document's ref to have been shown", () => {
  const registry = createChatRefRegistry();
  registry.toSourceCitationHref({
    type: "pdf-bates",
    bates: "NW-000042",
    entityId: entityTarget(0).entityId,
    entityVersionId: brandPersistedEntityVersionId(
      "01a0df7d-c93a-7105-99f9-c66cf1b14d10",
    ),
    fieldId: brandPersistedFieldId("01a0df7d-c93a-7105-99f9-c66cf1b14d11"),
    pageNumber: 3,
    workspaceId: entityTarget(0).workspaceId,
  });
  const propertyRef = registry.toPropertyRef(
    brandPersistedPropertyId("01a0df7d-c93a-7105-99f9-c66cf1b14d30"),
  );
  expect(
    registry.resolveAssistantTextRefs(
      `[Cap](#stella-cell-ref=ent_1:${propertyRef})`,
    ),
  ).toBe("[Cap](#stella-unresolved-ref)");
});

test("a cell citation resolves to its canonical link and back", () => {
  const registry = createChatRefRegistry();
  const target = entityTarget(0);
  const propertyId = brandPersistedPropertyId(
    "01a0df7d-c93a-7105-99f9-c66cf1b14d30",
  );
  const cellRef = `${registry.toEntityRef(target)}:${registry.toPropertyRef(propertyId)}`;
  const canonical = `#stella-cell=${target.workspaceId}:${target.entityId}:${propertyId}`;

  expect(
    registry.resolveAssistantTextRefs(`[Cap](#stella-cell-ref=${cellRef})`),
  ).toBe(`[Cap](${canonical})`);
  expect(registry.hydrateAssistantTextRefs(`[Cap](${canonical})`)).toBe(
    `[Cap](#stella-cell-ref=${cellRef})`,
  );
  // A ref never minted, a canonical link the model wrote itself, or one a
  // user pasted names nothing this turn showed.
  for (const text of [
    "[Cap](#stella-cell-ref=ent_1:prop_9)",
    `[Cap](${canonical})`,
  ]) {
    expect(registry.resolveAssistantTextRefs(text)).toBe(
      "[Cap](#stella-unresolved-ref)",
    );
  }
  expect(registry.hydrateUserTextRefs(`[Cap](${canonical})`, null)).toBe(
    "[Cap](#stella-unresolved-ref)",
  );
});

test("hydrates a matter-less entity mention only when the chat belongs to a matter", () => {
  const target = entityTarget(0);
  const otherTarget = entityTarget(1);
  const bareMention = `[Lease](#stella-entity=${target.entityId})`;
  const crossMatterMention = `[Addendum](#stella-entity=${otherTarget.workspaceId}:${otherTarget.entityId})`;

  const matterRegistry = createChatRefRegistry();
  const hydrated = matterRegistry.hydrateUserTextRefs(
    `${bareMention} and ${crossMatterMention}`,
    target.workspaceId,
  );
  expect(hydrated).toBe(
    "[Lease](#stella-entity-ref=ent_1) and [Addendum](#stella-entity-ref=ent_2)",
  );
  expect(matterRegistry.resolveAssistantTextRefs(hydrated)).toBe(
    `[Lease](#stella-entity=${target.workspaceId}:${target.entityId}) and [Addendum](#stella-entity=${otherTarget.workspaceId}:${otherTarget.entityId})`,
  );

  const globalRegistry = createChatRefRegistry();
  expect(globalRegistry.hydrateUserTextRefs(bareMention, null)).toBe(
    bareMention,
  );
  expect(globalRegistry.resolveEntityRefs(["ent_1"])).toMatchObject({
    status: "error",
  });
});
