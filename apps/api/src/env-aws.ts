export type AwsRuntimeEnv = Record<string, string | undefined>;

/** Reads AWS region and credential inputs without eagerly loading S3 env-base. */
export const readAwsRuntimeEnv = (): AwsRuntimeEnv => process.env;
