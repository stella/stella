// HTTP/2 over TLS in front of the local web server, API and storage.
import { createWriteStream, existsSync, readFileSync } from "node:fs";
import { Agent, createServer, request as httpRequest } from "node:http";
import { createSecureServer } from "node:http2";

import { HELP, RECORDER, withScripts } from "./recorder.mjs";

const CONTROL_PORT = 3445;
const API_PORT = 3444;
const STORAGE_HOST = `127.0.0.1:${API_PORT}`;
// The servers keep the addresses of their example settings.
const ADDRESSES = [
  ["https://localhost:3443", "http://localhost:3000"],
  [`https://localhost:${API_PORT}`, "http://localhost:3001"],
  [`https://${STORAGE_HOST}`, "http://localhost:9000"],
];
const NOT_FORWARDED = new Set([
  "accept-encoding",
  "connection",
  "http2-settings",
  "keep-alive",
  "proxy-connection",
  "te",
  "transfer-encoding",
  "upgrade",
]);

const replaceAll = (text, from, to) => {
  let result = text;
  for (const pair of ADDRESSES) {
    result = result.replaceAll(pair[from], pair[to]);
  }
  return result;
};
const inward = (text) => replaceAll(text, 0, 1);
const outward = (text) => replaceAll(text, 1, 0);

const tls = {
  key: readFileSync(`${process.env.TLS_DIR}/key.pem`),
  cert: readFileSync(`${process.env.TLS_DIR}/cert.pem`),
  allowHTTP1: true,
};
// Ids and signed addresses stay out of the record.
const record = createWriteStream(process.env.PROXY_LOG, { flags: "a" });
const note = (text) =>
  record.write(`${new Date().toISOString().slice(11, 23)} ${text}\n`);
const agent = new Agent({ keepAlive: true });
const cuttable = new Set();
const unanswered = new Set();
let cut = false;
let webPort = 3000;
let recording = false;
let helping = false;
let leavesKeys = false;
let notes = [];
// The last answers of the API: method, path without ids, status.
const answers = [];
// Every call of an edit with the size of its body, and the bytes last saved.
const edits = [];
let saved = Buffer.alloc(0);
const answered = (request, status) => {
  const path = request.url
    .split("?")[0]
    .replaceAll(/[\da-f]{8}-[\da-f-]{27}/gu, "ID");
  answers.push(
    `${new Date().toISOString().slice(11, 23)} ${request.method} ${path} ${status}`,
  );
  if (answers.length > 60) {
    answers.shift();
  }
};

// The worker answers an exception like a file it refuses; this copy of it also
// tells which of the two it was. What it answers stays the same.
const withReason = (source) =>
  source.replace(
    /return await (\w+)\((\w+)\)\}catch\{return\{type:/u,
    (_found, run, data) =>
      `const answer=await ${run}(${data});tellReason({asked:${data}.command.type,bytes:${data}.bytes.byteLength,answer:answer.type});return answer}catch(caught){tellReason({asked:${data}.command.type,bytes:${data}.bytes.byteLength,caught:String(caught),stack:String(caught?.stack).slice(0,600)});return{type:`,
  ) +
  ';function tellReason(what){fetch("/safari-runner/note",{method:"POST",body:JSON.stringify({worker:what})}).catch(()=>{})}';

const forward = (door, ownPort) => (request, response) => {
  // A page at the web app's address, the only one the API signs people in from.
  if (door === "web" && request.url === "/safari-runner/open") {
    const page = existsSync(process.env.OPEN_PAGE)
      ? readFileSync(process.env.OPEN_PAGE, "utf8")
      : "<!doctype html><title>Empty</title>";
    // The page's first line names which of the app's headers it wants.
    const wanted = /^<!--headers ([^>]*)-->/u.exec(page)?.[1] ?? "";
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      ...(wanted.includes("isolation") && {
        "cross-origin-opener-policy": "same-origin",
        "cross-origin-embedder-policy": "credentialless",
      }),
      // The app's policy, but for the scripts, which are the page's own.
      ...(wanted.includes("policy") && {
        "content-security-policy":
          "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; frame-src 'self' blob:; media-src 'self' blob: data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
      }),
    });
    response.end(page.replace(/^<!--headers [^>]*-->/u, ""));
    return;
  }
  if (door === "web" && request.url === "/safari-runner/note") {
    const parts = [];
    request.on("data", (part) => parts.push(part));
    request.on("end", () => {
      notes.push(Buffer.concat(parts).toString("utf8"));
      response.writeHead(204);
      response.end();
    });
    return;
  }
  const kind = `${door} ${request.method} ${/\.\w+$/u.exec(request.url.split("?")[0])?.[0] ?? "page or call"}`;
  const asked = { kind, since: Date.now() };
  unanswered.add(asked);
  response.on("close", () => unanswered.delete(asked));
  const authority = request.headers[":authority"] ?? request.headers.host;
  const storage = authority === STORAGE_HOST;
  const port = storage ? 9000 : door === "web" ? webPort : ownPort;
  const name = storage ? "storage" : door;
  const headers = { host: `localhost:${port}` };
  for (const [key, value] of Object.entries(request.headers)) {
    if (key.startsWith(":") || key === "host" || NOT_FORWARDED.has(key)) {
      continue;
    }
    headers[key] =
      key === "origin" || key === "referer" ? inward(value) : value;
  }
  const isEdit =
    name === "api" &&
    request.method !== "OPTIONS" &&
    request.url.includes("desktop-edit-sessions");
  const sentParts = [];
  if (isEdit) {
    request.on("data", (part) => sentParts.push(part));
  }
  const back = httpRequest(
    {
      host: "localhost",
      port,
      method: request.method,
      path: request.url,
      headers,
      agent,
    },
    async (answer) => {
      note(
        `${name} HTTP/${request.httpVersion} ${request.method} ${answer.statusCode}`,
      );
      if (name === "api") {
        answered(request, answer.statusCode);
      }
      if (isEdit) {
        const sentBody = Buffer.concat(sentParts);
        const call = request.url.split("?")[0].split("/").at(-1);
        edits.push({
          at: Date.now(),
          call: `${request.method} ${call}`,
          status: answer.statusCode,
          size: sentBody.length,
          // The matter of an opened edit, and which edit the later calls mean.
          id: /[\da-f-]{36}/u.exec(request.url)?.[0],
        });
        if (call === "checkpoint") {
          saved = sentBody;
        }
      }
      const sent = {};
      for (const [key, value] of Object.entries(answer.headers)) {
        if (!NOT_FORWARDED.has(key)) {
          sent[key] = typeof value === "string" ? outward(value) : value;
        }
      }
      answer.on("error", () => response.destroy?.());
      if (!answer.headers["content-type"]?.includes("application/json")) {
        if (
          (recording || helping) &&
          answer.headers["content-type"]?.includes("text/html")
        ) {
          delete sent["content-length"];
          response.writeHead(answer.statusCode, sent);
          answer
            .pipe(
              withScripts(
                answer.headers["content-security-policy"],
                `${recording ? RECORDER : ""}${leavesKeys ? "window.safariRunnerLeavesKeys = true;" : ""}${helping ? HELP : ""}`,
              ),
            )
            .pipe(response);
          return;
        }
        if (helping && request.url.includes("/pdf-content-worker-")) {
          const source = Buffer.concat(await answer.toArray()).toString("utf8");
          const told = withReason(source);
          note(`worker tells its reason: ${told !== source}`);
          delete sent["content-length"];
          response.writeHead(answer.statusCode, sent);
          response.end(told);
          return;
        }
        response.writeHead(answer.statusCode, sent);
        response.flushHeaders?.();
        answer.pipe(response);
        return;
      }
      const body = Buffer.from(
        outward(Buffer.concat(await answer.toArray()).toString("utf8")),
      );
      if (isEdit && request.url.endsWith("/open")) {
        edits.at(-1).session = JSON.parse(body.toString("utf8")).sessionId;
      }
      if (answer.statusCode !== 204 && answer.statusCode !== 304) {
        sent["content-length"] = String(body.length);
      }
      response.writeHead(answer.statusCode, sent);
      response.end(body);
    },
  );
  back.on("error", (error) => {
    note(`${name} no answer ${error.code}`);
    if (name === "api") {
      answered(request, error.code);
    }
    if (!response.headersSent) {
      response.writeHead(502);
    }
    response.end();
  });
  request.pipe(back);
  response.on("close", () => back.destroy());
};

