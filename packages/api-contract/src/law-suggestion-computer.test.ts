import { expect, test } from "bun:test";

import {
  computerAgents,
  isLawSuggestionChangeStored,
  lawSuggestionSwitchNote,
} from "./law-suggestion-computer";

test.each([
  { enrolled: true, computer: "ready", agents: "on" },
  { enrolled: true, computer: "offline", agents: "on" },
  // Turned on since their computers were read.
  { enrolled: true, computer: "feature_off", agents: "on" },
  // Turned off since their computers were read.
  { enrolled: false, computer: "ready", agents: "off" },
  { enrolled: false, computer: undefined, agents: "off" },
  { enrolled: true, computer: "organization_off", agents: "organization_off" },
  { enrolled: false, computer: "organization_off", agents: "organization_off" },
  { enrolled: true, computer: "not_permitted", agents: "unknown" },
  { enrolled: true, computer: "unreadable", agents: "unknown" },
  { enrolled: true, computer: undefined, agents: "unknown" },
  { enrolled: undefined, computer: "ready", agents: "unknown" },
] as const)(
  "agents are $agents with the switch at $enrolled and computers $computer",
  ({ enrolled, computer, agents }) => {
    expect(computerAgents({ enrolled, computer })).toBe(agents);
  },
);

const AGREED = {
  agents: "on",
  organization: "on",
  answer: "agreed",
  pausedUntil: null,
} as const;
const STOPPED = { ...AGREED, pausedUntil: "2026-11-04T00:00:00.000Z" };

test.each([
  { state: AGREED, note: null },
  { state: STOPPED, note: "stopped" },
  { state: { ...STOPPED, answer: "declined" }, note: null },
  { state: { ...STOPPED, organization: "off" }, note: "organization_off" },
  {
    state: { ...STOPPED, agents: "organization_off" },
    note: "organization_off",
  },
  { state: { ...STOPPED, agents: "off" }, note: "agents_off" },
  {
    state: { ...AGREED, agents: "off", organization: "off" },
    note: "organization_off",
  },
  // Nothing is claimed of what is not known.
  { state: { ...AGREED, agents: "unknown" }, note: null },
  { state: { ...AGREED, organization: undefined }, note: null },
] as const)("$state says $note", ({ state, note }) => {
  expect(lawSuggestionSwitchNote(state)).toBe(note);
});

const RUNNING = {
  answer: "agreed",
  pausedUntil: null,
  running: "running",
} as const;

test.each([
  { change: "agree", state: RUNNING, stored: true },
  { change: "agree", state: { ...RUNNING, answer: "declined" }, stored: false },
  { change: "decline", state: RUNNING, stored: false },
  {
    change: "decline",
    state: { ...RUNNING, answer: "declined", running: "idle" },
    stored: true,
  },
  { change: "stop", state: RUNNING, stored: false },
  // It ended by itself: nothing holds the next one back.
  { change: "stop", state: { ...RUNNING, running: "idle" }, stored: false },
  {
    change: "stop",
    state: {
      ...RUNNING,
      running: "idle",
      pausedUntil: "2126-11-04T00:00:00.000Z",
    },
    stored: true,
  },
] as const)(
  "$change against $state is stored: $stored",
  ({ change, state, stored }) => {
    expect(isLawSuggestionChangeStored(change, state)).toBe(stored);
  },
);
