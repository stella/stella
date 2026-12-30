import type { DownloadReport } from "@/lib/files/inspect-word-download";

type Places = Extract<DownloadReport, { status: "checked" }>["changes"];

export const findingPlaces = (
  kind: "changes" | "comments" | "hidden",
  places: Places,
) =>
  kind === "hidden" || places.some((place) => place !== "body") ? places : [];
