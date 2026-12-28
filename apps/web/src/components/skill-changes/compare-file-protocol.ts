import type { ComparedRun } from "./compare-file.logic";

export type CompareFileRequest = {
  after: string;
  before: string;
  requestId: number;
};

export type CompareFileResponse =
  | { status: "error"; message: string; requestId: number }
  | { status: "success"; requestId: number; runs: ComparedRun[] };
