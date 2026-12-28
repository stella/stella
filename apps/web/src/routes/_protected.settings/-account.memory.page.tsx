import { MemoryInAnswersRow } from "@/routes/_protected.settings/-components/account/memory/memory-in-answers-row";
import { MemoryPanel } from "@/routes/_protected.settings/-components/account/memory/memory-panel";

import { MemoryPageShell } from "./-account.memory.pending";

export function MemoryPage() {
  return (
    <MemoryPageShell header={<MemoryInAnswersRow />}>
      <MemoryPanel />
    </MemoryPageShell>
  );
}
