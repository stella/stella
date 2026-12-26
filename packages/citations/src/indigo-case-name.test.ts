import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { abbreviatedCaseName, laterCaseName } from "./indigo-case-name";
import { truncatedCaseName } from "./indigo-case-truncation";

describe("R11.3: words and places in a citation", () => {
  test.each([
    // The guide's own examples. Where one leaves a word of T11 in full
    // ("Teachers, Local 231"), the table wins.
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
    [
      "Smith v. Detroit Federation of Teachers, Local 231",
      "Smith v. Detroit Fed’n of Tchrs., Loc. 231",
    ],
    [
      "Mattel, Inc. v. MGA Entertainment, Inc.",
      "Mattel, Inc. v. MGA Ent., Inc.",
    ],
    [
      "Water & Energy Systems Technology, Inc. v. Keil",
      "Water & Energy Sys. Tech., Inc. v. Keil",
    ],
    [
      "Frigaliment Importing Co. v. B.N.S. International Sales Corp.",
      "Frigaliment Importing Co. v. B.N.S. Int’l Sales Corp.",
    ],
    ["Commissioner v. Glenshaw Glass Co.", "Comm’r v. Glenshaw Glass Co."],
    ["Google LLC v. Oracle America, Inc.", "Google LLC v. Oracle Am., Inc."],
    // T11: plurals, "and", phrases.
    [
      "Loper Bright Enterprises v. Raimondo",
      "Loper Bright Enters. v. Raimondo",
    ],
    [
      "United States Steel Corporation v. United States of America",
      "U.S. Steel Corp. v. United States",
    ],
    [
      "Smith and Wesson Company v. Law School",
      "Smith & Wesson Co. v. Law Sch.",
    ],
    // A party of one word is a name; so is a part of a hyphenated one.
    ["West v. Law", "West v. Law"],
    ["In re Justice", "In re Justice"],
    ["Georgia-Pacific Company v. Texas", "Georgia-Pacific Co. v. Texas"],
    // R11.3.2 and R11.5.10: a municipality that is the party, and a body of it.
    ["Penn Central v. City of New York", "Penn Central v. City of New York"],
    ["Smith v. Town of North Hempstead", "Smith v. Town of North Hempstead"],
    [
      "Smith v. City of New York Police Department",
      "Smith v. City of New York Police Dep’t",
    ],
    [
      "City of Industry v. City of Industry Planning Commission",
      "City of Industry v. City of Industry Plan. Comm’n",
    ],
    // Nothing says that these are institutions, so they stand as stored.
    ["George Washington v. Jude Law", "George Washington v. Jude Law"],
    [
      "Virginia Woolf v. Secretary of State",
      "Virginia Woolf v. Secretary of State",
    ],
    ["Bank of Boston v. Bank of France", "Bank of Bos. v. Bank of Fr."],
  ])("%s", (name, expected) => {
    expect(abbreviatedCaseName(name, null)).toBe(expected);
    expect(abbreviatedCaseName(expected, null)).toBe(expected);
  });
});

