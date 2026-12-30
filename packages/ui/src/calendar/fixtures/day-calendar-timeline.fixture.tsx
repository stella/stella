import { useState } from "react";
import { createRoot } from "react-dom/client";

import { panic } from "better-result";

import { DayCalendarTimeline, type TimelineBlock } from "../day-calendar-timeline";

const minute = 60_000;
const day = { startMs: 0, endMs: 1440 * minute };
const call = { matter: null, startMs: 541 * minute, endMs: 542 * minute };
const initial: TimelineBlock[] = [
  {
    id: "lease",
    matter: { id: "lease", name: "Riverside", color: "--option-teal" },
    accessibleLabel: "Lease",
    state: "draft",
    startMs: 540 * minute,
    endMs: 582 * minute,
  },
  { ...call, id: "call", accessibleLabel: "Call", state: "draft" },
  { ...call, id: "saved", accessibleLabel: "Saved", state: "final" },
];

const zoom = new URLSearchParams(location.search).has("zoom");
const Fixture = () => {
  const [blocks, setBlocks] = useState(initial);
  const [action, setAction] = useState("");
  return (
    <main className="p-7">
      <DayCalendarTimeline
        day={day}
        view={zoom ? {startMs:540*minute,endMs:660*minute} : day}
        rows={[{ id: "work", blocks, content: "Work" }]}
        header="Worked"
        formatTick={(ms) => new Date(ms).toISOString().slice(11, 16)}
        stepMinutes={5}
        formatRange={(range) => String((range.endMs - range.startMs) / minute)}
        onEdit={(id, range) => {
          setAction(`${id} ${String(range.startMs / minute)} ${String(range.endMs / minute)}`);
          setBlocks((before) =>
            before.map((block) => block.id === id ? { ...block, ...range } : block),
          );
        }}
        onOpen={setAction}
      />
      <output>{action}</output>
    </main>
  );
};

const root = document.querySelector("#root");
if (!root) {
  panic("Missing fixture root");
}
createRoot(root).render(<Fixture />);
