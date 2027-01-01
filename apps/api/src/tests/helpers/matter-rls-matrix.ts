import { expect } from "bun:test";

import type { SafeId } from "@/api/lib/branded-types";

type MatterReader = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

type MatterRlsMatrixOptions<Id> = {
  restricted: Id;
  unrestricted: Id;
  organizationId: SafeId<"organization">;
  assigned: SafeId<"user">;
  unassigned: SafeId<"user">;
  foreign: MatterReader;
  read: (reader: MatterReader) => Promise<readonly Id[]>;
};

/** Read the two fixture rows through the table policy, without explicit matter grants. */
export const assertMatterRlsMatrix = async <Id>({
  restricted,
  unrestricted,
  organizationId,
  assigned,
  unassigned,
  foreign,
  read,
}: MatterRlsMatrixOptions<Id>) => {
  expect(foreign.organizationId).not.toBe(organizationId);
  expect(assigned).not.toBe(unassigned);
  expect(restricted).not.toEqual(unrestricted);
  const member = await read({ organizationId, userId: assigned });
  expect(member).toContain(restricted);
  expect(member).toContain(unrestricted);
  const colleague = await read({ organizationId, userId: unassigned });
  expect(colleague).not.toContain(restricted);
  expect(colleague).toContain(unrestricted);
  const outside = await read(foreign);
  expect(outside).not.toContain(restricted);
  expect(outside).not.toContain(unrestricted);
};
