import { Result, TaggedError } from "better-result";
import { Resolver } from "node:dns/promises";

import {
  createLocalMailVerifier,
  createMailDnsResolver,
  createOriginalSignatureVerifier,
} from "@/api/lib/email/inbound/authentication";
import { parseInboundDevInput } from "@/api/lib/email/inbound/dev-input";
import { INBOUND_MAIL_LIMITS } from "@/api/lib/email/inbound/limits";
import { defaultSseBroadcastPublisher } from "@/api/lib/sse-broadcast";
import { isLocalDevOpen } from "@/api/runtime-mode";

const USAGE = `Development inbound ingest (NODE_ENV=development STELLA_LOCAL_DEV=1):
  bun scripts/ingest-mail.ts --file message.eml --mail-from member@example.test \\
    --rcpt-to TOKEN@inbound.example.test --remote-ip 192.0.2.1 --helo smtp.example.test \\
    --inbound-domain inbound.example.test --virus-verdict pass

Repeat --rcpt-to for multiple envelope recipients. Authentication is verified
locally against DNS and the supplied SMTP peer. Supply the actual trusted virus
scanner verdict (pass, fail, unavailable). No message header is trusted as a verdict.
--dns-server 127.0.0.1:PORT asks a DNS server on this machine instead.
`;

class InboundDevRunError extends TaggedError("InboundDevRunError")<{
  message: string;
}> {}

const run = async () => {
  if (process.argv.includes("--help")) {
    process.stdout.write(USAGE);
    return;
  }
  if (!isLocalDevOpen()) {
    throw new InboundDevRunError({
      message:
        "Inbound development ingest requires local development access: NODE_ENV=development with STELLA_LOCAL_DEV=1",
    });
  }
  const input = parseInboundDevInput(process.argv.slice(2));
  if (input.isErr()) {
    throw input.error;
  }
  const file = Bun.file(input.value.file);
  if (file.size > INBOUND_MAIL_LIMITS.rawBytes) {
    throw new InboundDevRunError({
      message: "Inbound message exceeds the size limit",
    });
  }
  const raw = new Uint8Array(await file.arrayBuffer());
  const { dnsServer } = input.value;
  const createResolver = () => {
    if (dnsServer === undefined) {
      return createMailDnsResolver();
    }
    const resolver = new Resolver({
      timeout: INBOUND_MAIL_LIMITS.dnsTimeoutMs,
      tries: 1,
    });
    resolver.setServers([dnsServer]);
    return createMailDnsResolver(resolver);
  };
  const { receiveInboundMail } =
    await import("@/api/lib/email/inbound/runtime");
  const result = await receiveInboundMail({
    raw,
    envelope: input.value.envelope,
    inboundDomain: input.value.inboundDomain,
    scan: input.value.scan,
    verify: createLocalMailVerifier(createResolver),
    verifyOriginal: createOriginalSignatureVerifier(createResolver),
    receivedAt: new Date().toISOString(),
  });
  if (result.isErr()) {
    throw result.error;
  }
  process.stdout.write(`${JSON.stringify(result.value)}\n`);
};

const result = await Result.tryPromise({
  try: run,
  catch: (cause) => cause,
});
if (result.isErr()) {
  // Do not print parser, database or transport errors containing message data.
  process.stderr.write(
    "Inbound ingest did not complete. Retain the source and retry. Use --help for arguments.\n",
  );
}
// Open views hear about the message from another process, so let that leave.
await defaultSseBroadcastPublisher.settled();
// Open database and queue connections would keep the process alive.
process.exit(result.isErr() ? 1 : 0);
