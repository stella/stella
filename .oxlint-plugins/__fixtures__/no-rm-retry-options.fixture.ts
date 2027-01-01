// expect-error-fixture
export const fixture = String.raw`
import * as fs from "node:fs";
import { rmSync } from "node:fs";
import { rm } from "node:fs/promises";

declare const folder: string;
declare const publish: (folder: string, options: { maxRetries: number }) => void;

// expect-error: no-rm-retry-options/no-rm-retry-options
rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
// expect-error: no-rm-retry-options/no-rm-retry-options
await rm(folder, { recursive: true, retryDelay: 200 });
// expect-error: no-rm-retry-options/no-rm-retry-options
await fs.promises.rm(folder, { maxRetries: 3 });
const patient = { recursive: true, maxRetries: 3 };
// expect-error: no-rm-retry-options/no-rm-retry-options
fs.rmSync(folder, patient);
// expect-error: no-rm-retry-options/no-rm-retry-options
rmSync(folder, { ...patient, force: true });

// expect-clean: no-rm-retry-options/no-rm-retry-options
rmSync(folder, { recursive: true, force: true });
// expect-clean: no-rm-retry-options/no-rm-retry-options
publish(folder, { maxRetries: 3 });
`;
