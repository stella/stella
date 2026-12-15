import type { BullMqWorkerHost } from "./bullmq-queue-hosts";
import { DATABASE_COMPONENT_KEYS } from "./db-components";

const DEPLOY_TASK = {
  api: "api",
  documentProcessing: "document-processing",
  caseLawReplay: "case-law-replay",
} as const;

export type DeployTask = (typeof DEPLOY_TASK)[keyof typeof DEPLOY_TASK];

export const DEPLOY_TASK_ADDRESSES = {
  [DEPLOY_TASK.api]: "module.ecs.aws_ecs_task_definition.api",
  [DEPLOY_TASK.documentProcessing]:
    "module.ecs.aws_ecs_task_definition.document_processing",
  [DEPLOY_TASK.caseLawReplay]:
    "module.ecs.aws_ecs_task_definition.case_law_replay",
} as const satisfies Record<DeployTask, string>;

/**
 * The GPU OCR task carries the same document-processing worker beside its OCR
 * engine. It is a location only: it is not a `DeployTask`, because it does not
 * carry the API settings every `DeployTask` must.
 */
const OCR_WORKER_TASK_ADDRESS = "module.ecs.aws_ecs_task_definition.ocr_worker";

type WorkerLocation = { address: string; container: string };

/**
 * Where each worker host runs; a host is deployed when any one location holds
 * its container. The file-derivative worker is a sidecar of the API task.
 * Total over `BullMqWorkerHost`, so a new host cannot ship without a
 * deployment decision.
 */
export const DEPLOY_WORKER_HOSTS = {
  api: [{ address: DEPLOY_TASK_ADDRESSES[DEPLOY_TASK.api], container: "api" }],
  "file-derivative-worker": [
    {
      address: DEPLOY_TASK_ADDRESSES[DEPLOY_TASK.api],
      container: "file-derivative-worker",
    },
  ],
  "document-processing-worker": [
    {
      address: DEPLOY_TASK_ADDRESSES[DEPLOY_TASK.documentProcessing],
      container: "document-processing",
    },
    {
      address: OCR_WORKER_TASK_ADDRESS,
      container: "document-processing-worker",
    },
  ],
} as const satisfies Record<
  BullMqWorkerHost,
  readonly [WorkerLocation, ...WorkerLocation[]]
>;

const ALL_TASKS = Object.values(DEPLOY_TASK);
const API_AND_REPLAY_TASKS: readonly DeployTask[] = [
  DEPLOY_TASK.api,
  DEPLOY_TASK.caseLawReplay,
];

type DeployEnvEntry = {
  readonly name: string;
  readonly tasks: readonly DeployTask[];
  readonly kind: "environment" | "secrets" | "either";
  readonly reason: string;
  readonly readinessField?: "deployEnvironment";
  /**
   * Name sets the task may carry instead of `name`: every name of one set
   * must be present. They come from the code that accepts them.
   */
  readonly alternatives?: readonly (readonly string[])[];
};

export const DEPLOY_ENV_CONTRACT: readonly DeployEnvEntry[] = [
  {
    name: "DEPLOY_ENVIRONMENT",
    tasks: ALL_TASKS,
    kind: "environment",
    reason: "Readiness reports the deployment the task runs in.",
    readinessField: "deployEnvironment",
  },
  {
    name: "OPENROUTER_FAST_TIER_API_KEY",
    tasks: API_AND_REPLAY_TASKS,
    kind: "secrets",
    reason:
      "Boot refuses FEATURE_FREE_TIER with a managed OpenRouter credential without a fast-tier one.",
  },
  {
    name: "DATABASE_URL",
    tasks: ALL_TASKS,
    kind: "either",
    reason:
      "Database connection is required at boot, as a URL or as the components the URL is assembled from.",
    alternatives: [DATABASE_COMPONENT_KEYS],
  },
  {
    name: "S3_ENDPOINT",
    tasks: ALL_TASKS,
    kind: "either",
    reason: "Object storage endpoint is required at boot.",
  },
  {
    name: "S3_BUCKET",
    tasks: ALL_TASKS,
    kind: "either",
    reason: "Object storage bucket is required at boot.",
  },
  {
    name: "S3_REGION",
    tasks: ALL_TASKS,
    kind: "either",
    reason: "Object storage region is required at boot.",
  },
  {
    name: "BETTER_AUTH_SECRET",
    tasks: API_AND_REPLAY_TASKS,
    kind: "either",
    reason: "Session signing configuration is required at boot.",
  },
  {
    name: "BETTER_AUTH_URL",
    tasks: ALL_TASKS,
    kind: "either",
    reason: "Session issuer configuration is required at boot.",
  },
  {
    name: "FRONTEND_URL",
    tasks: ALL_TASKS,
    kind: "either",
    reason: "Frontend origin is required at boot.",
  },
  {
    name: "GOTENBERG_URL",
    tasks: ALL_TASKS,
    kind: "either",
    reason: "Document conversion endpoint is required at boot.",
  },
  {
    name: "GOTENBERG_USERNAME",
    tasks: API_AND_REPLAY_TASKS,
    kind: "either",
    reason: "Document conversion authentication is required at boot.",
  },
  {
    name: "GOTENBERG_PASSWORD",
    tasks: API_AND_REPLAY_TASKS,
    kind: "either",
    reason: "Document conversion authentication is required at boot.",
  },
];

/**
 * The daemon host's tasks that run the code appending to the corpus index:
 * the projection coordinator and appenders, the bounded fixture, and the
 * offline batch build. They are not `DeployTask`s: they carry none of the API
 * settings, only what an append needs.
 */
export const DEPLOY_CORPUS_APPEND_TASK_ADDRESSES = {
  "projection-coordinator":
    "module.plane_worker.aws_ecs_task_definition.projection",
  "projection-appender":
    "module.plane_worker.aws_ecs_task_definition.projection_appender",
  "projection-fixture":
    "module.plane_worker.aws_ecs_task_definition.projection_fixture",
  "corpus-batch-build":
    "module.plane_worker.aws_ecs_task_definition.corpus_batch_build",
} as const;

/**
 * Settings every corpus-appending task must carry before a release whose
 * client requires them is cut, so the daemon host cannot pin a build the
 * deployment cannot run.
 */
export const DEPLOY_CORPUS_APPEND_ENV_CONTRACT = [
  {
    // The release workflows copy only this file and its siblings, so the
    // name is written out; the gate's test binds it to the client's.
    name: "CORPUS_INDEX_Q09_INGEST_TOPOLOGY",
    reason:
      "Every corpus index ingest reads the engine's ingest topology and fails before sending without it.",
  },
] as const;
