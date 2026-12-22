/** One-based LF line at a UTF-16 source offset, including in pre-install guards. */
export const sourceLineNumber = (source: string, offset: number): number => {
  let line = 1;
  for (let lf = source.indexOf("\n"); lf !== -1 && lf < offset;) {
    line += 1;
    lf = source.indexOf("\n", lf + 1);
  }
  return line;
};
