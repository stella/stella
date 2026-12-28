import { invoke } from "@tauri-apps/api/core";

/** Sent at every change of what runs the agents on this computer
 *  (`desktop_runner::STATE_EVENT`). */
export const RUNNER_STATE_EVENT = "desktop-runner-state-changed";

const AGENTS_PHASES = ["off", "serving", "ending", "notEnded"] as const;

/** What the native side has the agents on this computer do
 *  (`desktop_runner::lifecycle::Phase`). */
export type AgentsPhase = (typeof AGENTS_PHASES)[number];

export const isAgentsPhase = (value: unknown): value is AgentsPhase =>
  AGENTS_PHASES.some((phase) => phase === value);

export const readAgentsPhase = async () =>
  invoke<unknown>("desktop_agents_get_phase");
