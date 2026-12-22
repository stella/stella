import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const MANIFEST_PATH = "railway/template-manifest.json";
const RAILWAY_GRAPHQL_URL = "https://backboard.railway.com/graphql/v2";
const RAILWAY_GRAPHQL_TIMEOUT_MS = 10_000;

class RailwayTemplateDraftError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RailwayTemplateDraftError";
  }
}

type ServiceBuild = {
  builder: string;
  dockerfilePath: string;
};

type ServiceTemplate = {
  requiredUserInputs: Record<string, string>;
  variables: Record<string, string>;
  build?: ServiceBuild;
  volumeMountPath?: string;
  configFile?: string;
  publicNetworking?: boolean;
};

type TemplateManifest = {
  services: Record<string, ServiceTemplate>;
  buckets: string[];
  repository: string;
};

const failures: string[] = [];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const describeError = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const readJson = (filePath: string): unknown => {
  try {
    return JSON.parse(readFileSync(filePath, "utf-8"));
  } catch (error) {
    throw new RailwayTemplateDraftError(
      `Failed to read or parse JSON file at ${filePath}: ${describeError(error)}`,
    );
  }
};

const getString = (value: Record<string, unknown>, key: string) => {
  const next = value[key];
  if (typeof next !== "string") {
    throw new RailwayTemplateDraftError(`${key} must be a string`);
  }
  return next;
};

const readStringRecord = (
  value: unknown,
  label: string,
): Record<string, string> => {
  if (!isRecord(value)) {
    throw new RailwayTemplateDraftError(`${label} must be an object`);
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      if (typeof item !== "string") {
        throw new RailwayTemplateDraftError(`${label}.${key} must be a string`);
      }
      return [key, item] as const;
    }),
  );
};

const readServiceBuild = (
  value: unknown,
  label: string,
): ServiceBuild | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new RailwayTemplateDraftError(`${label} must be an object`);
  }
  return {
    builder: getString(value, "builder"),
    dockerfilePath: getString(value, "dockerfilePath"),
  };
};

const readManifestBuckets = (value: unknown): string[] => {
  if (value === undefined) {
    return [];
  }
  if (!isRecord(value)) {
    throw new RailwayTemplateDraftError(
      `${MANIFEST_PATH} buckets must be an object`,
    );
  }
  return Object.keys(value);
};

const readManifest = (): TemplateManifest => {
  const value = readJson(MANIFEST_PATH);
  if (!isRecord(value) || !isRecord(value["services"])) {
    throw new RailwayTemplateDraftError(
      `${MANIFEST_PATH} must define services`,
    );
  }

  const services = Object.fromEntries(
    Object.entries(value["services"]).map(([serviceName, service]) => {
      if (!isRecord(service)) {
        throw new RailwayTemplateDraftError(
          `${MANIFEST_PATH} service ${serviceName} must be an object`,
        );
      }
      const build = readServiceBuild(
        service["build"],
        `services.${serviceName}.build`,
      );
      const volumeMountPath =
        service["volumeMountPath"] === undefined
          ? undefined
          : getString(service, "volumeMountPath");
      const configFile =
        service["configFile"] === undefined
          ? undefined
          : getString(service, "configFile");
      const publicNetworking = service["publicNetworking"];
      if (
        publicNetworking !== undefined &&
        typeof publicNetworking !== "boolean"
      ) {
        throw new RailwayTemplateDraftError(
          `services.${serviceName}.publicNetworking must be a boolean`,
        );
      }
      return [
        serviceName,
        {
          requiredUserInputs: readStringRecord(
            service["requiredUserInputs"] ?? {},
            `services.${serviceName}.requiredUserInputs`,
          ),
          variables: readStringRecord(
            service["variables"] ?? {},
            `services.${serviceName}.variables`,
          ),
          ...(build === undefined ? {} : { build }),
          ...(volumeMountPath === undefined ? {} : { volumeMountPath }),
          ...(configFile === undefined ? {} : { configFile }),
          ...(publicNetworking === undefined ? {} : { publicNetworking }),
        },
      ] as const;
    }),
  );

  const source = value["source"];
  if (!isRecord(source)) {
    throw new RailwayTemplateDraftError(`${MANIFEST_PATH} must define source`);
  }
  return {
    services,
    buckets: readManifestBuckets(value["buckets"]),
    repository: getString(source, "repository"),
  };
};

