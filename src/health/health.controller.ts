import { Controller, Get } from '@nestjs/common';

/** Liveness/readiness payload for Kubernetes probes. */
export interface HealthStatus {
  status: 'ok';
  uptime: number;
}

/**
 * Minimal health endpoint used by the HTTP deployment's liveness and readiness
 * probes. Intentionally dependency-free so it reports process liveness without
 * coupling to Mongo/Redis availability.
 */
@Controller('health')
export class HealthController {
  /** @returns `{ status: 'ok', uptime }` with process uptime in seconds. */
  @Get()
  check(): HealthStatus {
    return { status: 'ok', uptime: process.uptime() };
  }
}
