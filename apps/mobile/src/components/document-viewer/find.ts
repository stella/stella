export type FindRequest = { query: string; step: number };
export type FindResult = { index: number; total: number; truncated: boolean };
export type ReportFind = (
  request: FindRequest,
  result: FindResult | null,
) => void;

export const sameFind = (first: FindRequest, second: FindRequest) =>
  first.query === second.query && first.step === second.step;
