// Robust env-number reader: treats undefined, empty string, and non-numeric
// values (which parseFloat would silently coerce — e.g. "12abc" → 12) as missing.
function envNum(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

export default () => ({
  port: parseInt(process.env.PORT, 10) || 3000,
  database: {
    uri: process.env.MONGO_URI || 'mongodb://localhost:27017/rgs',
  },
  redis: {
    host: process.env.REDIS_HOST || 'localhost',
    port: parseInt(process.env.REDIS_PORT, 10) || 6379,
    password: process.env.REDIS_PASSWORD || '',
    // Standalone (local docker) vs cluster (e.g. GCP Memorystore Cluster).
    // When cluster=true, REDIS_CLUSTER_NODES ("host:port,host:port" — a single
    // discovery endpoint is enough) is used instead of host/port.
    cluster: process.env.REDIS_CLUSTER === 'true',
    clusterNodes: process.env.REDIS_CLUSTER_NODES || '',
    tls: process.env.REDIS_TLS === 'true',
  },
  cache: {
    ttl: parseInt(process.env.CACHE_TTL, 10) || 300,
  },
  winVectorDir: process.env.WIN_VECTOR_DIR || '',
  fftCacheDir: process.env.FFT_CACHE_DIR || '',
  maxFftDistSize: parseInt(process.env.MAX_FFT_DIST_SIZE || '', 10) || 500_000,
  worker: {
    // How many jobs one worker container processes in parallel. Each job
    // offloads its CPU-bound FFT to a worker_thread, so this should track the
    // container's allocated vCPUs. Total parallelism = replicas × concurrency.
    concurrency: Math.max(1, parseInt(process.env.WORKER_CONCURRENCY || '', 10) || 1),
  },
  monitor: {
    cronSchedule: process.env.MONITOR_CRON || '*/15 * * * *',
    // Scheduled monitoring is OFF by default (first release ships manual-only).
    // The @Cron is still registered but no-ops unless MONITOR_CRON_ENABLED=true.
    // Nothing is removed — flip the flag to re-enable the scheduled sweep/enqueue.
    cronEnabled: process.env.MONITOR_CRON_ENABLED === 'true',
    windowMinutes: parseInt(process.env.MONITOR_WINDOW_MINUTES, 10) || 15,
    // "Investigate" tails per client spec: score outside [low, high) → manual checking.
    anomalyThresholdLow: envNum(process.env.ANOMALY_THRESHOLD_LOW, 0.01),
    anomalyThresholdHigh: envNum(process.env.ANOMALY_THRESHOLD_HIGH, 0.99),
  },
});
