import { ConfigService } from '@nestjs/config';
import {
  getRedisClientToken,
  getRedisServiceToken,
  RedisModuleOptions,
} from '@rgs/shared-modules/redis';

/** Single logical Redis connection name for the whole service. */
export const WV_REDIS_NAME = 'wv';

/** DI token for the raw ioredis client (Redis | Cluster) — used by BullMQ. */
export const WV_REDIS_CLIENT = getRedisClientToken(WV_REDIS_NAME);

/** DI token for the RedisService wrapper — used by the cache + cron-pause key. */
export const WV_REDIS_SERVICE = getRedisServiceToken(WV_REDIS_NAME);

/**
 * BullMQ runs multi-key Lua scripts, so on a cluster every key for the queue
 * must hash to the same slot — the `{…}` hash tag guarantees that. Applied only
 * in cluster mode; standalone keeps BullMQ's default `bull` prefix.
 */
export const WV_BULLMQ_PREFIX = '{win-verification}';

/** Parse "host:port,host:port" into ioredis cluster node objects. */
export function parseClusterNodes(raw: string): { host: string; port: number }[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((pair) => {
      const [host, port] = pair.split(':');
      return { host, port: Number(port) || 6379 };
    });
}

/**
 * Builds the one shared Redis connection for this service. The same connection
 * backs BullMQ, the cron-pause key, and the cache, so it carries BullMQ's
 * requirements: `maxRetriesPerRequest: null` and auto-pipelining off. Flip
 * `REDIS_CLUSTER` to switch between a standalone instance (local docker) and a
 * cluster (e.g. GCP Memorystore Cluster) with no code change.
 */
export function buildWvRedisOptions(cfg: ConfigService): RedisModuleOptions {
  const password = cfg.get<string>('redis.password') || undefined;
  const tls = cfg.get<boolean>('redis.tls') ? true : undefined;
  const cluster = cfg.get<boolean>('redis.cluster');

  return {
    name: WV_REDIS_NAME,
    namespace: 'win-verification',
    connection: cluster
      ? {
          mode: 'cluster',
          nodes: parseClusterNodes(cfg.get<string>('redis.clusterNodes') ?? ''),
          password,
          tls,
        }
      : {
          mode: 'standalone',
          host: cfg.get<string>('redis.host'),
          port: cfg.get<number>('redis.port'),
          password,
          tls,
        },
    retry: { maxRetriesPerRequest: null as unknown as number },
    enableAutoPipelining: false,
  };
}
