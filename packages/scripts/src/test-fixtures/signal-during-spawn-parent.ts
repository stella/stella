// Receives SIGTERM after its detached child exists but before the spawn
// returns, then reports how that child ended.
import { attachTestProcessShutdown } from "../process-shutdown";

const owned = attachTestProcessShutdown({
  spawn: () => {
    const child = Bun.spawn(["sleep", "60"], {
      detached: true,
      stdout: "ignore",
      stderr: "ignore",
    });
    process.kill(process.pid, "SIGTERM");
    return { child };
  },
  termination: "group",
  onWarning: (message) => {
    process.stderr.write(`${message}\n`);
  },
});
await owned.child.exited;
console.log(`child ended by ${owned.child.signalCode ?? "a normal exit"}`);
owned.dispose();
process.exit(owned.exitCode() ?? 0);
