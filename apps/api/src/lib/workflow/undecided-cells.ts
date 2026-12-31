import type { FieldContent } from "@/api/db/schema-validators";
import type { SafeId } from "@/api/lib/branded-types";
import { isColumnUndecided } from "@/api/lib/document-types/column-gate";
import type { BatchReading } from "@/api/lib/workflow/generate-batch-shared";
import type { PropertyBatch } from "@/api/lib/workflow/get-execution-plan";
import { isAnsweredContent } from "@/api/lib/workflow/utils";

type UndecidedAnswersOptions = {
  batch: PropertyBatch;
  reading: BatchReading;
  /** What each of the batch's columns has for the document now. */
  contentTypes: ReadonlyMap<string, FieldContent["type"]>;
};

/**
 * The columns whose answer nobody can say is for another type. They are taken
 * out before the run claims its cells: a claimed cell has no answer to go back
 * to.
 */
export const undecidedAnswers = ({
  batch,
  reading: { inputFields, documentTypes },
  contentTypes,
}: UndecidedAnswersOptions): Set<SafeId<"property">> => {
  const contents = new Map<string, FieldContent>(
    inputFields.map(({ propertyId, content }) => [propertyId, content]),
  );
  return new Set(
    batch.properties
      .filter(
        ({ id, dependencies }) =>
          isAnsweredContent(contentTypes.get(id)) &&
          isColumnUndecided({ dependencies, contents, documentTypes }),
      )
      .map(({ id }) => id),
  );
};
