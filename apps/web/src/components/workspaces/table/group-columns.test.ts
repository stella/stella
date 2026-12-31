import { describe, expect, test } from "bun:test";

import {
  buildDocTypeGateLabels,
  selectGroupColumns,
} from "@/components/workspaces/table/group-columns";
import type { TableColumnDef } from "@/components/workspaces/table/types";
import { toSafeId } from "@/lib/safe-id";
import type { WorkspaceProperty } from "@/lib/types";

const property = ({
  id,
  tool,
}: Pick<WorkspaceProperty, "id" | "tool">): WorkspaceProperty => ({
  id,
  workspaceId: toSafeId<"workspace">("workspace-1"),
  name: id,
  status: "fresh",
  kinds: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  content: { version: 1, type: "text" },
  tool,
});

const column = (id: string): TableColumnDef => ({
  id,
  accessorFn: () => null,
});

describe("document-type grouped columns", () => {
  test("uses manual-input dependency gates when selecting group columns", () => {
    const classifierPropertyId = toSafeId<"property">("property-document-type");
    const manualScoped = property({
      id: toSafeId<"property">("property-playbook-manual"),
      tool: {
        version: 1,
        type: "manual-input",
        dependencies: [
          {
            dependsOnPropertyId: classifierPropertyId,
            condition: {
              type: "compare",
              left: { type: "property", propertyId: classifierPropertyId },
              op: "eq",
              right: { type: "literal", value: "NDA" },
            },
          },
        ],
      },
    });
    const ungated = property({
      id: toSafeId<"property">("property-title"),
      tool: { version: 1, type: "manual-input" },
    });

    const gateLabelsByColumnId = buildDocTypeGateLabels({
      properties: [manualScoped, ungated],
      classifierPropertyId,
    });

    expect(
      selectGroupColumns({
        columns: [column(manualScoped.id), column(ungated.id)],
        documentTypes: [],
        gateLabelsByColumnId,
        groupValue: "MSA",
      }).map((selected) => selected.id),
    ).toEqual([ungated.id]);
    expect(
      selectGroupColumns({
        columns: [column(manualScoped.id), column(ungated.id)],
        documentTypes: [],
        gateLabelsByColumnId,
        groupValue: "NDA",
      }).map((selected) => selected.id),
    ).toEqual([manualScoped.id, ungated.id]);
  });

  test("a column stands in every group whose name means its document type", () => {
    const documentTypes = [
      { id: "lease", label: "Tenancy", formerNames: ["Lease"] },
      { id: "nda", label: "NDA", formerNames: [] },
    ];
    const columnsIn = (gateLabel: string, groupValue: string | null) =>
      selectGroupColumns({
        columns: [column("scoped"), column("common")],
        documentTypes,
        gateLabelsByColumnId: new Map([["scoped", new Set([gateLabel])]]),
        groupValue,
      }).map(({ id }) => id);

    for (const gateLabel of ["Lease", "Tenancy"]) {
      for (const groupValue of ["Lease", "Tenancy", "LEASE"]) {
        expect(columnsIn(gateLabel, groupValue)).toEqual(["scoped", "common"]);
      }
      for (const groupValue of ["NDA", "Leasehold", null]) {
        expect(columnsIn(gateLabel, groupValue)).toEqual(["common"]);
      }
    }
  });
});
