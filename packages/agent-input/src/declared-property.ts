import { schemaBranches } from "./refusal";
import { childSchemasOf } from "./schema";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A schema a value is read against, and the document its `$ref`s point into. */
export type SchemaPlace = { root: Record<string, unknown>; schema: unknown };

type Branches = readonly Record<string, unknown>[];

/** Per document and schema, since every row of a list is read against the
 *  same ones. */
const branchesByRoot = new WeakMap<object, WeakMap<object, Branches>>();

const branchesAt = ({ root, schema }: SchemaPlace): Branches => {
  if (!isRecord(schema)) {
    return [];
  }
  const known = branchesByRoot.get(root) ?? new WeakMap<object, Branches>();
  branchesByRoot.set(root, known);
  const branches = known.get(schema) ?? schemaBranches(schema, root);
  known.set(schema, branches);
  return branches;
};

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

/** The schemas item `index` of a list read against `places` is read against:
 *  its own place in a tuple, or the one of every item past those. */
export const itemsAt = (
  places: readonly SchemaPlace[],
  index: number,
): SchemaPlace[] =>
  places.flatMap((place) =>
    branchesAt(place).flatMap((branch) => {
      const tuple: unknown = branch["prefixItems"];
      const schema: unknown =
        Array.isArray(tuple) && index < tuple.length
          ? tuple.at(index)
          : branch["items"];
      return schema === undefined ? [] : [{ root: place.root, schema }];
    }),
  );
