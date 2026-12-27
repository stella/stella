import { panic } from "better-result";

import type { reportExportRecoveryOptions } from "@/lib/workspaces/queries/report-exports";

export type ReportExport = Awaited<
  ReturnType<
    NonNullable<ReturnType<typeof reportExportRecoveryOptions>["queryFn"]>
  >
>;

/** What the reader can do about the export, whatever the job calls it. */
export const reportStanding = ({
  download,
  resultEntityId,
  status,
}: Pick<ReportExport, "download" | "resultEntityId" | "status">) => {
  switch (status) {
    case "queued":
    case "running":
      return "preparing" as const;
    case "failed":
      return "failed" as const;
    case "completed":
      if (typeof resultEntityId === "string") {
        return "saved" as const;
      }
      return download ? ("downloadable" as const) : ("gone" as const);
    default:
      status satisfies never;
      return panic("Unknown report export status");
  }
};
