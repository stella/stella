import { expect, test } from "bun:test";
import { createCipheriv } from "node:crypto";

import { openPinSnapshot } from "@stll/api-contract/pin-sync";

import { decryptPins } from "../src/clipboard/open-pins";

const owner = { userId: "member", organizationId: "firm" };
const pins = [{ name: "Čísla", pins: ["§ 12", "第二"] }];

test("desktop opens only the selected groups sealed for the linked member", async () => {
  const key = Buffer.alloc(32, 31);
  const nonce = Buffer.alloc(12, 72);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(
    Buffer.from(
      JSON.stringify(["stella-pins-v2", owner.userId, owner.organizationId]),
    ),
  );
  const ciphertext = Buffer.concat([
    nonce,
    cipher.update(JSON.stringify(pins)),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64");
  const code = key.toString("hex");
  const envelope = { ...owner, ciphertext };
  const open = async (response: unknown, candidate = code) =>
    await openPinSnapshot({
      code: candidate,
      owner,
      response,
      decrypt: decryptPins,
    });
  expect(await open({ envelope }, code.toUpperCase())).toEqual({
    type: "open",
    groups: pins,
  });
  expect(await open({ envelope: null })).toEqual({ type: "unavailable" });
  expect(await open({ envelope }, "00".repeat(32))).toEqual({ type: "failed" });
  for (const change of [
    { userId: "other" },
    { organizationId: "other" },
    { ciphertext: ciphertext.slice(4) },
    { extra: true },
  ]) {
    expect(await open({ envelope: { ...envelope, ...change } })).toEqual({
      type: "failed",
    });
  }
});