describe("R11.5: truncation in all contexts", () => {
  test.each([
    // "Incorrect" or full form, the guide's "correct" one, the court's state.
    [
      "Zurich American Insurance Co. et al. v. Nokia, Inc.",
      "Zurich American Insurance Co. v. Nokia, Inc.",
      null,
    ],
    ["A.H. Robins Co., Inc. v. Piccinin", "A.H. Robins Co. v. Piccinin", null],
    [
      "State on behalf of Plain Dealer v. Ohio Department of Insurance",
      "State ex rel. Plain Dealer v. Ohio Department of Insurance",
      null,
    ],
    [
      "In the Matter of National Football League Players’ Concussion Injury Litigation",
      "In re National Football League Players’ Concussion Injury Litigation",
      null,
    ],
    [
      "U.S. v. Ninety Five Barrels, More or Less",
      "United States v. Ninety Five Barrels, More or Less",
      null,
    ],
    [
      "United States of America v. Ninety Five Barrels, More or Less",
      "United States v. Ninety Five Barrels, More or Less",
      null,
    ],
    [
      "International Shoe v. State of Washington",
      "International Shoe v. Washington",
      null,
    ],
    ["Commonwealth of Pa. v. Miller", "Commonwealth v. Miller", "Pa."],
    [
      "Matter of Village of Chestnut Ridge v. Town of Ramapo",
      "Matter of Chestnut Ridge v. Town of Ramapo",
      null,
    ],
    [
      "California Board of Commerce v. City of Sacramento, California",
      "California Board of Commerce v. City of Sacramento",
      null,
    ],
    [
      "International Society for Krishna Consciousness of California, Inc. v. The City of Los Angeles",
      "International Society for Krishna Consciousness of California, Inc. v. City of Los Angeles",
      null,
    ],
    [
      "Plainfield-Union Water Co. v. Commissioner of Internal Revenue",
      "Plainfield-Union Water Co. v. Commissioner",
      null,
    ],
    [
      "Red Lion Broadcasting Co. v. Federal Communications Commission",
      "Red Lion Broadcasting Co. v. FCC",
      null,
    ],
    [
      "Curtis James Jackson III, p/k/a 50 Cent v. Lastonia Leviston",
      "Curtis James Jackson III v. Lastonia Leviston",
      null,
    ],
    // The rest of the rules' words, beyond their examples.
    ["People of the State of California v. Lucas", "People v. Lucas", "Cal."],
    ["People of the State of California v. Lucas", "California v. Lucas", null],
    ["State of Ohio ex rel. Doe v. Roe", "State ex rel. Doe v. Roe", "Ohio"],
    ["The Queen v. Dudley", "The Queen v. Dudley", null],
    [
      "The Boeing Company v. The State of Texas",
      "Boeing Company v. Texas",
      null,
    ],
  ])("%s", (name, expected, courtOf) => {
    expect(truncatedCaseName(name, courtOf)).toBe(expected);
    expect(truncatedCaseName(expected, courtOf)).toBe(expected);
  });

  test.each([
    "Van Leeuwen v. Souto de Moura",
    "James T. Kirk & Assocs. v. Luke S.",
    "Smith v. Jones",
    "Xu Lanting v. Wong",
    "James T. Kirk & Assocs. v. Klingon Corp.",
    "Luke S. v. Leia S.",
    "Red Lion Broadcasting Co. v. FCC",
    "FBI v. Abramson",
    "Jackson v. Leviston",
    "Farmers Cooperative Co. v. Ernst & Young, Inc. (In re Big Sky Farms Inc.)",
    "Commonwealth v. Miller",
    "C & A Carbone v. Town of Clarkston",
    "Republic of Korea v. Ahn",
    "Florida Beach Advertising, LLC v. City of Treasure Island",
    "Chattanooga Restaurant Partnership, Inc. v. City of Chattanooga Beer Bd.",
    "Kolibash v. Committee on Legal Ethics of the W.Va. Bar",
    "Dam Things from Denmark v. Russ Berrie & Co.",
    "ACLU of N.D. v. Jones",
    "Stevenson v. Board of Trade",
    "In re the Snug Harbor",
    "The Railroad Commission Cases",
    "Union Pacific Railroad Co. v. Brotherhood of Locomotive Engineers",
    "Liriano v. Hobart Corp. (Liriano II)",
    "Jones v. U.S. District Court (Smith)",
    "Industrial Union Department, AFL-CIO v. American Petroleum Institute (The Benzene Case)",
  ])("the guide's correct form stands: %s", (name) => {
    expect(truncatedCaseName(name, null)).toBe(name);
  });
});

test.each([
  ["United States v. Carmel", null, "Carmel"],
  ["Washington v. Glucksberg", null, "Glucksberg"],
  ["State of Texas v. Johnson", null, "Johnson"],
  ["Home Depot v. Jackson", null, "Home Depot"],
  ["City of Boerne v. Flores", null, "Flores"],
  // A surname, although a city or a country bears it too.
  ["Houston v. Lack", null, "Houston"],
  ["England v. Sample", null, "England"],
])("R15.2.3: %s", (name, courtOf, expected) => {
  expect(laterCaseName(name, courtOf)).toBe(expected);
});

/** Words of T11 and T12 that people and towns are called, too. */
const PLAIN_WORDS = [
  "George",
  "Washington",
  "Jude",
  "Law",
  "Virginia",
  "Woolf",
  "Industry",
  "Justice",
  "West",
  "Church",
  "Service",
  "General",
  "New York",
  "England",
  "and",
] as const;

test("a party not marked as an institution is only truncated", async () => {
  const partyArb = fc
    .array(fc.constantFrom(...PLAIN_WORDS), { minLength: 1, maxLength: 4 })
    .map((words) => words.join(" "));
  await assertProperty(
    "a party not marked as an institution is only truncated",
    fc.property(partyArb, partyArb, (first, second) => {
      const name = `${first} v. ${second}`;
      expect(abbreviatedCaseName(name, null)).toBe(
        truncatedCaseName(name, null),
      );
    }),
  );
});
