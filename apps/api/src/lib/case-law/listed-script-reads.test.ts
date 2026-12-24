import { expect, test } from "bun:test";
import path from "node:path";

import { LISTED_SCRIPT_READS } from "@/api/lib/case-law/read-brake";

const API_ROOT = path.resolve(import.meta.dir, "../../..");
const LISTED_FOR = /listedFor:\s*"([^"]+)"/gu;

test("each script takes the read kind listed for itself, and each entry has its script", async () => {
  const taken = new Set<string>();
  const borrowed: string[] = [];
  for (const pattern of ["scripts/**/*.ts", "src/**/*.ts"]) {
    for await (const file of new Bun.Glob(pattern).scan(API_ROOT)) {
      if (file.endsWith(".test.ts")) {
        continue;
      }
      // db-await-in-loop: no database, one source file at a time
      const source = await Bun.file(path.join(API_ROOT, file)).text();
      for (const [, listed = ""] of source.matchAll(LISTED_FOR)) {
        taken.add(listed);
        if (listed !== file) {
          borrowed.push(`${file} takes the kind of ${listed}`);
        }
      }
    }
  }
  expect(borrowed).toEqual([]);
  expect([...taken].toSorted()).toEqual(
    Object.keys(LISTED_SCRIPT_READS).toSorted(),
  );
});
