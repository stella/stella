type AlignImportRowsOptions<InputRow, ResultRow> = {
  inputs: readonly InputRow[];
  results: readonly ResultRow[];
  inputKey: (input: InputRow, index: number) => number;
  resultKey: (result: ResultRow) => number;
};

/** Match one result to each submitted row. Source positions can have gaps. */
export const alignImportRows = <InputRow, ResultRow>({
  inputs,
  results,
  inputKey,
  resultKey,
}: AlignImportRowsOptions<InputRow, ResultRow>): ResultRow[] | null => {
  if (inputs.length !== results.length) {
    return null;
  }

  const byPosition = new Map<number, { result: ResultRow }>();
  for (const result of results) {
    const key = resultKey(result);
    if (!Number.isSafeInteger(key) || key < 0 || byPosition.has(key)) {
      return null;
    }
    byPosition.set(key, { result });
  }

  const aligned: ResultRow[] = [];
  for (const [index, input] of inputs.entries()) {
    const key = inputKey(input, index);
    const match = byPosition.get(key);
    if (!match) {
      return null;
    }
    byPosition.delete(key);
    aligned.push(match.result);
  }
  return aligned;
};
