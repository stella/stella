import type { StorePolicyObservation } from "@stll/redis-config/store-policy";

type CollabLogEvent =
  | ({
      event: "redis_store_policy";
      storeClass: "durable-coordination" | "cache";
      operatorAction: string;
    } & (
      | { level: "error"; status: "refused"; policy: string }
      | {
          level: "warn";
          status: "unknown";
          reason: Extract<
            StorePolicyObservation,
            { status: "unknown" }
          >["reason"];
        }
      | {
          level: "error";
          status: "unreadable";
          reason: Extract<
            StorePolicyObservation,
            { status: "unreadable" }
          >["reason"];
        }
    ))
  | {
      event: "redis_ready";
      level: "info";
    }
  | {
      event: "redis_unavailable";
      level: "error";
      signal: "close" | "end" | "error";
      transport: "publish" | "subscribe";
    }
  | {
      event: "snapshot_generation_conflict";
      generation: number;
      level: "error";
      roomId: string;
    }
  | {
      event: "snapshot_refused_rematerialization";
      generation: number;
      level: "warn";
      roomId: string;
    }
  | {
      event: "awareness_identity_conflict";
      generation: number;
      level: "error";
      roomId: string;
    }
  | {
      attempt: number;
      event: "snapshot_store_failed";
      level: "error";
      retryInMs: number | null;
      roomId: string;
      status: number | null;
    }
  | {
      event: "snapshot_store_abandoned";
      level: "error";
      roomId: string;
    }
  | {
      event: "snapshot_store_retired";
      level: "warn";
      roomId: string;
    }
  | {
      event: "shutdown_drain_timeout";
      level: "error";
    }
  | {
      event: "room_authority_failed";
      level: "error";
      reason: string;
      roomId: string;
    }
  | {
      event: "room_authority_refused_entry";
      level: "warn";
      reason: string;
      roomId: string;
    }
  | {
      event: "room_authority_lease_expired" | "room_authority_lease_lost";
      level: "warn";
      roomId: string;
    }
  | {
      event: "room_authority_lease_release_failed";
      level: "warn";
      roomId: string;
    };

/** Closed event shapes prevent credentials, identities, or document data entering logs. */
export const logCollabEvent = (event: CollabLogEvent) => {
  if (event.event === "redis_store_policy") {
    const name = "AdmissionStoreEvictionPolicyRefused";
    process.stdout.write(
      `${JSON.stringify({
        [name]: event.status === "refused" ? 1 : 0,
      })}\n`,
    );
  }
  const line = `${JSON.stringify({ service: "collab", ...event })}\n`;
  if (event.level === "error" || event.level === "warn") {
    process.stderr.write(line);
    return;
  }

  process.stdout.write(line);
};
