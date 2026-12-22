import { describe, expect, test } from "bun:test";

import { REVIEW_FLAGS, REVIEW_FLAGS_MAX_ITEMS } from "@stll/api-contract";

import { toSafeId } from "@/api/lib/branded-types";

import {
  buildColumnFlagMutation,
  buildColumnLockMutation,
  type ColumnFlagTarget,
  sortColumnFlagTargetsForLocking,
} from "./update.logic";

const WORKSPACE_ID = toSafeId<"workspace">("ws_mark_column_flag");
const PROPERTY_ID = toSafeId<"property">("prop_mark_column_flag");
const USER_ID = toSafeId<"user">("user_mark_column_flag");
const ADDED_AT = "2026-05-28T09:00:00.000Z";
const LOCKED_AT = "2026-05-28T08:00:00.000Z";

const createTarget = (
  entityId: string,
  entityVersionId: string,
): ColumnFlagTarget => ({
  entityId: toSafeId<"entity">(entityId),
  entityVersionId: toSafeId<"entityVersion">(entityVersionId),
});

describe("mark column flag metadata planning", () => {
  test("flag and lock changes carry a person's replacement of a machine value", () => {
    const target = createTarget("ent_override", "ver_override");
    const override = {
      machine: {
        content: { version: 1, type: "text", value: "Acme Ltd" },
        settlement: { type: "value", runId: "run-1", settledAt: LOCKED_AT },
        justification: null,
      },
      editedBy: "user_editor",
      editedAt: LOCKED_AT,
      reason: null,
    } as const;
    const existingRows = [
      {
        entityVersionId: target.entityVersionId,
        metadata: {
          version: 1 as const,
          manualFlags: [],
          locked: true,
          lockProvenance: {
            lockedBy: "user_editor",
            lockedAt: LOCKED_AT,
            reason: "manual-edit" as const,
          },
          override,
        },
      },
    ];
    const common = {
      workspaceId: WORKSPACE_ID,
      propertyId: PROPERTY_ID,
      targets: [target],
      existingRows,
      userId: USER_ID,
      addedAt: ADDED_AT,
    };

    const flagged = buildColumnFlagMutation({
      ...common,
      flag: "needs-review",
      set: true,
    });
    const unlocked = buildColumnLockMutation({ ...common, set: false });

    expect(flagged.insertValues.at(0)?.metadata.override).toEqual(override);
    expect(unlocked.insertValues.at(0)?.metadata.override).toEqual(override);
  });

  test("sorts targets before advisory lock acquisition", () => {
    const first = createTarget("ent_first", "ver_001");
    const second = createTarget("ent_second", "ver_002");
    const targets = [second, first];

    expect(sortColumnFlagTargetsForLocking(targets)).toEqual([first, second]);
    expect(targets).toEqual([second, first]);
  });

  test("adds the requested flag without overwriting existing flags or locks", () => {
    const target = createTarget("ent_needs_review", "ver_needs_review");
    const mutation = buildColumnFlagMutation({
      workspaceId: WORKSPACE_ID,
      propertyId: PROPERTY_ID,
      flag: "verified",
      set: true,
      targets: [target],
      existingRows: [
        {
          entityVersionId: target.entityVersionId,
          metadata: {
            version: 1,
            manualFlags: ["needs-review"],
            flagProvenance: {
              "needs-review": {
                addedBy: "user_existing",
                addedAt: "2026-05-28T07:00:00.000Z",
              },
            },
            locked: true,
            lockProvenance: {
              lockedBy: "user_lock",
              lockedAt: LOCKED_AT,
              reason: "explicit",
            },
          },
        },
      ],
      userId: USER_ID,
      addedAt: ADDED_AT,
    });

    expect(mutation.updatedCount).toBe(1);
    expect(mutation.insertValues).toEqual([
      {
        workspaceId: WORKSPACE_ID,
        entityVersionId: target.entityVersionId,
        propertyId: PROPERTY_ID,
        metadata: {
          version: 1,
          manualFlags: ["needs-review", "verified"],
          flagProvenance: {
            "needs-review": {
              addedBy: "user_existing",
              addedAt: "2026-05-28T07:00:00.000Z",
            },
            verified: {
              addedBy: USER_ID,
              addedAt: ADDED_AT,
            },
          },
          locked: true,
          lockProvenance: {
            lockedBy: "user_lock",
            lockedAt: LOCKED_AT,
            reason: "explicit",
          },
        },
        createdBy: USER_ID,
        updatedBy: USER_ID,
      },
    ]);
    expect(mutation.auditEvents).toEqual([
      {
        action: "update",
        resourceType: "field",
        resourceId: `${target.entityVersionId}:${PROPERTY_ID}`,
        changes: {
          manualFlags: {
            old: ["needs-review"],
            new: ["needs-review", "verified"],
          },
        },
        metadata: {
          entityId: target.entityId,
          entityVersionId: target.entityVersionId,
          propertyId: PROPERTY_ID,
          bulk: true,
        },
      },
    ]);
  });

  test("skips cells that already have the requested flag", () => {
    const target = createTarget("ent_verified", "ver_verified");
    const mutation = buildColumnFlagMutation({
      workspaceId: WORKSPACE_ID,
      propertyId: PROPERTY_ID,
      flag: "verified",
      set: true,
      targets: [target],
      existingRows: [
        {
          entityVersionId: target.entityVersionId,
          metadata: {
            version: 1,
            manualFlags: ["verified"],
            flagProvenance: {
              verified: {
                addedBy: "user_existing",
                addedAt: "2026-05-28T07:00:00.000Z",
              },
            },
          },
        },
      ],
      userId: USER_ID,
      addedAt: ADDED_AT,
    });

    expect(mutation).toEqual({
      auditEvents: [],
      insertValues: [],
      updatedCount: 0,
    });
  });

  // The flag cap used to be a number this module carried. It is now the size
  // of the vocabulary itself: a cell holding every flag has nothing left to
  // gain, so the set can never grow past it.
  test("a cell already carrying every flag is left alone", () => {
    const target = createTarget("ent_flag_cap", "ver_flag_cap");
    const mutation = buildColumnFlagMutation({
      workspaceId: WORKSPACE_ID,
      propertyId: PROPERTY_ID,
      flag: "verified",
      set: true,
      targets: [target],
      existingRows: [
        {
          entityVersionId: target.entityVersionId,
          metadata: {
            version: 1,
            manualFlags: [...REVIEW_FLAGS],
          },
        },
      ],
      userId: USER_ID,
      addedAt: ADDED_AT,
    });

    expect(mutation).toEqual({
      auditEvents: [],
      insertValues: [],
      updatedCount: 0,
    });
  });

  test("marking a flagged cell adds one flag and never more than the vocabulary", () => {
    const target = createTarget("ent_flag_grow", "ver_flag_grow");
    const mutation = buildColumnFlagMutation({
      workspaceId: WORKSPACE_ID,
      propertyId: PROPERTY_ID,
      flag: "verified",
      set: true,
      targets: [target],
      existingRows: [
        {
          entityVersionId: target.entityVersionId,
          metadata: {
            version: 1,
            manualFlags: ["contradiction", "follow-up", "important"],
          },
        },
      ],
      userId: USER_ID,
      addedAt: ADDED_AT,
    });

    expect(mutation.insertValues.at(0)?.metadata.manualFlags).toEqual([
      "contradiction",
      "follow-up",
      "important",
      "verified",
    ]);
    expect(
      mutation.insertValues.at(0)?.metadata.manualFlags.length,
    ).toBeLessThanOrEqual(REVIEW_FLAGS_MAX_ITEMS);
  });

  test("removes the requested flag while preserving other flags and locks", () => {
    const target = createTarget("ent_undo", "ver_undo");
    const mutation = buildColumnFlagMutation({
      workspaceId: WORKSPACE_ID,
      propertyId: PROPERTY_ID,
      flag: "verified",
      set: false,
      targets: [target],
      existingRows: [
        {
          entityVersionId: target.entityVersionId,
          metadata: {
            version: 1,
            manualFlags: ["needs-review", "verified"],
            flagProvenance: {
              "needs-review": {
                addedBy: "user_existing",
                addedAt: "2026-05-28T07:00:00.000Z",
              },
              verified: {
                addedBy: "user_existing",
                addedAt: "2026-05-28T07:30:00.000Z",
              },
            },
            locked: true,
            lockProvenance: {
              lockedBy: "user_lock",
              lockedAt: LOCKED_AT,
              reason: "explicit",
            },
          },
        },
      ],
      userId: USER_ID,
      addedAt: ADDED_AT,
    });

    expect(mutation.updatedCount).toBe(1);
    expect(mutation.insertValues).toEqual([
      {
        workspaceId: WORKSPACE_ID,
        entityVersionId: target.entityVersionId,
        propertyId: PROPERTY_ID,
        metadata: {
          version: 1,
          manualFlags: ["needs-review"],
          flagProvenance: {
            "needs-review": {
              addedBy: "user_existing",
              addedAt: "2026-05-28T07:00:00.000Z",
            },
          },
          locked: true,
          lockProvenance: {
            lockedBy: "user_lock",
            lockedAt: LOCKED_AT,
            reason: "explicit",
          },
        },
        createdBy: USER_ID,
        updatedBy: USER_ID,
      },
    ]);
    expect(mutation.auditEvents).toEqual([
      {
        action: "update",
        resourceType: "field",
        resourceId: `${target.entityVersionId}:${PROPERTY_ID}`,
        changes: {
          manualFlags: {
            old: ["needs-review", "verified"],
            new: ["needs-review"],
          },
        },
        metadata: {
          entityId: target.entityId,
          entityVersionId: target.entityVersionId,
          propertyId: PROPERTY_ID,
          bulk: true,
        },
      },
    ]);
  });

  test("skips removal for cells without the requested flag", () => {
    const target = createTarget("ent_no_flag", "ver_no_flag");
    const mutation = buildColumnFlagMutation({
      workspaceId: WORKSPACE_ID,
      propertyId: PROPERTY_ID,
      flag: "verified",
      set: false,
      targets: [target],
      existingRows: [
        {
          entityVersionId: target.entityVersionId,
          metadata: {
            version: 1,
            manualFlags: ["needs-review"],
          },
        },
      ],
      userId: USER_ID,
      addedAt: ADDED_AT,
    });

    expect(mutation).toEqual({
      auditEvents: [],
      insertValues: [],
      updatedCount: 0,
    });
  });

  test("skips removal for cells without an existing metadata row", () => {
    const target = createTarget("ent_no_row", "ver_no_row");
    const mutation = buildColumnFlagMutation({
      workspaceId: WORKSPACE_ID,
      propertyId: PROPERTY_ID,
      flag: "verified",
      set: false,
      targets: [target],
      existingRows: [],
      userId: USER_ID,
      addedAt: ADDED_AT,
    });

    expect(mutation).toEqual({
      auditEvents: [],
      insertValues: [],
      updatedCount: 0,
    });
  });

  test.each([...REVIEW_FLAGS])(
    "undo of %s checks flag and lock owners independently",
    (flag) => {
      const target = createTarget("ent_same_time", "ver_same_time");
      const lockProvenance = {
        lockedBy: "another-reviewer",
        lockedAt: ADDED_AT,
        reason: "explicit" as const,
      };
      const plan = (addedBy: string, mode: "undo" | "clear") =>
        buildColumnFlagMutation({
          workspaceId: WORKSPACE_ID,
          propertyId: PROPERTY_ID,
          flag,
          set: false,
          ...(mode === "undo" && { onlyAddedAt: ADDED_AT }),
          targets: [target],
          existingRows: [
            {
              entityVersionId: target.entityVersionId,
              metadata: {
                version: 1,
                manualFlags: [flag],
                flagProvenance: { [flag]: { addedBy, addedAt: ADDED_AT } },
                locked: true,
                lockProvenance,
              },
            },
          ],
          userId: USER_ID,
          addedAt: ADDED_AT,
        });
      expect(plan(lockProvenance.lockedBy, "undo")).toEqual({
        auditEvents: [],
        insertValues: [],
        updatedCount: 0,
      });
      for (const change of [
        plan(USER_ID, "undo"),
        plan(lockProvenance.lockedBy, "clear"),
      ]) {
        expect(change.insertValues.at(0)?.metadata).toEqual({
          version: 1,
          manualFlags: [],
          flagProvenance: {},
          locked: true,
          lockProvenance,
        });
      }
    },
  );

  test("undo leaves unattributed marks, another reviewer's lock and manual edits untouched", () => {
    const target = createTarget("ent_other", "ver_other");
    const args = {
      workspaceId: WORKSPACE_ID,
      propertyId: PROPERTY_ID,
      set: false,
      targets: [target],
      userId: USER_ID,
      addedAt: ADDED_AT,
    };
    const untouched = { auditEvents: [], insertValues: [], updatedCount: 0 };
    for (const provenance of [
      {},
      {
        lockProvenance: {
          lockedAt: ADDED_AT,
          lockedBy: "other",
          reason: "explicit" as const,
        },
      },
      {
        lockProvenance: {
          lockedAt: ADDED_AT,
          lockedBy: USER_ID,
          reason: "manual-edit" as const,
        },
      },
    ]) {
      const existingRows = [
        {
          entityVersionId: target.entityVersionId,
          metadata: {
            version: 1 as const,
            manualFlags: ["verified" as const],
            locked: true,
            ...provenance,
          },
        },
      ];
      const precise = { ...args, existingRows, onlyAddedAt: ADDED_AT };
      expect(buildColumnFlagMutation({ ...precise, flag: "verified" })).toEqual(
        untouched,
      );
      expect(buildColumnLockMutation(precise)).toEqual(untouched);
      expect(
        buildColumnLockMutation({ ...args, existingRows }).insertValues.at(0)
          ?.metadata,
      ).toEqual({
        version: 1,
        manualFlags: ["verified"],
        flagProvenance: {},
      });
    }
  });

  test("onlyAddedAt undo removes the flag and the auto-lock that op added", () => {
    const target = createTarget("ent_undo_op", "ver_undo_op");
    const mutation = buildColumnFlagMutation({
      workspaceId: WORKSPACE_ID,
      propertyId: PROPERTY_ID,
      flag: "verified",
      set: false,
      onlyAddedAt: ADDED_AT,
      targets: [target],
      existingRows: [
        {
          entityVersionId: target.entityVersionId,
          metadata: {
            version: 1,
            manualFlags: ["verified"],
            flagProvenance: {
              verified: { addedBy: USER_ID, addedAt: ADDED_AT },
            },
            locked: true,
            lockProvenance: {
              lockedBy: USER_ID,
              lockedAt: ADDED_AT,
              reason: "explicit",
            },
          },
        },
      ],
      userId: USER_ID,
      addedAt: ADDED_AT,
    });

    expect(mutation.updatedCount).toBe(1);
    expect(mutation.insertValues.at(0)?.metadata).toEqual({
      version: 1,
      manualFlags: [],
      flagProvenance: {},
    });
  });

  test("onlyAddedAt undo skips a flag verified by an earlier operation", () => {
    const target = createTarget("ent_undo_earlier", "ver_undo_earlier");
    const mutation = buildColumnFlagMutation({
      workspaceId: WORKSPACE_ID,
      propertyId: PROPERTY_ID,
      flag: "verified",
      set: false,
      onlyAddedAt: ADDED_AT,
      targets: [target],
      existingRows: [
        {
          entityVersionId: target.entityVersionId,
          metadata: {
            version: 1,
            manualFlags: ["verified"],
            flagProvenance: {
              verified: { addedBy: USER_ID, addedAt: LOCKED_AT },
            },
          },
        },
      ],
      userId: USER_ID,
      addedAt: ADDED_AT,
    });

    expect(mutation).toEqual({
      auditEvents: [],
      insertValues: [],
      updatedCount: 0,
    });
  });

  test("onlyAddedAt undo removes its flag but keeps an independent lock", () => {
    const target = createTarget("ent_undo_keep_lock", "ver_undo_keep_lock");
    const mutation = buildColumnFlagMutation({
      workspaceId: WORKSPACE_ID,
      propertyId: PROPERTY_ID,
      flag: "verified",
      set: false,
      onlyAddedAt: ADDED_AT,
      targets: [target],
      existingRows: [
        {
          entityVersionId: target.entityVersionId,
          metadata: {
            version: 1,
            manualFlags: ["verified"],
            flagProvenance: {
              verified: { addedBy: USER_ID, addedAt: ADDED_AT },
            },
            locked: true,
            lockProvenance: {
              lockedBy: USER_ID,
              lockedAt: LOCKED_AT,
              reason: "explicit",
            },
          },
        },
      ],
      userId: USER_ID,
      addedAt: ADDED_AT,
    });

    expect(mutation.updatedCount).toBe(1);
    expect(mutation.insertValues.at(0)?.metadata).toEqual({
      version: 1,
      manualFlags: [],
      flagProvenance: {},
      locked: true,
      lockProvenance: {
        lockedBy: USER_ID,
        lockedAt: LOCKED_AT,
        reason: "explicit",
      },
    });
  });

  test("locks a cell while preserving flags and their provenance", () => {
    const target = createTarget("ent_lock", "ver_lock");
    const mutation = buildColumnLockMutation({
      workspaceId: WORKSPACE_ID,
      propertyId: PROPERTY_ID,
      set: true,
      targets: [target],
      existingRows: [
        {
          entityVersionId: target.entityVersionId,
          metadata: {
            version: 1,
            manualFlags: ["needs-review"],
            flagProvenance: {
              "needs-review": {
                addedBy: "user_existing",
                addedAt: LOCKED_AT,
              },
            },
          },
        },
      ],
      userId: USER_ID,
      addedAt: ADDED_AT,
    });

    expect(mutation.updatedCount).toBe(1);
    expect(mutation.insertValues.at(0)?.metadata).toEqual({
      version: 1,
      manualFlags: ["needs-review"],
      flagProvenance: {
        "needs-review": {
          addedBy: "user_existing",
          addedAt: LOCKED_AT,
        },
      },
      locked: true,
      lockProvenance: {
        lockedBy: USER_ID,
        lockedAt: ADDED_AT,
        reason: "explicit",
      },
    });
    expect(mutation.auditEvents.at(0)?.changes).toEqual({
      locked: { old: false, new: true },
    });
  });

  test("precise undo unlocks only the lock created by that operation", () => {
    const matching = createTarget("ent_matching", "ver_matching");
    const earlier = createTarget("ent_earlier", "ver_earlier");
    const mutation = buildColumnLockMutation({
      workspaceId: WORKSPACE_ID,
      propertyId: PROPERTY_ID,
      set: false,
      onlyAddedAt: ADDED_AT,
      targets: [matching, earlier],
      existingRows: [matching, earlier].map((target) => ({
        entityVersionId: target.entityVersionId,
        metadata: {
          version: 1,
          manualFlags: [],
          flagProvenance: {},
          locked: true,
          lockProvenance: {
            lockedBy: USER_ID,
            lockedAt:
              target.entityVersionId === matching.entityVersionId
                ? ADDED_AT
                : LOCKED_AT,
            reason: "explicit",
          },
        },
      })),
      userId: USER_ID,
      addedAt: "2026-05-28T10:00:00.000Z",
    });

    expect(mutation.updatedCount).toBe(1);
    expect(mutation.insertValues.at(0)?.entityVersionId).toBe(
      matching.entityVersionId,
    );
    expect(mutation.insertValues.at(0)?.metadata).toEqual({
      version: 1,
      manualFlags: [],
      flagProvenance: {},
    });
  });
});
