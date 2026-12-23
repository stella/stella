/** The id a file has by its place among the files of a book. */
export const logicalPartIdAt = (ordinal: number) =>
  `part-${String(ordinal + 1).padStart(3, "0")}`;
