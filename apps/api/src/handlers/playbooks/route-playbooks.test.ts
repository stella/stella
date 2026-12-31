import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { PlaybookVersionForPin } from "@/api/lib/document-review/resolve-playbook-pin";
import type { PlaybookScope } from "@/api/lib/workflow/playbook-positions";
import { playbookScopeSchema } from "@/api/lib/workflow/playbook-positions";
import {
  classifierParticipatedInPlan,
  filterPlaybooksByPresentTypes,
  playbookTrigger,
  selectRoutablePlaybooks,
  withPinnedScopes,
} from "@/api/lib/workflow/route-playbooks";

// ── An absent trigger is never invented ────────────────────────────────
// The schema declares no default, so an omitted trigger reaches the handler
// as undefined and `playbookTrigger` owns the default to manual, rather than
// the boundary silently picking a member such as `onClassified`.
describe("playbookScopeSchema — trigger", () => {
  test("accepts both trigger values and an absent trigger", () => {
    expect(v.is(playbookScopeSchema, {})).toBe(true);
    expect(v.is(playbookScopeSchema, { trigger: "manual" })).toBe(true);
    expect(v.is(playbookScopeSchema, { trigger: "onClassified" })).toBe(true);
  });

  test("rejects an unknown trigger value", () => {
    expect(v.is(playbookScopeSchema, { trigger: "auto" })).toBe(false);
  });

  test("an absent trigger stays absent on the wire, never onClassified", () => {
    // The decoded value the handler receives carries no trigger at all.
    const decoded = v.parse(playbookScopeSchema, {});
    expect(decoded).toEqual({});
    expect(decoded).not.toHaveProperty("trigger");
  });

  test("preserves an explicit onClassified trigger", () => {
    expect(v.parse(playbookScopeSchema, { trigger: "onClassified" })).toEqual({
      trigger: "onClassified",
    });
  });
});

describe("playbookTrigger", () => {
  test("defaults a null scope to manual", () => {
    expect(playbookTrigger(null)).toBe("manual");
  });

  test("defaults an absent trigger to manual", () => {
    expect(playbookTrigger({})).toBe("manual");
  });

  test("returns the explicit trigger", () => {
    expect(playbookTrigger({ trigger: "manual" })).toBe("manual");
    expect(playbookTrigger({ trigger: "onClassified" })).toBe("onClassified");
  });
});

// ── Routing selection: only onClassified playbooks route ───────────────
const playbook = (id: string, scope: PlaybookScope | null) => ({ id, scope });

const typeCalled = (
  key: string,
  label: string,
  formerNames: readonly string[] = [],
) => ({ id: key, key, label, formerNames });

describe("selectRoutablePlaybooks", () => {
  test("keeps onClassified, drops manual and absent-trigger", () => {
    const onClassified = playbook("pb_auto", { trigger: "onClassified" });
    const manual = playbook("pb_manual", { trigger: "manual" });
    const untriggered = playbook("pb_absent", { documentTypeKey: "nda" });
    const nullScope = playbook("pb_null", null);

    const routable = selectRoutablePlaybooks([
      onClassified,
      manual,
      untriggered,
      nullScope,
    ]);

    expect(routable.map((p) => p.id)).toEqual(["pb_auto"]);
  });
});

// ── Applicability: workspace-wide vs doc-type present ──────────────────
// ── Pinned scope: an edit after approval must not re-route a run ────────
// A playbook approved scoped to NDA, then edited to Lease without
// re-approval, still applies as an NDA playbook: it runs over the matter's
// NDAs, never over its leases, until it is approved again.
describe("withPinnedScopes", () => {
  const routable = (
    id: string,
    scope: PlaybookScope | null,
  ): {
    id: SafeId<"playbookDefinition">;
    name: string;
    positions: { version: 3; items: [] };
    scope: PlaybookScope | null;
  } => ({
    id: toSafeId<"playbookDefinition">(id),
    name: id,
    positions: { version: 3, items: [] },
    scope,
  });

  const approvedVersion = (
    id: string,
    scope: PlaybookScope | null,
  ): PlaybookVersionForPin => ({
    id: toSafeId<"playbookDefinitionVersion">(`${id}-v1`),
    name: id,
    positions: { version: 3, items: [] },
    scope,
  });

  test("an approved playbook routes on its approved scope, not the edited live one", () => {
    const edited = routable("pb_nda", {
      trigger: "onClassified",
      documentTypeKey: "lease",
    });
    const pinned = withPinnedScopes({
      playbooks: [edited],
      approvedVersions: new Map([
        [edited.id, approvedVersion("pb_nda", { documentTypeKey: "nda" })],
      ]),
    });

    expect(pinned).toHaveLength(1);
    expect(pinned.at(0)?.scope).toEqual({ documentTypeKey: "nda" });
    // And that pinned scope is what applicability then reads: the matter
    // holds NDAs, not leases, so the playbook applies.
    const types = [typeCalled("nda", "NDA")];
    expect(
      filterPlaybooksByPresentTypes({
        playbooks: pinned,
        types,
        presentNames: ["NDA"],
      }).map((p) => p.id),
    ).toEqual([edited.id]);
    expect(
      filterPlaybooksByPresentTypes({
        playbooks: pinned,
        types,
        presentNames: ["Lease"],
      }),
    ).toHaveLength(0);
  });

  test("a never-approved playbook keeps its live scope", () => {
    const draft = routable("pb_draft", {
      trigger: "onClassified",
      documentTypeKey: "lease",
    });
    const pinned = withPinnedScopes({
      playbooks: [draft],
      approvedVersions: new Map(),
    });

    expect(pinned.at(0)?.scope).toEqual({
      trigger: "onClassified",
      documentTypeKey: "lease",
    });
  });
});

