import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";

export type NamedEditionSummary = {
  id: string;
  editionLabel: string | null;
  publicationYear: number | null;
  createdAt: Date | string;
};

type EditionNamesOptions = {
  editions: readonly NamedEditionSummary[];
  notStated: string;
  formatDate: (
    date: Date,
    options: typeof MEDIUM_DATE_SHORT_TIME_FORMAT,
  ) => string;
};

/**
 * The name each of a work's editions is chosen by. One without a label is
 * told by its year or, where no year tells it apart, by when it was imported.
 */
export const libraryEditionNames = ({
  editions,
  notStated,
  formatDate,
}: EditionNamesOptions): { id: string; name: string }[] => {
  const unlabeledYears = editions
    .filter(({ editionLabel }) => editionLabel === null)
    .map(({ publicationYear }) => publicationYear);
  return editions.map(({ id, editionLabel, publicationYear, createdAt }) => {
    if (editionLabel !== null) {
      return { id, name: editionLabel };
    }
    const isYearTelling =
      publicationYear !== null &&
      unlabeledYears.filter((year) => year === publicationYear).length === 1;
    const detail = isYearTelling
      ? String(publicationYear)
      : formatDate(new Date(createdAt), MEDIUM_DATE_SHORT_TIME_FORMAT);
    return { id, name: `${notStated} (${detail})` };
  });
};
