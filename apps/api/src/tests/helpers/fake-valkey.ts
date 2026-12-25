/**
 * A queue store on a local port, for tests that need the real client to have
 * something to talk to. It answers the handshake and gives fixed replies; it
 * keeps no data and runs no script.
 */

type FakeValkeyOptions = {
  /** Replies by command name, in place of the fixed ones. Null: no reply. */
  replies?: Readonly<Record<string, string | null>>;
};

type FakeSocket = Bun.Socket<{ received: string }>;

const bulk = (text: string) => `$${Buffer.byteLength(text)}\r\n${text}\r\n`;

const REPLIES: Readonly<Record<string, string | null>> = {
  // A worker blocks on this until a job arrives, and none ever does.
  BZPOPMIN: null,
  EVAL: "*0\r\n",
  EVALSHA: "*0\r\n",
  GET: "_\r\n",
  HELLO: `%1\r\n${bulk("server")}${bulk("fake")}`,
  INFO: bulk("redis_version:7.4.0\r\nmaxmemory_policy:noeviction\r\n"),
};

/** Takes the complete commands off the front of what a socket has sent. */
const takeCommands = (received: string) => {
  const commands: string[][] = [];
  let rest = received;
  for (;;) {
    const header = /^\*(\d+)\r\n/u.exec(rest);
    if (header === null) {
      return { commands, rest };
    }
    const command: string[] = [];
    let at = header[0].length;
    for (let left = Number(header[1]); left > 0; left -= 1) {
      const length = /^\$(\d+)\r\n/u.exec(rest.slice(at, at + 16));
      const start = at + (length?.[0].length ?? 0);
      const end = start + Number(length?.[1]);
      if (length === null || rest.length < end + 2) {
        return { commands, rest };
      }
      command.push(rest.slice(start, end));
      at = end + 2;
    }
    commands.push(command);
    rest = rest.slice(at);
  }
};

export const startFakeValkey = ({ replies = {} }: FakeValkeyOptions = {}) => {
  const commands: string[][] = [];
  const open = new Set<FakeSocket>();
  let answering = true;
  let accepted = 0;
  let givenUp = 0;
  const listener = Bun.listen<{ received: string }>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open: (socket) => {
        socket.data = { received: "" };
        accepted += 1;
        open.add(socket);
      },
      close: (socket) => {
        // A socket `disconnect` closed has already left the set.
        if (open.delete(socket)) {
          givenUp += 1;
        }
      },
      data: (socket, data) => {
        if (!answering) {
          return;
        }
        // One character per byte, so the lengths on the wire apply.
        const taken = takeCommands(
          socket.data.received + data.toString("latin1"),
        );
        socket.data.received = taken.rest;
        for (const command of taken.commands) {
          commands.push(command);
          const name = command.at(0)?.toUpperCase() ?? "";
          const reply = { ...REPLIES, ...replies }[name];
          if (reply !== null) {
            socket.write(reply ?? "+OK\r\n");
          }
        }
      },
    },
  });
  return {
    url: `redis://127.0.0.1:${listener.port}`,
    /** Every command answered or deliberately left waiting, in order. */
    commands,
    /** Connections taken so far. */
    accepted: () => accepted,
    /** Connections the client closed. */
    givenUp: () => givenUp,
    /** While false, connections are taken and nothing is ever answered. */
    setAnswering: (value: boolean) => {
      answering = value;
    },
    /** Closes every open connection; new ones are still taken. */
    disconnect: () => {
      for (const socket of open) {
        open.delete(socket);
        socket.end();
      }
    },
    stop: () => {
      listener.stop(true);
    },
  };
};
