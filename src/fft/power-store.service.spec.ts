import * as os from 'os';
import * as fs from 'fs/promises';
import * as path from 'path';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { PowerStoreService } from './power-store.service';
import { IDistribution } from '../common/interfaces/distribution.interface';

const distA: IDistribution = {
  prob: [0.5, 0.3, 0.2],
  support: [0, 0.1, 0.2],
  resolution: 0.1,
};

const distB: IDistribution = {
  prob: new Array(1000).fill(0).map((_, i) => (i === 500 ? 1 : 0)),
  support: [],
  resolution: 0.05,
};

async function buildService(cacheDir: string): Promise<PowerStoreService> {
  const module: TestingModule = await Test.createTestingModule({
    providers: [
      PowerStoreService,
      {
        provide: ConfigService,
        useValue: { get: jest.fn().mockReturnValue(cacheDir) },
      },
    ],
  }).compile();
  return module.get<PowerStoreService>(PowerStoreService);
}

// ---------------------------------------------------------------------------
describe('PowerStoreService — disabled (no cacheDir)', () => {
  let service: PowerStoreService;

  beforeEach(async () => {
    service = await buildService('');
  });

  it('enabled is false', () => {
    expect(service.enabled).toBe(false);
  });

  it('get returns null', async () => {
    expect(await service.get('game:0:1', 4)).toBeNull();
  });

  it('set is a no-op and does not throw', async () => {
    await expect(service.set('game:0:1', 4, distA)).resolves.not.toThrow();
  });

  it('evict is a no-op and does not throw', async () => {
    await expect(service.evict('game:0:1')).resolves.not.toThrow();
  });

  it('getStats returns empty object', async () => {
    expect(await service.getStats()).toEqual({});
  });
});

