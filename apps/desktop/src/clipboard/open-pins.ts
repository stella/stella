import type { openPinSnapshot } from "@stll/api-contract/pin-sync";

// The code stays in the local Clips window. Only the sealed snapshot crosses IPC.
export const decryptPins: Parameters<
  typeof openPinSnapshot
>[0]["decrypt"] = async ({ code, ciphertext, additionalData }) => {
  const bytes = Uint8Array.from(atob(ciphertext), (c) => c.codePointAt(0) ?? 0);
  const keyBytes = new Uint8Array(32);
  for (let i = 0; i < keyBytes.length; i += 1) {
    keyBytes[i] = Number.parseInt(code.slice(i * 2, i * 2 + 2), 16);
  }
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, [
    "decrypt",
  ]);
  keyBytes.fill(0);
  const clear = new Uint8Array(
    await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: bytes.subarray(0, 12),
        additionalData: new TextEncoder().encode(additionalData),
      },
      key,
      bytes.subarray(12),
    ),
  );
  const json = new TextDecoder().decode(clear);
  clear.fill(0);
  return json;
};
