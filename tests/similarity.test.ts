import { describe, it, expect } from 'vitest';
import { groupSimilarImages, hammingDistance, maxSimilarDistance } from '../src/filters';
import type Core from '../src/gptk-core';
import type { MediaItem } from '../src/types';
import { makeItem } from './fixtures';

type HashedMediaItem = MediaItem & { hash: bigint };

const runningCore = (): Core => ({ isProcessRunning: true }) as unknown as Core;

// ─── Reference implementation ───────────────────────────────────────

// The Hamming distance used before the speed-up, one bit at a time.
function referenceHammingDistance(hash1: bigint, hash2: bigint): number {
  let xor = hash1 ^ hash2;
  let distance = 0;
  while (xor !== 0n) {
    distance += Number(xor & 1n);
    xor >>= 1n;
  }
  return distance;
}

// Same count, faster for the O(n²) reference scan below.
function referencePopcount(hash1: bigint, hash2: bigint): number {
  return (hash1 ^ hash2).toString(2).split('1').length - 1;
}

// A copy of groupSimilarImages before the speed-up (all leaders scanned in creation order),
// without the stop check and event-loop yields.
function referenceGroupSimilarImages(
  imageHashes: HashedMediaItem[],
  similarityThreshold: number,
  hashSize = 8
): HashedMediaItem[][] {
  const groups: HashedMediaItem[][] = [];
  for (const image of imageHashes) {
    let addedToGroup = false;
    for (const group of groups) {
      const distance = referencePopcount(image.hash, group[0].hash);
      const maxPossibleDistance = hashSize * hashSize;
      const similarity = 1 - distance / maxPossibleDistance;
      if (similarity >= similarityThreshold) {
        group.push(image);
        addedToGroup = true;
        break;
      }
    }
    if (!addedToGroup) groups.push([image]);
  }
  return groups.filter((group) => group.length > 1);
}

// ─── Test data ───────────────────────────────────────────────────────

// mulberry32: small seeded PRNG so failures are reproducible.
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomHash(rand: () => number, bits: number, density = 0.5): bigint {
  let hash = 0n;
  for (let b = 0; b < bits; b++) {
    if (rand() < density) hash |= 1n << BigInt(b);
  }
  return hash;
}

function flipBits(rand: () => number, hash: bigint, bits: number, flips: number): bigint {
  const positions = new Set<number>();
  while (positions.size < Math.min(flips, bits)) positions.add(Math.floor(rand() * bits));
  for (const p of positions) hash ^= 1n << BigInt(p);
  return hash;
}

/**
 * Random hashes mixed with exact duplicates and near-duplicates of earlier hashes (leaders or not,
 * so chains form). Some near-duplicates sit exactly on, and just past, the boundary of each tested
 * threshold.
 */
function makeHashes(seed: number, count: number, hashSize: number, density = 0.5): HashedMediaItem[] {
  const rand = prng(seed);
  const bits = hashSize * hashSize;
  const boundaries = [0.5, 0.8, 0.9, 0.95, 1].flatMap((t) => {
    const d = maxSimilarDistance(bits, t);
    return [d, d + 1];
  });
  const hashes: bigint[] = [];
  for (let i = 0; i < count; i++) {
    const r = rand();
    if (hashes.length === 0 || r < 0.4) {
      hashes.push(randomHash(rand, bits, density));
    } else {
      const source = hashes[Math.floor(rand() * hashes.length)];
      let flips: number;
      if (r < 0.5) flips = 0;
      else if (r < 0.75) flips = boundaries[Math.floor(rand() * boundaries.length)];
      else flips = Math.floor(rand() * rand() * bits * 0.6);
      hashes.push(flipBits(rand, source, bits, Math.max(0, flips)));
    }
  }
  return hashes.map((hash, i) => ({ ...makeItem({ mediaKey: `key-${i}` }), hash }));
}

const keys = (groups: HashedMediaItem[][]): string[][] => groups.map((g) => g.map((item) => item.mediaKey));

// ─── Tests ───────────────────────────────────────────────────────────

describe('hammingDistance (fast popcount)', () => {
  it('returns Infinity for null hashes', () => {
    expect(hammingDistance(null, 5n)).toBe(Infinity);
    expect(hammingDistance(5n, null)).toBe(Infinity);
  });

  it('returns 0 for identical wide hashes', () => {
    const rand = prng(1);
    const hash = randomHash(rand, 1024);
    expect(hammingDistance(hash, hash)).toBe(0);
  });

  it('counts every bit when all bits differ', () => {
    for (const bits of [1, 31, 32, 33, 64, 100, 256, 1024]) {
      const all = (1n << BigInt(bits)) - 1n;
      expect(hammingDistance(all, 0n)).toBe(bits);
      expect(hammingDistance(0n, all)).toBe(bits);
    }
  });

  it('matches the bit-by-bit count on random hashes', () => {
    const rand = prng(2);
    for (let i = 0; i < 200; i++) {
      const bits = [64, 256, 1024, 70][i % 4];
      const a = randomHash(rand, bits, rand());
      const b = randomHash(rand, bits, rand());
      expect(hammingDistance(a, b)).toBe(referenceHammingDistance(a, b));
      expect(referencePopcount(a, b)).toBe(referenceHammingDistance(a, b));
    }
  });
});

