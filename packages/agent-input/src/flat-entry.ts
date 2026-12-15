const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The properties an object schema declares, when it declares them inline. */
const declaredProperties = (
  schema: unknown,
): Record<string, unknown> | undefined => {
  if (!isRecord(schema)) {
    return undefined;
  }
  const { properties } = schema;
  return isRecord(properties) ? properties : undefined;
};

export type FlatEntryReading =
  | {
      type: "batch";
      value: Record<string, unknown>;
      note: string;
    }
  | { type: "as_sent" };

/**
 * A call that sends one entry's fields at the top level, where the tool takes
 * them inside its only array of objects, has one meaning: a batch holding that
 * one entry. Every top-level key the tool does not declare must be a field the
 * entry declares, and the array must be absent, so no sent field is dropped
 * and none is guessed.
 */
export const readFlatEntryAsBatch = ({
  schema,
  value,
}: {
  schema: unknown;
  value: Record<string, unknown>;
}): FlatEntryReading => {
  const properties = declaredProperties(schema);
  if (properties === undefined) {
    return { type: "as_sent" };
  }
  const batches = Object.entries(properties).flatMap(([name, property]) => {
    if (!isRecord(property) || property["type"] !== "array") {
      return [];
    }
    const fields = declaredProperties(property["items"]);
    return fields === undefined ? [] : [{ name, fields }];
  });
  const batch = batches.length === 1 ? batches.at(0) : undefined;
  if (batch === undefined || value[batch.name] !== undefined) {
    return { type: "as_sent" };
  }
  const undeclared = Object.keys(value).filter(
    (key) => !Object.hasOwn(properties, key),
  );
  if (
    undeclared.length === 0 ||
    undeclared.some((key) => !Object.hasOwn(batch.fields, key))
  ) {
    return { type: "as_sent" };
  }
  const entry = Object.fromEntries(undeclared.map((key) => [key, value[key]]));
  const rest = Object.fromEntries(
    Object.entries(value).filter(([key]) => Object.hasOwn(properties, key)),
  );
  return {
    type: "batch",
    value: { ...rest, [batch.name]: [entry] },
    note: `Read ${undeclared.join(", ")} as one ${batch.name}[] entry; send entry fields inside ${batch.name}.`,
  };
};
