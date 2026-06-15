/**
 * Fail-fast environment validation.
 *
 * Wired into every entry point via `ConfigModule.forRoot({ validate })` so that
 * a missing or malformed required variable aborts boot with a single clear
 * error instead of surfacing as an obscure crash mid-run (e.g. an undefined
 * Mongo URI only failing on the first query).
 *
 * Kept as a plain function (rather than a class-validator schema) so it adds no
 * runtime dependency and produces a deterministic, greppable message.
 */

/** Always required, regardless of Redis topology. */
const REQUIRED: ReadonlyArray<string> = ['MONGO_URI'];

/**
 * Validates `process.env`-shaped config at startup.
 *
 * @param config Raw environment record supplied by NestJS ConfigModule.
 * @returns The same config object unchanged (NestJS merges it back in).
 * @throws Error if any required variable is missing/blank or REDIS_PORT is not
 *         a positive integer. The message lists every problem at once.
 */
export function validateEnv(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const problems: string[] = [];

  for (const key of REQUIRED) {
    const value = config[key];
    if (value === undefined || String(value).trim() === '') {
      problems.push(`  - ${key} is required but missing/blank`);
    }
  }

  // Redis is required either as a cluster (REDIS_CLUSTER_NODES) or a standalone
  // instance (REDIS_HOST + REDIS_PORT), depending on REDIS_CLUSTER.
  const isCluster = String(config.REDIS_CLUSTER ?? '').trim() === 'true';
  if (isCluster) {
    if (String(config.REDIS_CLUSTER_NODES ?? '').trim() === '') {
      problems.push(
        `  - REDIS_CLUSTER_NODES is required when REDIS_CLUSTER=true (host:port[,host:port])`,
      );
    }
  } else {
    for (const key of ['REDIS_HOST', 'REDIS_PORT']) {
      if (String(config[key] ?? '').trim() === '') {
        problems.push(`  - ${key} is required but missing/blank`);
      }
    }
    const port = config.REDIS_PORT;
    if (port !== undefined && String(port).trim() !== '') {
      const n = Number(port);
      if (!Number.isInteger(n) || n <= 0) {
        problems.push(`  - REDIS_PORT must be a positive integer (got: ${String(port)})`);
      }
    }
  }

  if (problems.length > 0) {
    throw new Error(
      `Invalid environment configuration:\n${problems.join('\n')}\n` +
        `Set these in the process environment (or .env) before starting.`,
    );
  }

  return config;
}
