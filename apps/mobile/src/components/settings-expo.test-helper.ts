import { mock } from "bun:test";

const unused = async () => await Promise.reject(new TypeError("unused"));
void mock.module("expo", () => ({ requireOptionalNativeModule: () => null }));
void mock.module("expo-constants", () => ({
  default: { expoConfig: { extra: { variant: "development" } } },
}));
void mock.module("expo-crypto", () => ({
  AESEncryptionKey: {},
  AESKeySize: {},
  AESSealedData: {},
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  aesDecryptAsync: unused,
  aesEncryptAsync: unused,
  digest: unused,
  digestStringAsync: async (_algorithm: string, content: string) =>
    await Promise.resolve(content),
  getRandomBytes: (size: number) => new Uint8Array(size),
  randomUUID: () => crypto.randomUUID(),
}));
/** A device that keeps no file yet. */
class NoEntry {
  readonly exists = false;
  create() {
    return undefined;
  }
  list() {
    return [];
  }
  write() {
    return undefined;
  }
}
void mock.module("expo-file-system", () => ({
  Directory: NoEntry,
  File: NoEntry,
  Paths: { document: "document" },
}));
void mock.module("expo-linking", () => ({
  createURL: (path: string) => `stella://${path}`,
}));
void mock.module("expo-notifications", () => ({
  setNotificationHandler: () => undefined,
}));
void mock.module("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  deleteItemAsync: async () => await Promise.resolve(undefined),
  getItemAsync: async () => await Promise.resolve(null),
  setItemAsync: async () => await Promise.resolve(undefined),
}));
void mock.module("expo-web-browser", () => ({
  openAuthSessionAsync: async () => await Promise.resolve({ type: "cancel" }),
}));
void mock.module("expo/fetch", () => ({ fetch: unused }));
