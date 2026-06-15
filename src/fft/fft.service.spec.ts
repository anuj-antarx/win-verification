import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { FftService } from './fft.service';
import { PowerStoreService } from './power-store.service';
import { IDistribution } from '../common/interfaces/distribution.interface';

// ---------------------------------------------------------------------------
// Lightweight in-memory stand-in for PowerStoreService.
// Used so FftService tests remain fast and hermetic while still exercising
// the full cache-hit / cache-miss / eviction logic.
// ---------------------------------------------------------------------------
class InMemoryPowerStore {
  private readonly store = new Map<string, Map<number, IDistribution>>();

  get enabled(): boolean { return true; }

  async get(distKey: string, power: number): Promise<IDistribution | null> {
    return this.store.get(distKey)?.get(power) ?? null;
  }

  async set(distKey: string, power: number, dist: IDistribution): Promise<void> {
    if (!this.store.has(distKey)) this.store.set(distKey, new Map());
    this.store.get(distKey)!.set(power, dist);
  }

  async evict(distKey: string): Promise<void> {
    this.store.delete(distKey);
  }

  async getStats(): Promise<Record<string, number[]>> {
    const stats: Record<string, number[]> = {};
    for (const [key, powers] of this.store.entries()) {
      stats[key] = [...powers.keys()].sort((a, b) => a - b);
    }
    return stats;
  }
}

