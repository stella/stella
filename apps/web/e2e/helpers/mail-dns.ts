import { panic } from "better-result";
import { createSocket } from "node:dgram";

const HEADER_BYTES = 12;
const TYPE_TXT = 16;
const CLASS_IN = 1;
const TTL_SECONDS = 0;
/** The question's name stands right after the header. */
const NAME_POINTER = Buffer.from([0xc0, HEADER_BYTES]);
const FLAGS_ANSWER = 0x84_00;
const FLAGS_NO_SUCH_NAME = 0x84_03;

const readQuestion = (query: Buffer) => {
  const labels: string[] = [];
  let at = HEADER_BYTES;
  for (;;) {
    const length = query.readUInt8(at);
    at += 1;
    if (length === 0) {
      break;
    }
    labels.push(query.toString("latin1", at, at + length));
    at += length;
  }
  return {
    name: labels.join(".").toLowerCase(),
    type: query.readUInt16BE(at),
    bytes: query.subarray(HEADER_BYTES, at + 4),
  };
};

const uint16 = (...values: number[]) => {
  const bytes = Buffer.alloc(values.length * 2);
  for (const [index, value] of values.entries()) {
    bytes.writeUInt16BE(value, index * 2);
  }
  return bytes;
};

const answer = (query: Buffer, records: ReadonlyMap<string, string>) => {
  const question = readQuestion(query);
  const known = records.get(question.name);
  const text = question.type === TYPE_TXT ? known : undefined;
  const flags = known === undefined ? FLAGS_NO_SUCH_NAME : FLAGS_ANSWER;
  const head = [
    query.subarray(0, 2),
    uint16(flags, 1, text === undefined ? 0 : 1, 0, 0),
    question.bytes,
  ];
  if (text === undefined) {
    return Buffer.concat(head);
  }
  const value = Buffer.from(text, "latin1");
  return Buffer.concat([
    ...head,
    NAME_POINTER,
    uint16(TYPE_TXT, CLASS_IN, 0, TTL_SECONDS, value.length + 1),
    // One string of a TXT record holds at most 255 bytes.
    Buffer.from([value.length]),
    value,
  ]);
};

/**
 * A DNS server on this machine with the records a mail domain publishes, so
 * the checks of a sender run against real answers and nothing leaves here.
 */
export const startMailDns = async (
  records: Readonly<Record<string, string>>,
) => {
  const known = new Map(Object.entries(records));
  const socket = createSocket("udp4");
  socket.on("message", (query, { address, port }) => {
    socket.send(answer(query, known), port, address);
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(0, "127.0.0.1", resolve);
  });
  const { address, port } = socket.address();
  if (address !== "127.0.0.1") {
    panic("The DNS server is not on this machine");
  }
  return {
    server: `${address}:${port}`,
    stop: async () =>
      await new Promise<void>((resolve) => {
        socket.close(resolve);
      }),
  };
};
