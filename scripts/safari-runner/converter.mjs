// Stands in for the service that makes a PDF of a Word file, which this Mac
// cannot run: it answers every file with the same 35 pages.
import { createServer } from "node:http";

import { textPdf } from "../../apps/web/e2e/helpers/pdf";

const PAGES = 35;
const pdf = textPdf(
  Array.from({ length: PAGES }, (_, index) => [
    `Article ${index + 1}, page ${index + 1} of ${PAGES}`,
  ]),
);
createServer((request, response) => {
  if (request.method !== "POST") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"status":"up"}');
    return;
  }
  request.resume();
  request.on("end", () => {
    response.writeHead(200, { "content-type": "application/pdf" });
    response.end(pdf);
  });
}).listen(3003);
