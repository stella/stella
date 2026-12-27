import { expect, test } from "bun:test";

import { createSubmitFingerprint } from "./idempotent-submit-fingerprint";
import { readSubmittedFiles, submittedFileToken } from "./submitted-files";

const fingerprint = createSubmitFingerprint(submittedFileToken);

const fingerprintOf = async (body: unknown) => {
  await readSubmittedFiles(body);
  return fingerprint(body);
};

const contract = (content = "first", name = "contract.docx", type = "a/b") =>
  new File([content], name, { type });

test("a file picked again is the same submission, whatever the key order", async () => {
  const original = await fingerprintOf({ name: "Matter", file: contract() });
  expect(await fingerprintOf({ file: contract(), name: "Matter" })).toBe(
    original,
  );
});

test.each([
  ["content of the same size", contract("other")],
  ["name", contract("first", "lease.docx")],
  ["type", contract("first", "contract.docx", "a/c")],
])("a file with another %s is another submission", async (_, file) => {
  const original = await fingerprintOf({ file: contract() });
  expect(await fingerprintOf({ file })).not.toBe(original);
});

test("one file is read once for all its submissions", async () => {
  let reads = 0;
  class CountedFile extends File {
    override slice(...range: Parameters<File["slice"]>) {
      reads += 1;
      return super.slice(...range);
    }
  }
  const file = new CountedFile(["first"], "contract.docx");
  await Promise.all([
    readSubmittedFiles({ file }),
    readSubmittedFiles({ nested: [{ file }] }),
  ]);
  expect(reads).toBe(1);
  expect(readSubmittedFiles({ file })).toBeUndefined();
});

test("a file that cannot be read keeps a token of its own", async () => {
  class LostFile extends File {
    override slice(): Blob {
      throw new DOMException("The file is gone", "NotReadableError");
    }
  }
  const lost = new LostFile(["first"], "contract.docx");
  const another = new LostFile(["first"], "contract.docx");
  const original = await fingerprintOf({ file: lost });
  expect(await fingerprintOf({ file: lost })).toBe(original);
  expect(await fingerprintOf({ file: another })).not.toBe(original);
});