describe('maxSimilarDistance', () => {
  it('agrees with the similarity comparison at every distance', () => {
    const thresholds = [0, 0.01, 0.1, 0.3, 0.5, 0.7, 0.8, 0.82, 0.9, 0.95, 0.97, 0.99, 1, 1.5, -0.5];
    for (const bits of [64, 256, 1024]) {
      for (const t of thresholds) {
        const max = maxSimilarDistance(bits, t);
        for (let d = 0; d <= bits; d++) {
          expect(d <= max, `bits=${bits} threshold=${t} distance=${d}`).toBe(1 - d / bits >= t);
        }
      }
    }
  });

  it('handles float rounding at the boundary', () => {
    // 1 - 6/64 = 0.90625, 1 - 7/64 = 0.890625
    expect(maxSimilarDistance(64, 0.9)).toBe(6);
    // 1 - 12/64 = 0.8125, 1 - 13/64 = 0.796875
    expect(maxSimilarDistance(64, 0.8)).toBe(12);
    // (1 - 0.95) * 1024 = 51.19999999999995 in floating point; 1 - 51/1024 >= 0.95 holds
    expect(maxSimilarDistance(1024, 0.95)).toBe(51);
    // (1 - 0.9) * 256 = 25.599999999999998; 1 - 25/256 = 0.90234375
    expect(maxSimilarDistance(256, 0.9)).toBe(25);
    expect(maxSimilarDistance(64, 1)).toBe(0);
    expect(maxSimilarDistance(64, 1.01)).toBe(-1);
  });
});

describe('groupSimilarImages', () => {
  const thresholds = [0.5, 0.8, 0.9, 0.95, 1.0];
  const cases = [
    { hashSize: 8, count: 1500 },
    { hashSize: 16, count: 600 },
    { hashSize: 32, count: 300 },
  ];

  for (const { hashSize, count } of cases) {
    for (const threshold of thresholds) {
      it(`matches the linear scan (hashSize ${hashSize}, threshold ${threshold})`, async () => {
        for (const [seed, density] of [
          [hashSize * 1000 + threshold * 100, 0.5],
          [hashSize * 1000 + threshold * 100 + 1, 0.1], // biased bits: crowded buckets
        ]) {
          const items = makeHashes(seed, count, hashSize, density);
          const expected = keys(referenceGroupSimilarImages(items, threshold, hashSize));
          const actual = keys(await groupSimilarImages(items, threshold, hashSize, runningCore()));
          expect(actual).toEqual(expected);
          expect(expected.length).toBeGreaterThan(0);
        }
      }, 30000);
    }
  }

  it('matches the linear scan for other thresholds, including linear-scan fallbacks', async () => {
    const items = makeHashes(7, 800, 8);
    for (const threshold of [0, 0.3, 0.6, 0.7, 0.75, 0.82, 0.85, 0.97, 0.99, 1.2, -1]) {
      const expected = keys(referenceGroupSimilarImages(items, threshold, 8));
      const actual = keys(await groupSimilarImages(items, threshold, 8, runningCore()));
      expect(actual, `threshold ${threshold}`).toEqual(expected);
    }
  }, 30000);

  it('matches the linear scan when hashes have bits above hashSize²', async () => {
    const rand = prng(11);
    const items = makeHashes(12, 400, 8).map((item, i) => ({
      ...item,
      hash: i % 3 === 0 ? item.hash | (randomHash(rand, 40) << 64n) : item.hash,
    }));
    for (const threshold of [0.5, 0.9, 1]) {
      const expected = keys(referenceGroupSimilarImages(items, threshold, 8));
      const actual = keys(await groupSimilarImages(items, threshold, 8, runningCore()));
      expect(actual).toEqual(expected);
    }
  });

  it('keeps the float boundary in a partial final word (hashSize 9)', async () => {
    // 81 bits: words 0-1 are full, word 2 holds bits 64-80. At threshold 1 - 3/81 a distance of 3
    // is similar, but Math.floor((1 - threshold) * 81) rounds the cutoff down to 2.
    const threshold = 1 - 3 / 81;
    expect(Math.floor((1 - threshold) * 81)).toBe(2);
    const item = (key: string, hash: bigint): HashedMediaItem => ({ ...makeItem({ mediaKey: key }), hash });
    const leader = item('leader', 0n);
    const threeBits = item('three', (1n << 78n) | (1n << 79n) | (1n << 80n));
    const fourBits = item('four', (1n << 77n) | (1n << 78n) | (1n << 79n) | (1n << 80n));
    const items = [leader, threeBits, fourBits];

    const expected = keys(referenceGroupSimilarImages(items, threshold, 9));
    expect(expected).toEqual([['leader', 'three']]);
    expect(keys(await groupSimilarImages(items, threshold, 9, runningCore()))).toEqual(expected);
  });

  it('handles empty input', async () => {
    expect(await groupSimilarImages([], 0.9, 8, runningCore())).toEqual([]);
  });

  it('stops when the process is stopped', async () => {
    const items = makeHashes(3, 100, 8);
    const core = { isProcessRunning: false } as unknown as Core;
    expect(await groupSimilarImages(items, 0.9, 8, core)).toEqual([]);
  });

  it('groups 45k random 64-bit hashes quickly', async () => {
    const rand = prng(45000);
    const items: HashedMediaItem[] = Array.from({ length: 45000 }, (_, i) => ({
      ...makeItem({ mediaKey: `key-${i}` }),
      hash: randomHash(rand, 64),
    }));
    const start = performance.now();
    await groupSimilarImages(items, 0.9, 8, runningCore());
    const elapsed = performance.now() - start;
    console.log(`groupSimilarImages: 45000 random 64-bit hashes at 0.9 in ${elapsed.toFixed(0)} ms`);
    // Generous bound: the old linear scan took minutes to hours here.
    expect(elapsed).toBeLessThan(30000);
  }, 60000);
});
