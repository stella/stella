import {
  delegatedReadScopes,
  type ReadOnlyGraphScope,
  type WriteGraphScope,
} from "@/api/lib/auth/microsoft365/capabilities";

// Compile-only: a write scope cannot enter the read path, and nothing but
// the allow-list can enter the write path.
export const readScopeProof = () => {
  // @ts-expect-error The write scope is not a read-only scope.
  const write: ReadOnlyGraphScope =
    "https://graph.microsoft.com/Files.ReadWrite.All";
  // @ts-expect-error The read path names read capabilities only.
  const scopes = delegatedReadScopes(["files.readwrite"]);
  const read: ReadOnlyGraphScope = "https://graph.microsoft.com/Files.Read.All";
  return { write, scopes, read };
};

export const writeScopeProof = () => {
  // @ts-expect-error Sending mail is outside the write allow-list.
  const send: WriteGraphScope = "https://graph.microsoft.com/Mail.Send";
  // @ts-expect-error So is writing sites.
  const sites: WriteGraphScope =
    "https://graph.microsoft.com/Sites.ReadWrite.All";
  const files: WriteGraphScope =
    "https://graph.microsoft.com/Files.ReadWrite.All";
  return { send, sites, files };
};
