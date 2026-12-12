// expect-error-fixture
export const fixture = String.raw`
import { encodeStateAsUpdate } from "yjs";

// expect-error: no-redundant-base64-copy/no-redundant-base64-copy
Buffer.from(new Uint8Array(32)).toBase64();

// expect-error: no-redundant-base64-copy/no-redundant-base64-copy
Buffer.from(encodeStateAsUpdate(doc)).toBase64();

// expect-error: no-redundant-base64-copy/no-redundant-base64-copy
Buffer.from(new Uint8Array(32)).toString("base64");

// expect-error: no-redundant-base64-copy/no-redundant-base64-copy
Buffer.from(new Uint8Array(32)).toHex();

// expect-error: no-redundant-base64-copy/no-redundant-base64-copy
Buffer.from(new Uint8Array(32)).toString("hex");

// expect-clean: no-redundant-base64-copy/no-redundant-base64-copy
Buffer.from("text").toBase64();

// expect-clean: no-redundant-base64-copy/no-redundant-base64-copy
Buffer.from(hex, "hex").toBase64();

// expect-clean: no-redundant-base64-copy/no-redundant-base64-copy
new Uint8Array(32).toBase64();
`;