describe("filterPlaybooksByPresentTypes", () => {
  const types = [typeCalled("nda", "NDA", ["Secrecy"])];

  test("keeps a workspace-wide playbook regardless of present types", () => {
    const wide = playbook("pb_wide", { trigger: "onClassified" });
    const result = filterPlaybooksByPresentTypes({
      playbooks: [wide],
      types,
      presentNames: [],
    });
    expect(result.map((p) => p.id)).toEqual(["pb_wide"]);
  });

  test.each(["NDA", "Secrecy", "nda"])(
    "keeps a scoped playbook when its type is present as %s",
    (name) => {
      const scoped = playbook("pb_nda", {
        trigger: "onClassified",
        documentTypeKey: "nda",
      });
      const result = filterPlaybooksByPresentTypes({
        playbooks: [scoped],
        types,
        presentNames: [name],
      });
      expect(result.map((p) => p.id)).toEqual(["pb_nda"]);
    },
  );

  test("drops a scoped playbook whose type is absent from the workspace", () => {
    const scoped = playbook("pb_nda", {
      trigger: "onClassified",
      documentTypeKey: "nda",
    });
    const result = filterPlaybooksByPresentTypes({
      playbooks: [scoped],
      types,
      presentNames: ["MSA"],
    });
    expect(result).toHaveLength(0);
  });

  test("drops a scoped playbook whose key has no known type", () => {
    const scoped = playbook("pb_unknown", {
      trigger: "onClassified",
      documentTypeKey: "unknown",
    });
    const result = filterPlaybooksByPresentTypes({
      playbooks: [scoped],
      types,
      presentNames: ["NDA"],
    });
    expect(result).toHaveLength(0);
  });

  test("is deterministic across repeated calls (idempotent re-trigger targets the same set)", () => {
    const playbooks = [
      playbook("pb_wide", { trigger: "onClassified" }),
      playbook("pb_nda", { trigger: "onClassified", documentTypeKey: "nda" }),
      playbook("pb_msa", { trigger: "onClassified", documentTypeKey: "msa" }),
    ];
    const args = {
      playbooks,
      types: [typeCalled("nda", "NDA"), typeCalled("msa", "MSA")],
      presentNames: ["NDA"],
    };
    const first = filterPlaybooksByPresentTypes(args).map((p) => p.id);
    const second = filterPlaybooksByPresentTypes(args).map((p) => p.id);
    expect(first).toEqual(["pb_wide", "pb_nda"]);
    expect(second).toEqual(first);
  });
});

// ── Recursion guard ────────────────────────────────────────────────────
describe("classifierParticipatedInPlan", () => {
  const classifierPropertyId = toSafeId<"property">("prop_classifier");

  test("true when the classifier was in the completed plan", () => {
    expect(
      classifierParticipatedInPlan({
        classifierPropertyId,
        planPropertyIds: [
          toSafeId<"property">("prop_other"),
          classifierPropertyId,
        ],
      }),
    ).toBe(true);
  });

  test("false when the plan holds only materialized playbook columns (no re-trigger)", () => {
    expect(
      classifierParticipatedInPlan({
        classifierPropertyId,
        planPropertyIds: [
          toSafeId<"property">("prop_ask"),
          toSafeId<"property">("prop_verdict"),
        ],
      }),
    ).toBe(false);
  });

  test("false when the plan is empty", () => {
    expect(
      classifierParticipatedInPlan({
        classifierPropertyId,
        planPropertyIds: [],
      }),
    ).toBe(false);
  });
});
