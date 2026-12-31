/** Hide a familiar suffix only when the file still has a visible name. */
export const tableFileStem = (fileName: string): string => {
  const stem = fileName.replace(/\.[a-z0-9]{2,5}$/iu, "");
  return stem.trim() ? stem : fileName;
};
