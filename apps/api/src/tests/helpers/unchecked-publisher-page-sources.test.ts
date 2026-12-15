import { expect, test } from "bun:test";

import { inspectPublisherModule } from "./unchecked-publisher-page-sources";

// Every reported offset (UTF-16, first token without leading trivia) is
// pinned: the census compares call positions to order reads and checks.
const FIXTURE = `// Fixture: "čeština" and an emoji 😀 shift UTF-8 bytes away from UTF-16 offsets.
import { readPublisherTextPage as readChecked, readBodyText } from "../lib/publisher-page";
import * as page from "./publisher-page";

const fetchListing = async (url: string) => {
  const response = await fetch(url);
  if (response.body === null) {
    return undefined;
  }
  const text = await response.text();
  return readChecked(response, text);
};

export async function fetchDecision(url: string) {
  const response = await fetch(url);
  if (response.ok) {
    return await response["json"]();
  } else {
    const raw = await readBodyText(response);
    return page.validatePublisherPage(response, raw);
  }
}

class Reader {
  async read(response: Response) {
    const chunks: Uint8Array[] = [];
    for await (const chunk of response.body) {
      chunks.push(chunk);
    }
    if (chunks.length === 0) {
      return null;
    }
    return page.readPublisherBytesPage(response, chunks);
  }
}

export const handlers = {
  listing: (archive: Archive) =>
    Promise.all(archive.entries().map(async (entry) => [await entry.bytes()])),
  sliced: (file: Blob) => file.slice(0, 10).arrayBuffer(),
  streamed: (bytes: Uint8Array) => new Blob([bytes]).stream().pipeThrough(gunzip()),
};
`;

test("reports every call, read and exit at its exact position", () => {
  expect(inspectPublisherModule("fixture.ts", FIXTURE)).toEqual({
    calls: [
      {
        scope: "fetchListing/response",
        functionScope: "fetchListing",
        callee: "fetch",
        start: 288,
        end: 298,
        directlyReturned: false,
        branches: [],
      },
      {
        scope: "fetchListing/text",
        functionScope: "fetchListing",
        callee: "response.text",
        start: 379,
        end: 394,
        directlyReturned: false,
        branches: [],
      },
      {
        scope: "fetchListing",
        functionScope: "fetchListing",
        callee: "readChecked",
        start: 405,
        end: 432,
        directlyReturned: true,
        branches: [],
      },
      {
        scope: "fetchDecision/response",
        functionScope: "fetchDecision",
        callee: "fetch",
        start: 514,
        end: 524,
        directlyReturned: false,
        branches: [],
      },
      {
        scope: "fetchDecision",
        functionScope: "fetchDecision",
        callee: 'response["json"]',
        start: 564,
        end: 582,
        directlyReturned: true,
        branches: [{ condition: 528, consequent: true }],
      },
      {
        scope: "fetchDecision/raw",
        functionScope: "fetchDecision",
        callee: "readBodyText",
        start: 617,
        end: 639,
        directlyReturned: false,
        branches: [{ condition: 528, consequent: false }],
      },
      {
        scope: "fetchDecision",
        functionScope: "fetchDecision",
        callee: "page.validatePublisherPage",
        start: 652,
        end: 693,
        directlyReturned: true,
        branches: [{ condition: 528, consequent: false }],
      },
      {
        scope: "read",
        functionScope: "read",
        callee: "chunks.push",
        start: 842,
        end: 860,
        directlyReturned: false,
        branches: [],
      },
      {
        scope: "read",
        functionScope: "read",
        callee: "page.readPublisherBytesPage",
        start: 935,
        end: 980,
        directlyReturned: true,
        branches: [],
      },
      {
        scope: "handlers/listing",
        functionScope: "",
        callee: "Promise.all",
        start: 1052,
        end: 1126,
        directlyReturned: false,
        branches: [],
      },
      {
        scope: "handlers/listing",
        functionScope: "",
        callee: "archive.entries().map",
        start: 1064,
        end: 1125,
        directlyReturned: false,
        branches: [],
      },
      {
        scope: "handlers/listing",
        functionScope: "",
        callee: "archive.entries",
        start: 1064,
        end: 1081,
        directlyReturned: false,
        branches: [],
      },
      {
        scope: "handlers/listing",
        functionScope: "",
        callee: "entry.bytes",
        start: 1110,
        end: 1123,
        directlyReturned: false,
        branches: [],
      },
      {
        scope: "handlers/sliced",
        functionScope: "",
        callee: "file.slice(0, 10).arrayBuffer",
        start: 1154,
        end: 1185,
        directlyReturned: false,
        branches: [],
      },
      {
        scope: "handlers/sliced",
        functionScope: "",
        callee: "file.slice",
        start: 1154,
        end: 1171,
        directlyReturned: false,
        branches: [],
      },
      {
        scope: "handlers/streamed",
        functionScope: "",
        callee: "new Blob([bytes]).stream().pipeThrough",
        start: 1222,
        end: 1270,
        directlyReturned: false,
        branches: [],
      },
      {
        scope: "handlers/streamed",
        functionScope: "",
        callee: "new Blob([bytes]).stream",
        start: 1222,
        end: 1248,
        directlyReturned: false,
        branches: [],
      },
      {
        scope: "handlers/streamed",
        functionScope: "",
        callee: "gunzip",
        start: 1261,
        end: 1269,
        directlyReturned: false,
        branches: [],
      },
    ],
    ownerScopes: ["fetchDecision", "fetchListing", "read"],
    ownerFunctions: ["fetchListing", "fetchDecision", "read"],
    ownerCalls: [
      {
        scope: "fetchListing",
        functionScope: "fetchListing",
        callee: "readChecked",
        start: 405,
        end: 432,
        directlyReturned: true,
        branches: [],
      },
      {
        scope: "fetchDecision",
        functionScope: "fetchDecision",
        callee: "page.validatePublisherPage",
        start: 652,
        end: 693,
        directlyReturned: true,
        branches: [{ condition: 528, consequent: false }],
      },
      {
        scope: "read",
        functionScope: "read",
        callee: "page.readPublisherBytesPage",
        start: 935,
        end: 980,
        directlyReturned: true,
        branches: [],
      },
    ],
    rawReads: [
      {
        scope: "fetchListing/text",
        functionScope: "fetchListing",
        callee: "response.text",
        start: 379,
        end: 394,
        directlyReturned: false,
        branches: [],
      },
      {
        scope: "fetchDecision",
        functionScope: "fetchDecision",
        callee: 'response["json"]',
        start: 564,
        end: 582,
        directlyReturned: true,
        branches: [{ condition: 528, consequent: true }],
      },
      {
        scope: "fetchDecision/raw",
        functionScope: "fetchDecision",
        callee: "readBodyText",
        start: 617,
        end: 639,
        directlyReturned: false,
        branches: [{ condition: 528, consequent: false }],
      },
      {
        scope: "read",
        functionScope: "read",
        callee: "response.body",
        start: 793,
        end: 867,
        directlyReturned: false,
        branches: [],
      },
    ],
    emptyBodyExits: [
      { functionScope: "fetchListing", start: 302, bodyWasNull: true },
      { functionScope: "read", start: 872, bodyWasNull: false },
    ],
  });
});
