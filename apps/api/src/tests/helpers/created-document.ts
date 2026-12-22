import { deepStrictEqual, ok, strictEqual } from "node:assert";

type CreatedDocument = {
  entityId: string;
  fieldId: string;
  fileName: string;
};

export const verifyCreatedDocument = <
  Row extends { entityId: string; fieldId: string; storedName: string },
>(
  saved: readonly Row[],
  { entityId, fieldId, fileName }: CreatedDocument,
  expected: Omit<Row, "entityId" | "fieldId">,
) => {
  const document = saved.find((row) => row.entityId === entityId);
  ok(document, "returned document was not saved");
  strictEqual(
    document.fieldId,
    fieldId,
    "returned field belongs to another document",
  );
  strictEqual(document.storedName, fileName);
  deepStrictEqual(document, { entityId, fieldId, ...expected });
};
