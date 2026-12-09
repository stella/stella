// parser-output-unchanged: [cz-uohs] The instance code list moves to its own module, shared with the stored-row repair; an entry is matched by its exact IRI, and every stored record states one of the list's two IRIs, so parsed output is unchanged.
import {
  DECISION_INSTANCE,
  type DecisionInstance,
} from "@stll/api-contract/decision-instance";

/**
 * The office's instance code list: each entry's IRI and the instance it
 * names. A record states its instance by linking an entry, and an IRI is
 * matched as the identifier it is, character for character.
 */
const CZ_UOHS_INSTANCE_BY_IRI: ReadonlyMap<string, DecisionInstance> = new Map([
  ["https://uohs.gov.cz/cs/ciselniky/instance/1.html", DECISION_INSTANCE.FIRST],
  [
    "https://uohs.gov.cz/cs/ciselniky/instance/2.html",
    DECISION_INSTANCE.SECOND,
  ],
]);

/**
 * The instance a decision's record states through the office's code list, or
 * undefined when it states none, an entry the list does not hold, or more
 * than one. Read from the record's instance entries alone: a file number's
 * prefix is a filing convention, not the stated instance.
 */
export const czUohsInstanceOf = (record: {
  instance: readonly string[];
}): DecisionInstance | undefined => {
  const stated = new Set(
    record.instance.map((iri) => CZ_UOHS_INSTANCE_BY_IRI.get(iri)),
  );
  return stated.size === 1 ? [...stated].at(0) : undefined;
};

/** The code list as one SQL jsonb constant: each entry's IRI to its instance. */
const CODE_LIST_SQL = `'${JSON.stringify(
  Object.fromEntries(CZ_UOHS_INSTANCE_BY_IRI),
).replaceAll("'", "''")}'::jsonb`;

/**
 * `czUohsInstanceOf` over a stored row's `metadata->'instance'`, the entries
 * as the record stated them, read in SQL from the same code list: the
 * instance as text, or NULL where the function gives undefined. Anything but
 * an array states no entry; an entry that is not one of the list's IRIs (a
 * number, an object, another string) is an entry the list does not hold.
 */
export const czUohsStatedInstanceSql = (metadata: string): string =>
  `(SELECT CASE
      WHEN count(*) > 0
       AND bool_and(code_list.instance IS NOT NULL)
       AND count(DISTINCT code_list.instance) = 1
      THEN min(code_list.instance)
    END
    FROM jsonb_array_elements(
      CASE jsonb_typeof(${metadata}->'instance')
        WHEN 'array' THEN ${metadata}->'instance'
        ELSE '[]'::jsonb
      END
    ) AS stated(entry)
    LEFT JOIN jsonb_each_text(${CODE_LIST_SQL}) AS code_list(iri, instance)
      ON stated.entry = to_jsonb(code_list.iri))`;
