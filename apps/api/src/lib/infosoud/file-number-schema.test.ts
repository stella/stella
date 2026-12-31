import { expect, test } from "bun:test";
import * as v from "valibot";

import { infoSoudFileNumberSchema } from "@/api/lib/infosoud/client";

const issueTypesOf = (value: string) =>
  v
    .safeParse(infoSoudFileNumberSchema, value)
    .issues?.map((issue) => issue.type);

test("a file number is refused for its length before its form is read", () => {
  expect(issueTypesOf("21 C 123/2024")).toBeUndefined();
  expect(issueTypesOf("21 C")).toEqual(["regex"]);
  expect(issueTypesOf(`21 C 123${" ".repeat(64)}`)).toEqual(["max_length"]);
});
