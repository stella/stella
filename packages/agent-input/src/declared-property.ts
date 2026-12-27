import { schemaBranches } from "./refusal";
import { childSchemasOf } from "./schema";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A schema a value is read against, and the document its `$ref`s point into. */
export type SchemaPlace = { root: Record<string, unknown>; schema: unknown };

const branchesAt = ({ root, schema }: SchemaPlace) =>
  isRecord(schema) ? schemaBranches(schema, root) : [];

export type PropertyReading = {
  /** Whether a schema names the property itself, so the key is a field name.
   *  One admitted by a pattern or by `additionalProperties` is data. */
  declared: boolean;
  /** The schemas the property's value is read against. */
  places: SchemaPlace[];
};

/** The property `key` of an object read against `places`. */
export const propertyAt = (
  places: readonly SchemaPlace[],
  key: string,
): PropertyReading => {
  const reading: PropertyReading = { declared: false, places: [] };
  for (const place of places) {
    for (const branch of branchesAt(place)) {
      const properties = branch["properties"];
      reading.declared ||=
        isRecord(properties) && Object.hasOwn(properties, key);
      for (const schema of childSchemasOf(branch, key)) {
        reading.places.push({ root: place.root, schema });
      }
    }
  }
  return reading;
};

/** The schemas the items of a list read against `places` are read against. */
export const itemsAt = (places: readonly SchemaPlace[]): SchemaPlace[] =>
  places.flatMap((place) =>
    branchesAt(place).flatMap((branch) => {
      const items = [branch["items"], branch["prefixItems"]].flat();
      return items
        .filter((schema) => schema !== undefined)
        .map((schema) => ({ root: place.root, schema }));
    }),
  );
