import { getColumns } from "drizzle-orm";

import { caseLawDecisionJudges } from "@/api/db/schema";
import { judgeNameKey } from "@/api/handlers/case-law/judges/judge-name";
import { characterCount, fitsColumn } from "@/api/lib/db/column-width";

type JudgeNameStorage =
  | { type: "storable"; nameKey: string }
  | { type: "overlong"; characters: number; keyCharacters: number };

/**
 * How a printed name is stored: under its match key, or not at all where the
 * text or its key is longer than a stored name can be. Such text is left out
 * whole, never cut to a name the publisher did not print; the decision's raw
 * record still holds it.
 */
export const judgeNameStorage = (nameAsPrinted: string): JudgeNameStorage => {
  const columns = getColumns(caseLawDecisionJudges);
  const nameKey = judgeNameKey(nameAsPrinted);
  return fitsColumn(columns.nameAsPrinted, nameAsPrinted) &&
    fitsColumn(columns.nameKey, nameKey)
    ? { type: "storable", nameKey }
    : {
        type: "overlong",
        characters: characterCount(nameAsPrinted),
        keyCharacters: characterCount(nameKey),
      };
};
