import {
  aesDecryptAsync,
  aesEncryptAsync,
  AESEncryptionKey,
  AESKeySize,
  AESSealedData,
  CryptoDigestAlgorithm,
  digestStringAsync,
} from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";

import { deviceAccountStore } from "@/native/account-store";
import { createChatDrafts } from "@/state/chat-drafts";

const digest = async (value: string) =>
  await digestStringAsync(CryptoDigestAlgorithm.SHA256, value);

const filesFor = async (owner: string) => {
  const name = `drafts.${await digest(owner)}`;
  return { name, folder: new Directory(Paths.document, name) };
};

// Only the per-grant key fits reliably in SecureStore. Bind each file to
// its exact destination and replace it only after sealing the whole draft.
const createDeviceDrafts = () =>
  createChatDrafts({
    read: async ({ owner, slot }) => {
      const { name, folder } = await filesFor(owner);
      const file = new File(folder, await digest(slot));
      if (!file.exists) {
        return "";
      }
      const stored = await deviceAccountStore.read(name);
      if (stored === null) {
        return { type: "key-unavailable" } as const;
      }
      const key = await AESEncryptionKey.import(stored, "base64");
      const sealed = AESSealedData.fromCombined(await file.bytes());
      const bytes = await aesDecryptAsync(sealed, key, {
        additionalData: new TextEncoder().encode(slot),
      });
      return new TextDecoder().decode(bytes);
    },
    write: async ({ owner, slot }, text) => {
      const { name, folder } = await filesFor(owner);
      const file = new File(folder, await digest(slot));
      if (text === "") {
        if (file.exists) {
          file.delete();
        }
        return;
      }
      const stored = await deviceAccountStore.read(name);
      const key =
        stored === null
          ? await AESEncryptionKey.generate(AESKeySize.AES256)
          : await AESEncryptionKey.import(stored, "base64");
      if (stored === null) {
        await deviceAccountStore.write(name, await key.encoded("base64"));
      }
      const encoder = new TextEncoder();
      const sealed = await aesEncryptAsync(encoder.encode(text), key, {
        additionalData: encoder.encode(slot),
      });
      folder.create({ idempotent: true });
      const next = new File(folder, "next");
      await next.write(await sealed.combined());
      next.moveSync(file, { overwrite: true });
    },
    forget: async (owner) => {
      const { name, folder } = await filesFor(owner);
      await deviceAccountStore.remove(name);
      if (folder.exists) {
        folder.delete();
      }
    },
  });

let drafts: ReturnType<typeof createDeviceDrafts> | undefined;
export const getChatDrafts = () => (drafts ??= createDeviceDrafts());
