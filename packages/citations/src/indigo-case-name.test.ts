import { expect, test } from "bun:test";

import { abbreviatedCaseName } from "./indigo-case-name";

test.each([
  // The guide's own examples (R11.3.1, R11.3.2, R12.1, R12.3.1).
  [
    "Continental Paper Bag Company v. Eastern Paper Bag Company",
    "Cont’l Paper Bag Co. v. E. Paper Bag Co.",
  ],
  [
    "Church of Scientology of California v. Blackman",
    "Church of Scientology of Cal. v. Blackman",
  ],
  [
    "South Dakota v. Fifteen Impounded Cats",
    "South Dakota v. Fifteen Impounded Cats",
  ],
  ["Mattel, Inc. v. MGA Entertainment, Inc.", "Mattel, Inc. v. MGA Ent., Inc."],
  [
    "Water & Energy Systems Technology, Inc. v. Keil",
    "Water & Energy Sys. Tech., Inc. v. Keil",
  ],
  // T11: plurals, "and", phrases; R11.5.13.
  ["Loper Bright Enterprises v. Raimondo", "Loper Bright Enters. v. Raimondo"],
  ["Commissioner v. Glenshaw Glass Co.", "Comm’r v. Glenshaw Glass Co."],
  ["Google LLC v. Oracle America, Inc.", "Google LLC v. Oracle Am., Inc."],
  [
    "United States Steel Corporation v. United States",
    "U.S. Steel Corp. v. United States",
  ],
  ["Smith and Wesson Company v. Law School", "Smith & Wesson Co. v. Law Sch."],
  // A party of one word is a name; so is a part of a hyphenated one.
  ["West v. Law", "West v. Law"],
  ["In re Justice", "In re Justice"],
  ["Georgia-Pacific Company v. Texas", "Georgia-Pacific Co. v. Texas"],
])("%s", (name, expected) => {
  expect(abbreviatedCaseName(name)).toBe(expected);
  expect(abbreviatedCaseName(expected)).toBe(expected);
});
