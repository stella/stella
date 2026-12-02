// expect-error-fixture
export const fixture = String.raw`
// expect-error: test-timing/no-ci-fixture-delay
check("watched", { run: ["echo ready", "sleep 1"].join("\n") });

// expect-error: test-timing/no-ci-fixture-delay
Bun.spawn(["sh", "-ec", "echo ready; sleep 1"]);

// expect-error: test-timing/no-ci-fixture-delay
Bun.spawn(["bun", "-e", "setInterval(() => {}, 1)"]);

// expect-clean: test-timing/no-ci-fixture-delay
const worker = Bun.spawn(["sh", "-ec", "read -r event"], { timeout: 5000 });

// expect-clean: test-timing/no-ci-fixture-delay
await worker.exited;
`;
