/**
 * Score-based keyset cursor for full-text search pagination.
 * Encodes a (score, id) tuple as base64url; used by both entity
 * search and case law search.
 */
export const decodeCursor = (
  cursor: string,
): { score: number; id: string } | null => {
  const decoded = Buffer.from(cursor, "base64").toString();
  const separatorIndex = decoded.indexOf(":");
  if (separatorIndex === -1) {
    return null;
  }

  const scoreStr = decoded.slice(0, separatorIndex);
  const id = decoded.slice(separatorIndex + 1);
  const score = Number(scoreStr);
  if (!Number.isFinite(score) || !id) {
    return null;
  }

  return { score, id };
};

export const encodeCursor = (score: number, id: string): string =>
  Buffer.from(`${score}:${id}`).toBase64({
    alphabet: "base64url",
    omitPadding: true,
  });
