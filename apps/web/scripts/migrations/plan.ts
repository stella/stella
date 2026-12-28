import * as v from "valibot";

import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { pushEach } from "@stll/collections";

import { previewMatters } from "../../src/features/matter-import/matter-import.logic";
import type { MigrationPackage } from "../../src/features/matter-import/migration-package";
import { MigrationError } from "./queue";

const workspaceList = v.object({
  workspaces: v.array(
    v.object({
      id: v.string(),
      name: v.string(),
      clientId: v.nullable(v.string()),
      reference: v.nullable(v.string()),
    }),
  ),
  creationCapacity: v.object({ canCreate: v.boolean(), limit: v.number() }),
});
const contactList = v.object({
  items: v.array(v.object({ id: v.string(), displayName: v.string() })),
  nextCursor: v.nullable(v.string()),
});

type Read = (
  capability: string,
  input: Record<string, unknown>,
) => Promise<unknown>;

const contactsForImport = async (read: Read) => {
  const contacts: v.InferOutput<typeof contactList>["items"] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: v.InferOutput<typeof contactList> = v.parse(
      contactList,
      await read("contacts.list", { query: cursor ? { cursor } : {} }),
    );
    pushEach(contacts, page.items);
    cursor = page.nextCursor;
    if (cursor !== null) {
      if (seen.has(cursor)) {
        throw new MigrationError({ message: "Contact pagination stalled" });
      }
      seen.add(cursor);
    }
  } while (cursor !== null);
  return contacts;
};

export const planMatters = async ({
  matters,
  read,
  imported,
}: {
  matters: MigrationPackage["matters"];
  read: Read;
  imported: Map<string, string>;
}) => {
  const list = async (status: string) =>
    v.parse(workspaceList, await read("matters.list", { query: { status } }));
  const active = await list(WORKSPACE_STATUS.active);
  const destinations = new Set(active.workspaces.map(({ id }) => id));
  for (const id of imported.values()) {
    if (!destinations.has(id)) {
      throw new MigrationError({
        message: "A saved matter is no longer active or visible",
        kind: "matters",
      });
    }
  }
  const archived = await list(WORKSPACE_STATUS.archived);
  const existing = [...active.workspaces, ...archived.workspaces];
  const { canCreate, limit } = active.creationCapacity;
  const rows = previewMatters({
    rows: matters.map(({ name, reference, client }) => [
      name,
      reference ?? "",
      client ?? "",
    ]),
    sourceIds: matters.map(({ id }) => id),
    mapping: { name: 0, reference: 1, client: 2 },
    contacts: matters.some((m) => m.client && !imported.has(m.id))
      ? await contactsForImport(read)
      : [],
    existing,
    imported,
    capacity: canCreate ? Math.max(0, limit - existing.length) : 0,
  });
  return rows.map((row, index) => {
    if (row.status !== "created" && row.status !== "ready") {
      throw new MigrationError({
        message: `Matter ${index + 1} cannot be imported (${row.status})`,
        kind:
          row.status === "unknownClient" || row.status === "ambiguousClient"
            ? "client"
            : "matters",
      });
    }
    return row;
  });
};

export const verifyMatter = async ({
  read,
  matter,
  clientId,
  destination,
}: {
  read: Read;
  matter: MigrationPackage["matters"][number];
  clientId: string | null;
  destination: string;
}) => {
  const active = v.parse(
    workspaceList,
    await read("matters.list", { query: { status: WORKSPACE_STATUS.active } }),
  );
  const match = active.workspaces.find((row) => row.id === destination);
  if (
    !match ||
    match.name !== matter.name ||
    match.clientId !== clientId ||
    (matter.reference && match.reference !== matter.reference)
  ) {
    throw new MigrationError({
      message: "The confirmed destination does not match the submitted matter",
    });
  }
};
