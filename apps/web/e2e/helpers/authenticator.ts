import { panic } from "better-result";
import { createHmac } from "node:crypto";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const PERIOD_MS = 30_000;
const CODE_LENGTH = 6;

const decodeBase32 = (text: string) => {
  let bits = "";
  for (const character of text.replaceAll(/[\s=]/gu, "").toUpperCase()) {
    const value = BASE32.indexOf(character);
    if (value === -1) {
      return panic("A setup key holds only base32 characters");
    }
    bits += value.toString(2).padStart(5, "0");
  }
  const bytes = bits.match(/.{8}/gu) ?? [];
  return Buffer.from(bytes.map((byte) => Number.parseInt(byte, 2)));
};

/** The code of RFC 6238 for one 30 second period: SHA-1, six digits. */
const codeOfPeriod = (key: Buffer, period: number) => {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(period));
  const digest = createHmac("sha1", key).update(counter).digest();
  const offset = digest.readUInt8(digest.length - 1) % 16;
  const value = digest.readUInt32BE(offset) % 2 ** 31;
  return String(value % 10 ** CODE_LENGTH).padStart(CODE_LENGTH, "0");
};

/** An authenticator app holding the setup key a person typed into it. */
export const createAuthenticator = (setupKey: string) => {
  const key = decodeBase32(setupKey);
  const currentPeriod = () => Math.floor(Date.now() / PERIOD_MS);
  return {
    code: () => codeOfPeriod(key, currentPeriod()),
    /** A code of no period near now, so no clock difference makes it right. */
    wrongCode: () => {
      const near = new Set(
        [-2, -1, 0, 1, 2].map((step) =>
          codeOfPeriod(key, currentPeriod() + step),
        ),
      );
      return (
        ["000000", "111111", "222222", "333333", "444444", "555555"].find(
          (code) => !near.has(code),
        ) ?? panic("Six codes cannot all be among five")
      );
    },
  };
};