describe('FftService', () => {
  let service: FftService;
  let mockPowerStore: InMemoryPowerStore;

  beforeEach(async () => {
    mockPowerStore = new InMemoryPowerStore();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FftService,
        { provide: PowerStoreService, useValue: mockPowerStore },
        {
          provide: ConfigService,
          useValue: { get: jest.fn().mockReturnValue(500_000) },
        },
      ],
    }).compile();

    service = module.get<FftService>(FftService);
    // Trigger onModuleInit to set maxDistSize and load the native addon (which
    // must be built — `npm run build:native`; there is no JS fallback).
    await service.onModuleInit();
  });

  const distA: IDistribution = { prob: [0.5, 0.3, 0.2], support: [0, 0.1, 0.2], resolution: 0.1 };
  const distB: IDistribution = { prob: [0.4, 0.4, 0.2], support: [0, 0.1, 0.2], resolution: 0.1 };

  // ---------------------------------------------------------------------------
  describe('convolve', () => {
    it('result length = a.length + b.length - 1', () => {
      const result = service.convolve(distA, distB);
      expect(result.prob.length).toBe(distA.prob.length + distB.prob.length - 1);
    });

    it('all probability values are non-negative', () => {
      const result = service.convolve(distA, distB);
      result.prob.forEach((p) => expect(p).toBeGreaterThanOrEqual(0));
    });

    it('total probability ≈ 1 when both inputs are normalised', () => {
      const result = service.convolve(distA, distB);
      expect(result.prob.reduce((a, b) => a + b, 0)).toBeCloseTo(1.0, 6);
    });

    it('resolution = max of both inputs', () => {
      const d1: IDistribution = { prob: [0.5, 0.5], support: [0, 0.1], resolution: 0.1 };
      const d2: IDistribution = { prob: [0.5, 0.5], support: [0, 0.2], resolution: 0.2 };
      expect(service.convolve(d1, d2).resolution).toBe(0.2);
    });

    it('support array has same length as prob', () => {
      const result = service.convolve(distA, distB);
      expect(result.support.length).toBe(result.prob.length);
    });

    it('delta * delta = delta shifted by 0', () => {
      const delta: IDistribution = { prob: [1, 0], support: [0, 0.1], resolution: 0.1 };
      const result = service.convolve(delta, delta);
      expect(result.prob[0]).toBeCloseTo(1, 6);
      expect(result.prob[1]).toBeCloseTo(0, 6);
    });

    it('handles large inputs natively (no JS fallback size limit)', () => {
      const big: IDistribution = {
        prob: new Array(2001).fill(1 / 2001),
        support: [],
        resolution: 0.1,
      };
      expect(() => service.convolve(big, distA)).not.toThrow();
    });
  });

  // ---------------------------------------------------------------------------
  describe('convolveK', () => {
    it('convolveK(dist, 0) returns the same object', async () => {
      expect(await service.convolveK(distA, 0)).toBe(distA);
    });

    it('convolveK(dist, 1) returns the same object', async () => {
      expect(await service.convolveK(distA, 1)).toBe(distA);
    });

    it('convolveK(dist, 2) equals convolve(dist, dist)', async () => {
      const expected = service.convolve(distA, distA);
      const result = await service.convolveK(distA, 2);
      expect(result.prob.length).toBe(expected.prob.length);
      result.prob.forEach((v, i) => expect(v).toBeCloseTo(expected.prob[i], 8));
    });

    it('convolveK(dist, 4) has length 4*(n-1)+1', async () => {
      const n = distA.prob.length;
      expect((await service.convolveK(distA, 4)).prob.length).toBe(4 * (n - 1) + 1);
    });

    it('convolveK(dist, 3) has length 3*(n-1)+1', async () => {
      const n = distA.prob.length;
      expect((await service.convolveK(distA, 3)).prob.length).toBe(3 * (n - 1) + 1);
    });

    it('convolveK(dist, 13) has length 13*(n-1)+1', async () => {
      const n = distA.prob.length;
      expect((await service.convolveK(distA, 13)).prob.length).toBe(13 * (n - 1) + 1);
    });

    it('probability sum ≈ 1 for k=8', async () => {
      const result = await service.convolveK(distA, 8);
      expect(result.prob.reduce((a, b) => a + b, 0)).toBeCloseTo(1.0, 4);
    });
  });

  // ---------------------------------------------------------------------------
  describe('power cache (via PowerStoreService)', () => {
    it('getPowerCacheStats returns empty object before any keyed call', async () => {
      expect(await service.getPowerCacheStats()).toEqual({});
    });

    it('cached powers appear in stats after convolveK with distKey', async () => {
      await service.convolveK(distA, 4, 'game:0:1');
      const stats = await service.getPowerCacheStats();
      expect(stats['game:0:1']).toBeDefined();
      // k=4 requires building powers 2 and 4
      expect(stats['game:0:1']).toContain(2);
      expect(stats['game:0:1']).toContain(4);
    });

    it('second call with same distKey reuses cached powers (result still correct)', async () => {
      const first = await service.convolveK(distA, 4, 'game:0:1');
      const second = await service.convolveK(distA, 4, 'game:0:1');
      expect(second.prob.length).toBe(first.prob.length);
      second.prob.forEach((v, i) => expect(v).toBeCloseTo(first.prob[i], 8));
    });

    it('higher k reuses lower powers already cached', async () => {
      await service.convolveK(distA, 4, 'game:0:2');  // stores powers 2 and 4
      const spy = jest.spyOn(service, 'convolve');
      await service.convolveK(distA, 8, 'game:0:2');  // should only compute power 8
      // Without the cache, building powers 2, 4, 8 and combining = 3+ calls.
      // With cache, only one call is needed to build power 8 from cached power 4.
      expect(spy.mock.calls.length).toBeLessThan(4);
    });

    it('evictDistribution removes the key from stats', async () => {
      await service.convolveK(distA, 4, 'game:0:3');
      expect((await service.getPowerCacheStats())['game:0:3']).toBeDefined();
      await service.evictDistribution('game:0:3');
      expect((await service.getPowerCacheStats())['game:0:3']).toBeUndefined();
    });

    it('evictDistribution on unknown key resolves without error', async () => {
      await expect(service.evictDistribution('nonexistent')).resolves.not.toThrow();
    });

    it('convolveK without distKey does not pollute the cache', async () => {
      await service.convolveK(distA, 4);
      expect(await service.getPowerCacheStats()).toEqual({});
    });
  });
});
