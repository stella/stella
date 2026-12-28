import { describe, expect, test } from "bun:test";

import {
  CONFIG_STORE_VERSION,
  migratePersistedConfigState,
  toPersistedConfigState,
  useConfigStore,
} from "@/stores/config-store";

describe("persisted Matter preferences", () => {
  test("retains presentation preferences without organization-scoped visibility", () => {
    const state = useConfigStore.getState();
    const persisted = toPersistedConfigState({
      ...state,
      matters: {
        ...state.matters,
        clientFilter: "client_previous_organization",
        collapsedGroups: ["client_previous_organization"],
        filters: {
          client: ["client_previous_organization"],
          team: ["user_previous_organization"],
        },
        hiddenColumns: ["team"],
        sortDesc: false,
        sortKey: "name",
        viewMode: "table",
      },
    });

    expect(CONFIG_STORE_VERSION).toBe(3);
    expect(persisted.matters).toMatchObject({
      clientFilter: null,
      collapsedGroups: [],
      filters: {},
      hiddenColumns: ["team"],
      sortDesc: false,
      sortKey: "name",
      viewMode: "table",
    });
  });

  test("moves just the former default once and preserves chosen columns", () => {
    const read = (
      viewMode: string,
      groupBy: string,
      version: number,
      hiddenColumns: string[] = [],
    ) =>
      migratePersistedConfigState(
        { matters: { viewMode, groupBy, hiddenColumns } },
        version,
      ).matters;
    expect(read("grid", "client", 2)).toMatchObject({
      viewMode: "table",
      groupBy: "none",
      hiddenColumns: ["reference", "createdAt"],
    });
    expect(read("grid", "client", 2, ["team"]).hiddenColumns).toEqual(["team"]);
    expect(read("grid", "client", 3)).toMatchObject({
      viewMode: "grid",
      groupBy: "client",
    });
    expect(read("table", "client", 2)).toMatchObject({
      viewMode: "table",
      groupBy: "client",
    });
    expect(read("grid", "none", 2)).toMatchObject({
      viewMode: "grid",
      groupBy: "none",
    });
  });

  test("migrates legacy preferences without stale visibility state", () => {
    const migrated = migratePersistedConfigState({
      matters: {
        clientFilter: "client_previous_organization",
        collapsedGroups: ["client_previous_organization"],
        filters: { team: ["user_previous_organization"] },
        groupBy: "none",
        hiddenColumns: ["team", "not-a-column"],
        sortDesc: false,
        sortKey: "name",
        viewMode: "table",
      },
    });

    expect(migrated.matters).toEqual({
      clientFilter: null,
      collapsedGroups: [],
      filters: {},
      groupBy: "none",
      hiddenColumns: ["team"],
      sortDesc: false,
      sortKey: "name",
      viewMode: "table",
    });
  });
});
