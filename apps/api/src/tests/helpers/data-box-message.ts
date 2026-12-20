import type { DataBoxStatedEnvelope } from "@stll/api-contract/data-box";

import { correspondence, entities } from "@/api/db/schema";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import type { DriverTransaction } from "@/api/tests/helpers/test-transaction";

export const FIRM_BOX = "abc2def";
export const COURT_BOX = "xyz9876";

export const envelope = {
  messageId: "1234567890",
  messageType: "V",
  sender: {
    boxId: FIRM_BOX,
    name: "Advokátní kancelář Příklad",
    address: null,
    referenceNumber: null,
    fileMark: null,
  },
  recipient: {
    boxId: COURT_BOX,
    name: "Okresní soud v Testově",
    address: null,
    referenceNumber: null,
    fileMark: null,
  },
  toHands: null,
  personalDelivery: null,
  substituteDelivery: null,
  deliveredAt: "2026-10-14T07:12:33.120Z",
  acceptedAt: null,
  status: "delivered",
  seal: {
    status: "unverified",
    signerName: null,
    issuerName: null,
    serialNumber: null,
    signedAt: null,
  },
} as const satisfies DataBoxStatedEnvelope;

type FileMessageOptions = {
  tx: DriverTransaction;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  createdBy: SafeId<"user">;
};

// Store only the file assertions; reads use the current organization boxes.
export const fileMessage = async ({
  tx,
  organizationId,
  workspaceId,
  createdBy,
}: FileMessageOptions) => {
  const id = createSafeId<"correspondence">();
  const sourceEntityId = createSafeId<"entity">();
  await tx.insert(entities).values({
    id: sourceEntityId,
    workspaceId,
    name: "zprava.zfo",
    createdBy,
  });
  await tx.insert(correspondence).values({
    id,
    organizationId,
    workspaceId,
    channel: "data_box",
    dataBox: envelope,
    certifiedEmail: null,
    direction: null,
    source: "upload",
    sourceEntityId,
    originalSignature: { status: "unverified" },
    messageId: envelope.messageId,
    contentHash: "a".repeat(64),
    dedupKey: id.replaceAll("-", "").repeat(2),
    from: { address: FIRM_BOX, name: null },
    to: [{ address: COURT_BOX, name: null }],
    cc: [],
    subject: "Odpor",
    receivedAt: new Date(envelope.deliveredAt),
    references: [],
    bodyText: "",
  });
  return { id, sourceEntityId };
};
