import { filterBySearchQuery } from "@stll/text-normalize/search-query-matcher";

type FilterField = {
  label: string;
};

type OperandField = FilterField & { operand: { type: string } };

/**
 * The fields a reader may add a filter on. The built-in ones (status,
 * priority, type) describe tasks: a view that shows none leaves them out, and
 * one that shows some says so where a column carries the same name.
 */
export const pickableFilterFields = <T extends OperandField>({
  fields,
  showsTasks,
  taskLabel,
}: {
  fields: readonly T[];
  showsTasks: boolean;
  /** "Status" of a task, beside a column named "Status". */
  taskLabel: (label: string) => string;
}): T[] => {
  if (!showsTasks) {
    return fields.filter(({ operand }) => operand.type !== "builtin");
  }
  const columnNames = new Set(
    fields
      .filter(({ operand }) => operand.type === "property")
      .map(({ label }) => label),
  );
  return fields.map((field) =>
    field.operand.type === "builtin" && columnNames.has(field.label)
      ? { ...field, label: taskLabel(field.label) }
      : field,
  );
};

export const filterFieldsByLabel = <T extends FilterField>(
  fields: readonly T[],
  query: string,
) =>
  filterBySearchQuery({
    items: fields,
    query,
    fields: ({ label }) => [label],
  });