const serve = (door, listen, port) => {
  const server = createSecureServer(tls, forward(door, port));
  server.on("connection", (socket) => {
    if (door !== "api") {
      return;
    }
    if (cut) {
      socket.destroy();
      return;
    }
    cuttable.add(socket);
    socket.on("close", () => cuttable.delete(socket));
  });
  server.on("secureConnection", (socket) => {
    note(`${door} agreed protocol ${socket.alpnProtocol || "none"}`);
    socket.on("error", (error) => note(`${door} socket ${error.code}`));
  });
  server.on("sessionError", (error) => note(`${door} session ${error.code}`));
  server.on("tlsClientError", (error) => note(`${door} tls ${error.code}`));
  server.listen(listen);
};
serve("web", 3443, 3000);
serve("api", API_PORT, 3001);

// /cut closes the lines to the API and storage, /join lets them in again,
// /open tells what kinds of requests have no whole answer yet, /second and
// /candidate choose the web build behind the same address, /record puts the
// recorder into pages and /help also a white pixel, /help-leave-keys without
// pressing anything itself; /notes ends the recorder,
// not the help, and gives what it told; /answers gives the API's last answers;
// /seen gives what was told so far, /edits every call of an edit and /saved the
// bytes of the last save.
createServer((request, response) => {
  if (request.url === "/open") {
    const now = Date.now();
    response.end(
      [...unanswered]
        .map(({ kind, since }) => `${kind} ${now - since} ms`)
        .join("; "),
    );
    return;
  }
  if (request.url === "/edits") {
    response.end(JSON.stringify(edits));
    return;
  }
  if (request.url === "/saved") {
    response.end(saved);
    return;
  }
  if (request.url === "/answers") {
    response.end(answers.join("\n"));
    return;
  }
  if (["/record", "/help", "/help-leave-keys"].includes(request.url)) {
    recording = true;
    helping = request.url !== "/record";
    leavesKeys = request.url === "/help-leave-keys";
    notes = [];
    response.end("ok");
    return;
  }
  if (request.url === "/seen") {
    response.end(JSON.stringify(notes));
    return;
  }
  if (request.url === "/notes") {
    recording = false;
    response.end(JSON.stringify(notes));
    return;
  }
  if (request.url === "/second" || request.url === "/candidate") {
    webPort = request.url === "/second" ? 3010 : 3000;
    note(`control ${request.url}`);
    response.end("ok");
    return;
  }
  cut = request.url === "/cut";
  if (cut) {
    for (const socket of cuttable) {
      socket.destroy();
    }
  }
  note(`control ${request.url}`);
  response.end("ok");
}).listen(CONTROL_PORT, "127.0.0.1");
