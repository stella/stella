// Test fixture: a worker that goes on when asked to stop. It writes its process
// id to the file it is given, then 2 KiB of output.
process.on("SIGTERM", () => undefined);
await Bun.write(process.argv[2] ?? "", String(process.pid));
process.stdout.write("x".repeat(2048));
await Bun.sleep(600_000);