/** The `deploy` block of a service's checked-in Railway config file. */
const readConfigDeploy = (configFile: string): Record<string, unknown> => {
  const config = readJson(configFile.replace(/^\//u, ""));
  if (!isRecord(config)) {
    throw new RailwayTemplateDraftError(`${configFile} must be an object`);
  }
  const deploy = config["deploy"] ?? {};
  if (!isRecord(deploy)) {
    throw new RailwayTemplateDraftError(
      `${configFile} deploy must be an object`,
    );
  }
  return deploy;
};

const readRailwayTokenFromConfig = (config: unknown) => {
  if (!isRecord(config) || !isRecord(config["user"])) {
    throw new RailwayTemplateDraftError(
      "Railway CLI config does not include a user section",
    );
  }

  const accessToken = config["user"]["accessToken"];
  if (typeof accessToken === "string" && accessToken.trim()) {
    return accessToken;
  }

  const token = config["user"]["token"];
  if (typeof token === "string" && token.trim()) {
    return token;
  }

  throw new RailwayTemplateDraftError(
    "Railway CLI config does not include an access token",
  );
};

const readRailwayToken = () => {
  const fromEnv = process.env["RAILWAY_API_TOKEN"]?.trim();
  if (fromEnv) {
    return fromEnv;
  }

  const configPath = path.join(homedir(), ".railway", "config.json");
  if (!existsSync(configPath)) {
    throw new RailwayTemplateDraftError(
      "Set RAILWAY_API_TOKEN or log in with the Railway CLI first",
    );
  }

  const config = readJson(configPath);
  return readRailwayTokenFromConfig(config);
};

const RAILWAY_GRAPHQL_ATTEMPTS = 3;
const RAILWAY_GRAPHQL_RETRY_BASE_MS = 2000;

/** A rate limit or a server error is worth another try; a client error is not. */
export const isRetryableStatus = (status: number) =>
  status === 429 || status >= 500;

/**
 * Reads Railway with a short bounded retry, so a passing network or server
 * error does not read as template drift. Every read failure says so.
 */
export const fetchWithRetry = async (
  request: () => Promise<Response>,
  sleep: (ms: number) => Promise<unknown> = Bun.sleep,
) => {
  let lastError = "";
  for (let attempt = 1; attempt <= RAILWAY_GRAPHQL_ATTEMPTS; attempt += 1) {
    try {
      const response = await request();
      if (response.ok) {
        return response;
      }
      lastError = `status ${response.status}: ${response.statusText}`;
      if (!isRetryableStatus(response.status)) {
        break;
      }
    } catch (error) {
      lastError = describeError(error);
    }
    if (attempt < RAILWAY_GRAPHQL_ATTEMPTS) {
      await sleep(RAILWAY_GRAPHQL_RETRY_BASE_MS * attempt);
    }
  }
  throw new RailwayTemplateDraftError(
    `Could not read the template from the Railway GraphQL API (${lastError})`,
  );
};

/** A published template is public: reading it by code needs no token. */
const graphql = async (
  token: string | undefined,
  query: string,
  variables: Record<string, unknown>,
) => {
  const response = await fetchWithRetry(
    async () =>
      await fetch(RAILWAY_GRAPHQL_URL, {
        method: "POST",
        headers: {
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
          "content-type": "application/json",
        },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(RAILWAY_GRAPHQL_TIMEOUT_MS),
      }),
  );

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    throw new RailwayTemplateDraftError(
      `Failed to parse Railway GraphQL response as JSON: ${describeError(error)}`,
    );
  }

  if (!isRecord(payload)) {
    throw new RailwayTemplateDraftError(
      "Railway GraphQL returned invalid JSON",
    );
  }
  const errors = payload["errors"];
  if (Array.isArray(errors) && errors.length > 0) {
    const messages = errors.map((error) => {
      if (!isRecord(error) || typeof error["message"] !== "string") {
        return "Unknown Railway GraphQL error";
      }
      return error["message"];
    });
    throw new RailwayTemplateDraftError(messages.join("; "));
  }
  if (!isRecord(payload["data"])) {
    throw new RailwayTemplateDraftError("Railway GraphQL returned no data");
  }
  return payload["data"];
};

const normalizeTemplateValue = (value: string) =>
  value.replaceAll(/\$\{\{\s*/gu, "${{").replaceAll(/(?<!\s)\s*\}\}/gu, "}}");

const sorted = (items: string[]) => [...items].toSorted();

const sameStringSet = (left: string[], right: string[]) =>
  JSON.stringify(sorted(left)) === JSON.stringify(sorted(right));

const findServiceConfig = (
  servicesConfig: Record<string, unknown>,
  serviceName: string,
) => {
  for (const service of Object.values(servicesConfig)) {
    if (!isRecord(service) || service["name"] !== serviceName) {
      continue;
    }
    return service;
  }

  failures.push(`Template draft is missing service ${serviceName}`);
  return undefined;
};

const validateServiceVariables = ({
  draftService,
  serviceName,
  template,
}: {
  draftService: Record<string, unknown>;
  serviceName: string;
  template: ServiceTemplate;
}) => {
  const variablesConfig = draftService["variables"];
  if (!isRecord(variablesConfig)) {
    failures.push(`Template draft service ${serviceName} has no variables`);
    return;
  }

  const expectedPromptKeys = Object.keys(template.requiredUserInputs);
  const actualPromptKeys = Object.entries(variablesConfig)
    .filter(([, variable]) => {
      if (!isRecord(variable)) {
        return false;
      }
      return variable["isOptional"] !== true && !("defaultValue" in variable);
    })
    .map(([key]) => key);

  if (!sameStringSet(actualPromptKeys, expectedPromptKeys)) {
    failures.push(
      `${serviceName} prompts ${sorted(actualPromptKeys).join(", ") || "(none)"}; expected ${sorted(expectedPromptKeys).join(", ") || "(none)"}`,
    );
  }

  for (const [key, expectedValue] of Object.entries(template.variables)) {
    if (expectedPromptKeys.includes(key)) {
      continue;
    }

    const variable = variablesConfig[key];
    if (!isRecord(variable)) {
      failures.push(`${serviceName}.${key} is missing from the draft`);
      continue;
    }
    if (typeof variable["defaultValue"] !== "string") {
      failures.push(`${serviceName}.${key} must be prefilled in the draft`);
      continue;
    }
    if (
      normalizeTemplateValue(variable["defaultValue"]) !==
      normalizeTemplateValue(expectedValue)
    ) {
      failures.push(
        `${serviceName}.${key} has unexpected draft default ${variable["defaultValue"]}`,
      );
    }
  }
};

const validateServiceBuild = ({
  draftService,
  serviceName,
  build,
}: {
  draftService: Record<string, unknown>;
  serviceName: string;
  build: ServiceBuild;
}) => {
  const buildConfig = draftService["build"];
  if (!isRecord(buildConfig)) {
    failures.push(`${serviceName} has no build config in the template draft`);
    return;
  }

  if (buildConfig["builder"] !== build.builder) {
    failures.push(
      `${serviceName}.build.builder is ${String(buildConfig["builder"])}; expected ${build.builder}`,
    );
  }
  if (buildConfig["dockerfilePath"] !== build.dockerfilePath) {
    failures.push(
      `${serviceName}.build.dockerfilePath is ${String(buildConfig["dockerfilePath"])}; expected ${build.dockerfilePath}`,
    );
  }
};

const validateBuckets = (
  serializedConfig: Record<string, unknown>,
  expectedBuckets: string[],
) => {
  const bucketsConfig = serializedConfig["buckets"];
  const actualNames = new Set<string>();
  if (isRecord(bucketsConfig)) {
    for (const [key, bucket] of Object.entries(bucketsConfig)) {
      actualNames.add(key);
      if (isRecord(bucket) && typeof bucket["name"] === "string") {
        actualNames.add(bucket["name"]);
      }
    }
  }

  for (const name of expectedBuckets) {
    if (!actualNames.has(name)) {
      failures.push(`Template draft is missing bucket ${name}`);
    }
  }
};

type ServiceVolumeMountOptions = {
  draftService: Record<string, unknown>;
  serviceName: string;
  volumeMountPath: string;
};

export const serviceVolumeMountViolations = ({
  draftService,
  serviceName,
  volumeMountPath,
}: ServiceVolumeMountOptions): string[] => {
  const mounts = draftService["volumeMounts"];
  if (
    isRecord(mounts) &&
    Object.values(mounts).some(
      (mount) => isRecord(mount) && mount["mountPath"] === volumeMountPath,
    )
  ) {
    return [];
  }
  return [
    `${serviceName} must mount a persistent volume at ${volumeMountPath} in the template draft`,
  ];
};

type DraftServiceOptions = {
  draftService: Record<string, unknown>;
  serviceName: string;
};

/** The manifest lists a service's whole variable set; the draft adds none. */
export const extraVariableViolations = ({
  draftService,
  serviceName,
  expected,
}: DraftServiceOptions & { expected: readonly string[] }): string[] => {
  const variables = draftService["variables"];
  const actual = isRecord(variables) ? Object.keys(variables) : [];
  return sorted(actual.filter((key) => !expected.includes(key))).map(
    (key) =>
      `${serviceName}.${key} is in the template draft but not in ${MANIFEST_PATH}`,
  );
};

const entryCount = (value: unknown) => {
  if (Array.isArray(value)) {
    return value.length;
  }
  return isRecord(value) ? Object.keys(value).length : 0;
};

/**
 * No service exposes a TCP proxy: same-project services reach each other over
 * the private network. A public domain exists exactly where the manifest asks.
 */
export const serviceNetworkingViolations = ({
  draftService,
  serviceName,
  publicNetworking,
}: DraftServiceOptions & { publicNetworking: boolean | undefined }) => {
  const networking = isRecord(draftService["networking"])
    ? draftService["networking"]
    : {};
  const domains = entryCount(networking["serviceDomains"]);
  return [
    ...(entryCount(networking["tcpProxies"]) > 0
      ? [
          `${serviceName} exposes a TCP proxy in the template draft; it must stay on the private network`,
        ]
      : []),
    ...(publicNetworking === false && domains > 0
      ? [
          `${serviceName} has a public domain in the template draft; ${MANIFEST_PATH} keeps it private`,
        ]
      : []),
    ...(publicNetworking === true && domains === 0
      ? [`${serviceName} has no public domain in the template draft`]
      : []),
  ];
};

const DEPLOY_PARITY_KEYS = [
  "drainingSeconds",
  "healthcheckPath",
  "preDeployCommand",
  "restartPolicyMaxRetries",
  "restartPolicyType",
  "startCommand",
] as const;

/** Railway stores a command as a string or a list; compare them as lists. */
const deploySetting = (key: string, value: unknown) => {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  if (key !== "preDeployCommand") {
    return value;
  }
  const commands = (Array.isArray(value) ? value : [value]).map((command) =>
    typeof command === "string" ? command : JSON.stringify(command),
  );
  return commands.length === 0 ? null : commands;
};

/**
 * Serialized templates drop a service's config file path, so the draft must
 * carry the deploy settings that file sets: the readiness path, the
 * migration command and the start command.
 */
export const serviceDeployViolations = ({
  draftService,
  serviceName,
  configFile,
  configDeploy,
}: DraftServiceOptions & {
  configFile: string;
  configDeploy: Record<string, unknown>;
}) => {
  const deploy = isRecord(draftService["deploy"]) ? draftService["deploy"] : {};
  return DEPLOY_PARITY_KEYS.flatMap((key) => {
    const expected = deploySetting(key, configDeploy[key]);
    const actual = deploySetting(key, deploy[key]);
    return JSON.stringify(actual) === JSON.stringify(expected)
      ? []
      : [
          `${serviceName}.deploy.${key} is ${JSON.stringify(actual)} in the template draft; ${configFile} sets ${JSON.stringify(expected)}`,
        ];
  });
};

/** `owner/name`, whether Railway writes the repository as a URL or a slug. */
const repositorySlug = (repository: string) =>
  repository
    .replace(/^https:\/\/github\.com\//u, "")
    .replace(/\.git$/u, "")
    .replace(/\/$/u, "")
    .toLowerCase();

/** A service the repository builds is sourced from the repository. */
export const serviceSourceViolations = ({
  draftService,
  serviceName,
  repository,
}: DraftServiceOptions & { repository: string }) => {
  const source = isRecord(draftService["source"]) ? draftService["source"] : {};
  if (
    typeof source["repo"] === "string" &&
    repositorySlug(source["repo"]) === repositorySlug(repository)
  ) {
    return [];
  }
  const actual = source["repo"] ?? source["image"] ?? "no source";
  return [
    `${serviceName} builds from ${typeof actual === "string" ? actual : JSON.stringify(actual)} in the template draft; expected ${repository}`,
  ];
};

/** The manifest lists every service and bucket; the template adds none. */
export const unexpectedEntryViolations = ({
  serializedConfig,
  services,
  buckets,
}: {
  serializedConfig: Record<string, unknown>;
  services: readonly string[];
  buckets: readonly string[];
}) => {
  const names = (value: unknown) =>
    isRecord(value)
      ? Object.values(value).map((entry) =>
          isRecord(entry) && typeof entry["name"] === "string"
            ? entry["name"]
            : "(unnamed)",
        )
      : [];
  return [
    ...sorted(
      names(serializedConfig["services"]).filter(
        (name) => !services.includes(name),
      ),
    ).map(
      (name) =>
        `Template has service ${name}, which ${MANIFEST_PATH} does not list`,
    ),
    ...sorted(
      names(serializedConfig["buckets"]).filter(
        (name) => !buckets.includes(name),
      ),
    ).map(
      (name) =>
        `Template has bucket ${name}, which ${MANIFEST_PATH} does not list`,
    ),
  ];
};

const printUsage = () => {
  console.log(
    "Usage: bun scripts/check-railway-template-draft.ts (--template <template-id> | --code <published-template-code>)",
  );
};

type TemplateLookup = { by: "id"; id: string } | { by: "code"; code: string };

/**
 * A draft is read by id with the operator's token. A published template is
 * public, so a scheduled check reads it by code without any credential.
 */
export const templateLookup = ({
  template,
  code,
}: {
  template?: string | undefined;
  code?: string | undefined;
}): TemplateLookup => {
  const id = template?.trim();
  const published = code?.trim();
  if (id && published) {
    throw new RailwayTemplateDraftError("Pass --template or --code, not both");
  }
  if (id) {
    return { by: "id", id };
  }
  if (published) {
    return { by: "code", code: published };
  }
  throw new RailwayTemplateDraftError("--template or --code is required");
};

const TEMPLATE_FIELDS = "code id name serializedConfig status";

/** A draft is read by id with the account token; a published template by code needs none. */
const requestTemplate = async (lookup: TemplateLookup) => {
  switch (lookup.by) {
    case "id": {
      return {
        label: lookup.id,
        data: await graphql(
          readRailwayToken(),
          `query ($id: String!) { template(id: $id) { ${TEMPLATE_FIELDS} } }`,
          { id: lookup.id },
        ),
      };
    }
    case "code": {
      return {
        label: lookup.code,
        data: await graphql(
          undefined,
          `query ($code: String!) { template(code: $code) { ${TEMPLATE_FIELDS} } }`,
          { code: lookup.code },
        ),
      };
    }
    default: {
      lookup satisfies never;
      throw new RailwayTemplateDraftError(
        "A template lookup is by id or by code",
      );
    }
  }
};

const fetchTemplate = async (lookup: TemplateLookup) => {
  const { label, data } = await requestTemplate(lookup);
  const template = data["template"];
  if (template === null || template === undefined) {
    throw new RailwayTemplateDraftError(`Railway template ${label} not found`);
  }
  if (!isRecord(template)) {
    throw new RailwayTemplateDraftError(
      `Railway template ${label} returned invalid data`,
    );
  }
  const serializedConfig = template["serializedConfig"];
  if (!isRecord(serializedConfig)) {
    throw new RailwayTemplateDraftError(
      `Railway template ${label} has no serialized config`,
    );
  }
  const servicesConfig = serializedConfig["services"];
  if (!isRecord(servicesConfig)) {
    throw new RailwayTemplateDraftError(
      `Railway template ${label} has no service config`,
    );
  }
  return { template, serializedConfig, servicesConfig };
};

const validateService = ({
  draftService,
  serviceName,
  serviceTemplate,
  repository,
}: {
  draftService: Record<string, unknown>;
  serviceName: string;
  serviceTemplate: ServiceTemplate;
  repository: string;
}) => {
  validateServiceVariables({
    draftService,
    serviceName,
    template: serviceTemplate,
  });
  for (const item of [
    ...extraVariableViolations({
      draftService,
      serviceName,
      expected: [
        ...Object.keys(serviceTemplate.variables),
        ...Object.keys(serviceTemplate.requiredUserInputs),
      ],
    }),
    ...serviceNetworkingViolations({
      draftService,
      serviceName,
      publicNetworking: serviceTemplate.publicNetworking,
    }),
  ]) {
    failures.push(item);
  }
  if (serviceTemplate.build) {
    validateServiceBuild({
      draftService,
      serviceName,
      build: serviceTemplate.build,
    });
    for (const item of serviceSourceViolations({
      draftService,
      serviceName,
      repository,
    })) {
      failures.push(item);
    }
  }
  if (serviceTemplate.configFile !== undefined) {
    for (const item of serviceDeployViolations({
      draftService,
      serviceName,
      configFile: serviceTemplate.configFile,
      configDeploy: readConfigDeploy(serviceTemplate.configFile),
    })) {
      failures.push(item);
    }
  }
  if (serviceTemplate.volumeMountPath !== undefined) {
    for (const item of serviceVolumeMountViolations({
      draftService,
      serviceName,
      volumeMountPath: serviceTemplate.volumeMountPath,
    })) {
      failures.push(item);
    }
  }
};

const main = async () => {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean", short: "h" },
      template: { type: "string", short: "t" },
      code: { type: "string" },
    },
  });

  if (values.help) {
    printUsage();
    return;
  }

  const lookup = templateLookup(values);
  const manifest = readManifest();
  const { template, serializedConfig, servicesConfig } =
    await fetchTemplate(lookup);

  for (const [serviceName, serviceTemplate] of Object.entries(
    manifest.services,
  )) {
    const draftService = findServiceConfig(servicesConfig, serviceName);
    if (draftService) {
      validateService({
        draftService,
        serviceName,
        serviceTemplate,
        repository: manifest.repository,
      });
    }
  }

  validateBuckets(serializedConfig, manifest.buckets);
  for (const item of unexpectedEntryViolations({
    serializedConfig,
    services: Object.keys(manifest.services),
    buckets: manifest.buckets,
  })) {
    failures.push(item);
  }

  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`railway-template-draft: ${failure}`);
    }
    process.exit(1);
  }

  console.log(
    `railway-template-draft: ok (${getString(template, "name")}, ${getString(template, "status")})`,
  );
};

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