// ---------------------------------------------------------------------------
describe('PowerStoreService — enabled (with cacheDir)', () => {
  let service: PowerStoreService;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fft-store-test-'));
    service = await buildService(tmpDir);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('enabled is true', () => {
    expect(service.enabled).toBe(true);
  });

  it('get returns null on cache miss', async () => {
    expect(await service.get('game:0:1', 4)).toBeNull();
  });

  it('set + get round-trips prob array correctly', async () => {
    await service.set('game:0:1', 4, distA);
    const result = await service.get('game:0:1', 4);
    expect(result).not.toBeNull();
    expect(result!.prob.length).toBe(distA.prob.length);
    result!.prob.forEach((v, i) => expect(v).toBeCloseTo(distA.prob[i], 12));
  });

  it('set + get round-trips resolution correctly', async () => {
    await service.set('game:0:1', 4, distA);
    const result = await service.get('game:0:1', 4);
    expect(result!.resolution).toBeCloseTo(distA.resolution, 12);
  });

  it('decoded support array is empty (not persisted)', async () => {
    await service.set('game:0:1', 4, distA);
    const result = await service.get('game:0:1', 4);
    expect(result!.support).toEqual([]);
  });

  it('handles large prob arrays correctly', async () => {
    await service.set('game:0:2', 8, distB);
    const result = await service.get('game:0:2', 8);
    expect(result!.prob.length).toBe(distB.prob.length);
    expect(result!.resolution).toBeCloseTo(distB.resolution, 12);
    expect(result!.prob[500]).toBeCloseTo(1, 12);
    expect(result!.prob[0]).toBeCloseTo(0, 12);
  });

  it('set is idempotent — overwriting a key returns the new value', async () => {
    await service.set('game:0:1', 2, distA);
    await service.set('game:0:1', 2, distB);
    const result = await service.get('game:0:1', 2);
    expect(result!.prob.length).toBe(distB.prob.length);
  });

  it('set creates intermediate directories automatically', async () => {
    // No directories pre-created
    await service.set('deep:1:3', 16, distA);
    const result = await service.get('deep:1:3', 16);
    expect(result).not.toBeNull();
  });

  it('stores multiple powers independently under the same distKey', async () => {
    await service.set('game:0:1', 2, distA);
    await service.set('game:0:1', 4, distB);
    const r2 = await service.get('game:0:1', 2);
    const r4 = await service.get('game:0:1', 4);
    expect(r2!.prob.length).toBe(distA.prob.length);
    expect(r4!.prob.length).toBe(distB.prob.length);
  });

  it('get returns null for a corrupt (truncated) file', async () => {
    const file = path.join(tmpDir, 'game', '0', '1', '4.bin');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, Buffer.from([0x01, 0x02, 0x03])); // 3 bytes — too short
    expect(await service.get('game:0:1', 4)).toBeNull();
  });

  it('get returns null for an empty file', async () => {
    const file = path.join(tmpDir, 'game', '0', '1', '8.bin');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, Buffer.alloc(0));
    expect(await service.get('game:0:1', 8)).toBeNull();
  });

  // ---- evict ---

  it('evict removes all powers for the given distKey', async () => {
    await service.set('game:0:1', 2, distA);
    await service.set('game:0:1', 4, distA);
    await service.evict('game:0:1');
    expect(await service.get('game:0:1', 2)).toBeNull();
    expect(await service.get('game:0:1', 4)).toBeNull();
  });

  it('evict does not affect powers for a different distKey', async () => {
    await service.set('game:0:1', 4, distA);
    await service.set('game:0:2', 4, distB);
    await service.evict('game:0:1');
    expect(await service.get('game:0:2', 4)).not.toBeNull();
  });

  it('evict on a non-existent key is a no-op', async () => {
    await expect(service.evict('nonexistent:0:1')).resolves.not.toThrow();
  });

  // ---- getStats ---

  it('getStats returns empty object when cache is empty', async () => {
    expect(await service.getStats()).toEqual({});
  });

  it('getStats returns correct powers after set', async () => {
    await service.set('game:0:1', 2, distA);
    await service.set('game:0:1', 4, distA);
    await service.set('game:0:1', 8, distA);
    const stats = await service.getStats();
    expect(stats['game:0:1']).toEqual([2, 4, 8]);
  });

  it('getStats lists powers in ascending order', async () => {
    await service.set('game:0:1', 8, distA);
    await service.set('game:0:1', 2, distA);
    await service.set('game:0:1', 4, distA);
    const stats = await service.getStats();
    expect(stats['game:0:1']).toEqual([2, 4, 8]);
  });

  it('getStats aggregates multiple distKeys', async () => {
    await service.set('g1:0:1', 4, distA);
    await service.set('g2:1:2', 8, distA);
    const stats = await service.getStats();
    expect(stats['g1:0:1']).toEqual([4]);
    expect(stats['g2:1:2']).toEqual([8]);
  });

  it('getStats excludes .tmp files and non-.bin files', async () => {
    await service.set('game:0:1', 4, distA);
    // plant a stray file alongside the .bin
    const stray = path.join(tmpDir, 'game', '0', '1', '4.bin.tmp');
    await fs.writeFile(stray, Buffer.alloc(0));
    const stats = await service.getStats();
    expect(stats['game:0:1']).toEqual([4]);
  });

  it('getStats reflects eviction', async () => {
    await service.set('game:0:1', 4, distA);
    await service.evict('game:0:1');
    expect(await service.getStats()).toEqual({});
  });

  it('concurrent set() of the same key round-trips and leaves no stray .tmp', async () => {
    // Two worker threads (or the sync path racing a thread) writing the same
    // power must not collide on a shared temp file. With per-write unique temp
    // paths the final .bin decodes correctly and no .tmp is orphaned.
    await Promise.all(
      Array.from({ length: 20 }, () => service.set('game:0:1', 4, distB)),
    );

    const result = await service.get('game:0:1', 4);
    expect(result).not.toBeNull();
    expect(result!.prob.length).toBe(distB.prob.length);
    result!.prob.forEach((v, i) => expect(v).toBeCloseTo(distB.prob[i], 12));

    const files = await fs.readdir(path.join(tmpDir, 'game', '0', '1'));
    expect(files).toEqual(['4.bin']);
  });
});
