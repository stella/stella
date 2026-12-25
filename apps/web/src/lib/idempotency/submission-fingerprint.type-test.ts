import { expectTypeOf } from "bun:test";

import type { FileFree } from "@/lib/idempotency/submission-fingerprint";

type Plain = {
  name: string;
  day: Date;
  lines: { amount: number; note?: string | undefined }[];
};

expectTypeOf<Plain>().toExtend<FileFree<Plain>>();

// A key given at once never belongs to a body with a file in it.
type Upload = { file: File };
expectTypeOf<Upload>().not.toExtend<FileFree<Upload>>();
type Uploads = { nested: { files: readonly Blob[] } };
expectTypeOf<Uploads>().not.toExtend<FileFree<Uploads>>();
type Maybe = { file: File | null };
expectTypeOf<Maybe>().not.toExtend<FileFree<Maybe>>();
type Unknown = { value: unknown };
expectTypeOf<Unknown>().not.toExtend<FileFree<Unknown>>();
