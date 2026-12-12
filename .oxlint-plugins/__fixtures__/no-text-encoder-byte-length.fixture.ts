// expect-error-fixture
export const fixture = String.raw`
// expect-error: no-text-encoder-byte-length/no-text-encoder-byte-length
new TextEncoder().encode("český").byteLength;

// expect-error: no-text-encoder-byte-length/no-text-encoder-byte-length
((text: string) => new TextEncoder().encode(text).byteLength)("abc");

// expect-error: no-text-encoder-byte-length/no-text-encoder-byte-length
((value: string | undefined) => new TextEncoder().encode(value).byteLength)(undefined);

// expect-clean: no-text-encoder-byte-length/no-text-encoder-byte-length
Buffer.byteLength("český");

// expect-clean: no-text-encoder-byte-length/no-text-encoder-byte-length
new TextEncoder().encode().byteLength;

// expect-clean: no-text-encoder-byte-length/no-text-encoder-byte-length
const bytes = new TextEncoder().encode("keep");
void bytes.byteLength;
`;
