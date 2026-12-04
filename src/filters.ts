import log from './ui/logic/log';
import { defer, allOrFirstError } from './utils/helpers';
import type { MediaItem, Filter } from './types';
import type Core from './gptk-core';

export function fileNameFilter(mediaItems: MediaItem[], filter: Filter): MediaItem[] {
  log('Filtering by filename');
  const regex = new RegExp(filter.fileNameRegex ?? '');
  let result = mediaItems;
  if (filter.fileNameMatchType === 'include') result = mediaItems.filter((item) => regex.test(item.fileName ?? ''));
  else if (filter.fileNameMatchType === 'exclude') result = mediaItems.filter((item) => !regex.test(item.fileName ?? ''));
  log(`Item count after filtering: ${result.length}`);
  return result;
}

export function descriptionFilter(mediaItems: MediaItem[], filter: Filter): MediaItem[] {
  log('Filtering by description');
  const regex = new RegExp(filter.descriptionRegex ?? '');
  let result = mediaItems;
  if (filter.descriptionMatchType === 'include') result = mediaItems.filter((item) => regex.test(item.descriptionFull ?? ''));
  else if (filter.descriptionMatchType === 'exclude') result = mediaItems.filter((item) => !regex.test(item.descriptionFull ?? ''));
  log(`Item count after filtering: ${result.length}`);
  return result;
}

export function sizeFilter(mediaItems: MediaItem[], filter: Filter): MediaItem[] {
  log('Filtering by size');
  let result = mediaItems;
  const maxSize = parseInt(filter.higherBoundarySize ?? '0');
  const minSize = parseInt(filter.lowerBoundarySize ?? '0');
  // An item with no known size can't be shown to be below or above a bound, so it never passes one.
  if (maxSize > 0) {
    result = result.filter((item) => typeof item.size === 'number' && item.size < maxSize);
  }
  if (minSize > 0) {
    result = result.filter((item) => typeof item.size === 'number' && item.size > minSize);
  }
  log(`Item count after filtering: ${result.length}`);
  return result;
}

export function resolutionFilter(mediaItems: MediaItem[], filter: Filter): MediaItem[] {
  log('Filtering by resolution');
  let result = mediaItems;
  const minW = parseInt(filter.minWidth ?? '0');
  const maxW = parseInt(filter.maxWidth ?? '0');
  const minH = parseInt(filter.minHeight ?? '0');
  const maxH = parseInt(filter.maxHeight ?? '0');
  // Unknown dimensions never pass a bound (the min bounds already rejected them via `?? 0`).
  if (minW > 0) result = result.filter((item) => typeof item.resWidth === 'number' && item.resWidth >= minW);
  if (maxW > 0) result = result.filter((item) => typeof item.resWidth === 'number' && item.resWidth <= maxW);
  if (minH > 0) result = result.filter((item) => typeof item.resHeight === 'number' && item.resHeight >= minH);
  if (maxH > 0) result = result.filter((item) => typeof item.resHeight === 'number' && item.resHeight <= maxH);
  log(`Item count after filtering: ${result.length}`);
  return result;
}

export function durationFilter(mediaItems: MediaItem[], filter: Filter): MediaItem[] {
  log('Filtering by duration');
  let result = mediaItems;
  const minDuration = parseFloat(filter.minDuration ?? '');
  const maxDuration = parseFloat(filter.maxDuration ?? '');

  if (!isNaN(minDuration)) {
    result = result.filter((item) => item.duration !== undefined && item.duration >= minDuration * 1000);
  }
  if (!isNaN(maxDuration)) {
    result = result.filter((item) => item.duration !== undefined && item.duration <= maxDuration * 1000);
  }

  log(`Item count after filtering: ${result.length}`);
  return result;
}

export function qualityFilter(mediaItems: MediaItem[], filter: Filter): MediaItem[] {
  log('Filtering by quality');
  let result = mediaItems;
  // An item whose quality is unknown matches neither choice.
  if (filter.quality === 'original') result = mediaItems.filter((item) => item.isOriginalQuality === true);
  else if (filter.quality === 'storage-saver') result = mediaItems.filter((item) => item.isOriginalQuality === false);
  log(`Item count after filtering: ${result.length}`);
  return result;
}

export function spaceFilter(mediaItems: MediaItem[], filter: Filter): MediaItem[] {
  log('Filtering by space');
  let result = mediaItems;
  // An item whose storage use is unknown matches neither choice.
  if (filter.space === 'consuming') result = mediaItems.filter((item) => item.takesUpSpace === true);
  else if (filter.space === 'non-consuming') result = mediaItems.filter((item) => item.takesUpSpace === false);
  log(`Item count after filtering: ${result.length}`);
  return result;
}

export function filterByDate(mediaItems: MediaItem[], filter: Filter): MediaItem[] {
  log('Filtering by date');
  let lowerBoundaryDate = new Date(filter.lowerBoundaryDate ?? '').getTime();
  let higherBoundaryDate = new Date(filter.higherBoundaryDate ?? '').getTime();

  lowerBoundaryDate = isNaN(lowerBoundaryDate) ? -Infinity : lowerBoundaryDate;
  higherBoundaryDate = isNaN(higherBoundaryDate) ? Infinity : higherBoundaryDate;

  let result = mediaItems;

  if (filter.intervalType === 'include') {
    if (filter.dateType === 'taken') {
      result = mediaItems.filter((item) => item.timestamp >= lowerBoundaryDate && item.timestamp <= higherBoundaryDate);
    } else if (filter.dateType === 'uploaded') {
      result = mediaItems.filter((item) => item.creationTimestamp >= lowerBoundaryDate && item.creationTimestamp <= higherBoundaryDate);
    }
  } else if (filter.intervalType === 'exclude') {
    if (filter.dateType === 'taken') {
      result = mediaItems.filter((item) => item.timestamp < lowerBoundaryDate || item.timestamp > higherBoundaryDate);
    } else if (filter.dateType === 'uploaded') {
      result = mediaItems.filter((item) => item.creationTimestamp < lowerBoundaryDate || item.creationTimestamp > higherBoundaryDate);
    }
  }
  log(`Item count after filtering: ${result.length}`);
  return result;
}

export function filterByMediaType(mediaItems: MediaItem[], filter: Filter): MediaItem[] {
  log('Filtering by media type');
  let result = mediaItems;
  if (filter.type === 'video') result = mediaItems.filter((item) => item.duration);
  else if (filter.type === 'image') result = mediaItems.filter((item) => !item.duration);
  else if (filter.type === 'live') result = mediaItems.filter((item) => item.isLivePhoto);
  log(`Item count after filtering: ${result.length}`);
  return result;
}

export function filterFavorite(mediaItems: MediaItem[], filter: Filter): MediaItem[] {
  log('Filtering favorites');
  let result = mediaItems;
  if (filter.favorite === 'true') {
    result = mediaItems.filter((item) => item.isFavorite !== false);
  } else if (filter.favorite === 'false' || filter.excludeFavorites) {
    result = mediaItems.filter((item) => item.isFavorite !== true);
  }
  log(`Item count after filtering: ${result.length}`);
  return result;
}

function toDecimalDegrees(microDeg: number): number {
  // Values > 360 or < -360 are clearly microdegrees
  return Math.abs(microDeg) > 360 ? microDeg / 1e7 : microDeg;
}

export function filterByLocation(mediaItems: MediaItem[], filter: Filter): MediaItem[] {
  log('Filtering by location');
  let result = mediaItems;
  if (filter.hasLocation === 'true') {
    result = result.filter((item) => item.geoLocation?.coordinates?.length);
  } else if (filter.hasLocation === 'false') {
    result = result.filter((item) => !item.geoLocation?.coordinates?.length);
  }

  const south = parseFloat(filter.boundSouth ?? '');
  const west = parseFloat(filter.boundWest ?? '');
  const north = parseFloat(filter.boundNorth ?? '');
  const east = parseFloat(filter.boundEast ?? '');
  const hasBounds = !isNaN(south) && !isNaN(west) && !isNaN(north) && !isNaN(east);

  if (hasBounds) {
    log(`Filtering by bounding box: S${south} W${west} N${north} E${east}`);
    result = result.filter((item) => {
      const coords = item.geoLocation?.coordinates;
      if (!coords?.length) return false;
      const lat = toDecimalDegrees(coords[0]);
      const lng = toDecimalDegrees(coords[1]);
      if (lat < south || lat > north) return false;
      // Handle boxes that cross the antimeridian (west > east)
      if (west <= east) {
        return lng >= west && lng <= east;
      } else {
        return lng >= west || lng <= east;
      }
    });
  }

  log(`Item count after filtering: ${result.length}`);
  return result;
}

export function filterOwned(mediaItems: MediaItem[], filter: Filter): MediaItem[] {
  log('Filtering owned');
  let result = mediaItems;
  if (filter.owned === 'true') {
    result = mediaItems.filter((item) => item.isOwned !== false);
  } else if (filter.owned === 'false') {
    result = mediaItems.filter((item) => item.isOwned !== true);
  }
  log(`Item count after filtering: ${result.length}`);
  return result;
}

export function filterByUploadStatus(mediaItems: MediaItem[], filter: Filter): MediaItem[] {
  log('Filtering by upload status');
  let result = mediaItems;
  if (filter.uploadStatus === 'full') {
    result = mediaItems.filter((item) => item.isPartialUpload === false);
  } else if (filter.uploadStatus === 'partial') {
    result = mediaItems.filter((item) => item.isPartialUpload === true);
  }
  log(`Item count after filtering: ${result.length}`);
  return result;
}

export function filterArchived(mediaItems: MediaItem[], filter: Filter): MediaItem[] {
  log('Filtering archived');
  let result = mediaItems;
  if (filter.archived === 'true') {
    result = mediaItems.filter((item) => item.isArchived !== false);
  } else if (filter.archived === 'false') {
    result = mediaItems.filter((item) => item.isArchived !== true);
  }
  log(`Item count after filtering: ${result.length}`);
  return result;
}

async function processBatch<T, R>(
  items: T[],
  processFn: (item: T) => Promise<R | null>,
  batchSize = 5,
  core: Core
): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    if (!core.isProcessRunning) return results;

    const batch = items.slice(i, i + batchSize);
    const batchResults = await allOrFirstError(
      batch.map((item) => {
        if (!core.isProcessRunning) return Promise.resolve(null);
        return processFn(item);
      })
    );
    for (const r of batchResults) {
      if (r !== null) results.push(r);
    }
    await defer(() => {});
  }
  return results;
}

// This being a userscript prevents it from using web workers.
async function generateImageHash(hashSize: number, blob: Blob, core: Core): Promise<bigint | null> {
  if (!blob) return null;
  if (!core.isProcessRunning) return null;

  const img = new Image();
  const url = URL.createObjectURL(blob);
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = reject;
    img.src = url;
  });

  if (!core.isProcessRunning) {
    URL.revokeObjectURL(url);
    return null;
  }

  await defer(() => {});

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  canvas.width = hashSize + 1;
  canvas.height = hashSize;

  ctx.drawImage(img, 0, 0, hashSize + 1, hashSize);
  URL.revokeObjectURL(url);

  if (!core.isProcessRunning) return null;

  const imageData = ctx.getImageData(0, 0, hashSize + 1, hashSize);
  const pixels = imageData.data;

  return await defer(() => {
    let hash = 0n;

    for (let y = 0; y < hashSize; y++) {
      for (let x = 0; x < hashSize; x++) {
        const pos = (y * (hashSize + 1) + x) * 4;
        const nextPos = (y * (hashSize + 1) + x + 1) * 4;

        const gray1 = 0.299 * pixels[pos] + 0.587 * pixels[pos + 1] + 0.114 * pixels[pos + 2];
        const gray2 = 0.299 * pixels[nextPos] + 0.587 * pixels[nextPos + 1] + 0.114 * pixels[nextPos + 2];

        if (gray1 > gray2) {
          hash |= 1n << BigInt(y * hashSize + x);
        }
      }
    }

    return hash;
  });
}

/** Number of set bits in a 32-bit integer (SWAR popcount). */
function popcount32(x: number): number {
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  x = (x + (x >>> 4)) & 0x0f0f0f0f;
  return Math.imul(x, 0x01010101) >>> 24;
}

export function hammingDistance(hash1: bigint | null, hash2: bigint | null): number {
  if (hash1 === null || hash2 === null) return Infinity;

  let xor = hash1 ^ hash2;
  // Hashes are non-negative; a negative XOR would never shift down to 0.
  if (xor < 0n) throw new RangeError('hammingDistance expects non-negative hashes');

  let distance = 0;
  while (xor !== 0n) {
    distance += popcount32(Number(xor & 0xffffffffn));
    xor >>= 32n;
  }

  return distance;
}

/**
 * Largest Hamming distance that still counts as similar: the largest integer `d` in `[0, maxBits]`
 * with `1 - d / bits >= similarityThreshold`, or -1 if there is none. It evaluates the same float
 * expression the comparison has always used, so `similarity >= threshold` and `distance <= result`
 * agree for every integer distance, whatever the rounding. Similarity only drops as the distance
 * grows, so the matching distances are a prefix of `0..maxBits`.
 */
export function maxSimilarDistance(bits: number, similarityThreshold: number, maxBits = bits): number {
  let distance = -1;
  while (distance < maxBits && 1 - (distance + 1) / bits >= similarityThreshold) distance++;
  return distance;
}

/** Reads `length` (1..32) bits starting at bit `start` of the hash stored at `words[base..]`. */
function readBits(words: Uint32Array, base: number, start: number, length: number): number {
  const word = start >>> 5;
  const shift = start & 31;
  let value = words[base + word] >>> shift;
  if (shift + length > 32) value |= words[base + word + 1] << (32 - shift);
  return length === 32 ? value >>> 0 : (value & ((1 << length) - 1)) >>> 0;
}

/** Bucket key for bits `[start, end)` of a hash: the bits themselves, or an FNV-1a fold when wider than 32. */
function chunkKey(words: Uint32Array, base: number, start: number, end: number): number {
  if (end - start <= 32) return readBits(words, base, start, end - start);
  let key = 0x811c9dc5;
  for (let pos = start; pos < end; pos += 32) {
    key = Math.imul(key ^ readBits(words, base, pos, Math.min(32, end - pos)), 0x01000193) >>> 0;
  }
  return key;
}

/**
 * Bucketing only pays off when chunk values are rare. For uniformly random hashes, an image's
 * `chunks` lookups return about `chunks / 2^chunkWidth` of all group leaders (counting repeats).
 * Buckets are used only while that is at most this fraction; beyond it the map lookups and
 * bookkeeping cost about as much as they save, so grouping falls back to the linear scan.
 * For 64-bit hashes this means chunks of at least 5 bits, i.e. thresholds of about 0.82 and up.
 */
const MAX_BUCKET_HIT_FRACTION = 0.5;
const YIELD_INTERVAL_MS = 50;
const PROGRESS_LOG_INTERVAL_MS = 3000;

type HashedMediaItem = MediaItem & { hash: bigint };

/**
 * Greedy leader clustering: each image, in input order, joins the earliest-created group whose
 * first image (leader) is within `similarityThreshold`, or starts a new group. Returns the groups
 * with more than one image.
 *
 * Checking every leader is O(n²) when most images are unique, so leaders are indexed by chunks of
 * their hash. Split into `maxDistance + 1` disjoint chunks, two hashes that differ in at most
 * `maxDistance` bits agree exactly on at least one chunk (pigeonhole), so only leaders that share
 * a chunk with the image can match. Taking the smallest matching group index among them gives
 * the same groups as checking every leader in order.
 */
export async function groupSimilarImages(
  imageHashes: HashedMediaItem[],
  similarityThreshold: number,
  hashSize = 8,
  core: Core
): Promise<HashedMediaItem[][]> {
  const count = imageHashes.length;
  const bits = hashSize * hashSize;
  if (!core.isProcessRunning) return [];

  // Pack every hash into 32-bit words once, so comparisons never touch BigInt.
  // Large inputs take a while (45k × 32 words at hashSize 32), so keep yielding and honor Stop.
  let wordsPerHash = Math.max(1, Math.ceil(bits / 32));
  let spanBits = bits; // Bits in which hashes can differ; every hash is zero above this.
  for (const { hash } of imageHashes) {
    if (hash < 0n) throw new RangeError('groupSimilarImages expects non-negative hashes');
    if (hash >> BigInt(spanBits) !== 0n) {
      while (hash >> BigInt(wordsPerHash * 32) !== 0n) wordsPerHash++;
      spanBits = wordsPerHash * 32;
    }
  }
  const words = new Uint32Array(count * wordsPerHash);
  let packYield = performance.now();
  for (let i = 0; i < count; i++) {
    if ((i & 255) === 0 && i > 0 && performance.now() - packYield >= YIELD_INTERVAL_MS) {
      await defer(() => {});
      if (!core.isProcessRunning) return [];
      packYield = performance.now();
    }
    let hash = imageHashes[i].hash;
    for (let w = 0; w < wordsPerHash; w++) {
      words[i * wordsPerHash + w] = Number(hash & 0xffffffffn);
      hash >>= 32n;
    }
  }

  const maxDistance = maxSimilarDistance(bits, similarityThreshold, spanBits);

  const isWithin = (a: number, b: number): boolean => {
    const baseA = a * wordsPerHash;
    const baseB = b * wordsPerHash;
    let distance = 0;
    for (let w = 0; w < wordsPerHash; w++) {
      distance += popcount32(words[baseA + w] ^ words[baseB + w]);
      if (distance > maxDistance) return false;
    }
    return true;
  };

  const chunkCount = maxDistance + 1;
  const minChunkWidth = chunkCount > 0 ? Math.floor(spanBits / chunkCount) : 0;
  const useBuckets = minChunkWidth >= 1 && chunkCount / 2 ** minChunkWidth <= MAX_BUCKET_HIT_FRACTION;
  const chunkBounds: number[] = [];
  if (useBuckets) {
    for (let c = 0; c <= chunkCount; c++) chunkBounds.push(Math.floor((c * spanBits) / chunkCount));
  }
  // buckets[chunk] maps a chunk value to the indexes of groups whose leader has it, ascending.
  const buckets = useBuckets ? Array.from({ length: chunkCount }, () => new Map<number, number[]>()) : [];
  const imageKeys: number[] = new Array<number>(useBuckets ? chunkCount : 0);
  // Last image that checked each group, to skip leaders found through several chunks.
  const checkedBy = new Int32Array(useBuckets ? count : 0).fill(-1);

  const groups: HashedMediaItem[][] = [];
  const leaders: number[] = [];

  log(`Grouping similar images: 0/${count} (${useBuckets ? `${chunkCount} hash chunks` : 'linear scan'})`);
  let lastYield = performance.now();
  let lastLog = lastYield;
  const logStep = Math.max(1, Math.ceil(count / 20));
  let nextLogAt = logStep;

  for (let i = 0; i < count; i++) {
    if ((i & 7) === 0 && i > 0) {
      const now = performance.now();
      if (i >= nextLogAt || now - lastLog >= PROGRESS_LOG_INTERVAL_MS) {
        log(`Grouping similar images: ${i}/${count}`);
        lastLog = now;
        while (nextLogAt <= i) nextLogAt += logStep;
      }
      if (now - lastYield >= YIELD_INTERVAL_MS) {
        await defer(() => {});
        lastYield = performance.now();
      }
    }
    if (!core.isProcessRunning) return groups;

    let match = -1;
    if (useBuckets) {
      const base = i * wordsPerHash;
      for (let c = 0; c < chunkCount; c++) {
        const key = chunkKey(words, base, chunkBounds[c], chunkBounds[c + 1]);
        imageKeys[c] = key;
        const candidates = buckets[c].get(key);
        if (!candidates) continue;
        for (const group of candidates) {
          // Candidates are ascending, so nothing further in this list can beat the current match.
          if (match !== -1 && group >= match) break;
          if (checkedBy[group] === i) continue;
          checkedBy[group] = i;
          if (isWithin(i, leaders[group])) {
            match = group;
            break;
          }
        }
      }
    } else if (chunkCount > 0) {
      for (let group = 0; group < leaders.length; group++) {
        if (isWithin(i, leaders[group])) {
          match = group;
          break;
        }
      }
    }

    if (match !== -1) {
      groups[match].push(imageHashes[i]);
      continue;
    }

    const group = groups.length;
    groups.push([imageHashes[i]]);
    leaders.push(i);
    for (let c = 0; c < imageKeys.length; c++) {
      const bucket = buckets[c];
      const list = bucket.get(imageKeys[c]);
      if (list) list.push(group);
      else bucket.set(imageKeys[c], [group]);
    }
  }

  log(`Grouping similar images: ${count}/${count}`);
  return groups.filter((group) => group.length > 1);
}

async function fetchImageBlobs(
  mediaItems: MediaItem[],
  maxConcurrency: number,
  imageHeight: number,
  core: Core
): Promise<(MediaItem & { blob: Blob })[]> {
  const fetchWithLimit = async (
    item: MediaItem,
    retries = 3
  ): Promise<(MediaItem & { blob: Blob }) | null> => {
    for (let attempt = 1; attempt <= retries; attempt++) {
      if (!core.isProcessRunning) return null;

      const url = item.thumb + `=h${imageHeight}`;
      try {
        const response = await fetch(url, {
          cache: 'force-cache',
          credentials: 'include',
          signal: AbortSignal.timeout(10000),
        });

        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        if (!core.isProcessRunning) return null;

        const blob = await response.blob();
        return { ...item, blob };
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        if (attempt < retries) {
          log(`Attempt ${attempt} failed for ${item.mediaKey} (${errMsg}). Retrying...`, 'error');
          await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
        } else {
          log(`Failed to fetch thumb ${item.mediaKey} after ${retries} attempts. Final error: ${errMsg}`, 'error');
          return null;
        }
      }
    }
    return null;
  };

  const results: (MediaItem & { blob: Blob })[] = [];
  const queue = [...mediaItems];

  const worker = async (): Promise<void> => {
    while (queue.length > 0) {
      if (!core.isProcessRunning) return;

      const item = queue.shift();
      if (!item) continue;
      const result = await fetchWithLimit(item);
      if (result) results.push(result);
    }
  };

  const workers = Array.from({ length: maxConcurrency }, () => worker());
  await Promise.all(workers);

  return results;
}

export function calculateHashSize(imageHeight: number): number {
  const baseSize = Math.max(8, Math.floor(Math.sqrt(imageHeight) / 4));

  return Math.min(32, baseSize);
}

/**
 * Reads the similarity settings from the filter. A threshold of 0 is a valid
 * choice (group everything), so only a missing, blank or malformed value
 * (e.g. `0junk`) falls back to the default. The image height must be positive.
 */
export function parseSimilaritySettings(filter: Filter): { similarityThreshold: number; imageHeight: number } {
  const thresholdText = (filter.similarityThreshold ?? '').trim();
  // Number() rejects trailing junk that parseFloat would ignore ('0junk' -> 0).
  const threshold = thresholdText === '' ? NaN : Number(thresholdText);
  const height = parseFloat(filter.imageHeight ?? '');
  return {
    similarityThreshold: Number.isFinite(threshold) ? threshold : 0.9,
    imageHeight: height > 0 ? height : 100,
  };
}

export async function filterSimilar(core: Core, mediaItems: MediaItem[], filter: Filter): Promise<MediaItem[]> {
  const maxConcurrentFetches = 50;
  const { similarityThreshold, imageHeight } = parseSimilaritySettings(filter);
  const hashSize = calculateHashSize(imageHeight);

  // Expired or missing thumbs cause HTTP 400 errors that abort the similarity run.
  const itemsWithThumbs = mediaItems.filter((item) => !!item.thumb);
  const skippedCount = mediaItems.length - itemsWithThumbs.length;
  if (skippedCount > 0) {
    log(`Skipped ${skippedCount} items with no thumbnail`);
  }

  log('Fetching images');
  const itemsWithBlobs = await fetchImageBlobs(itemsWithThumbs, maxConcurrentFetches, imageHeight, core);
  if (!core.isProcessRunning) return [];

  log('Generating image hashes');
  const itemsWithHashes = await processBatch(
    itemsWithBlobs,
    async (item) => {
      if (!core.isProcessRunning) return null;
      const hash = await generateImageHash(hashSize, item.blob, core);
      return hash !== null ? { ...item, hash } : null;
    },
    50,
    core
  );
  if (!core.isProcessRunning) return [];

  log('Grouping similar images');
  const groups = await groupSimilarImages(
    itemsWithHashes,
    similarityThreshold,
    hashSize,
    core
  );

  const flattenedGroups: MediaItem[] = groups.flat();

  log(`Found ${flattenedGroups.length} similar items across ${groups.length} groups`);
  return flattenedGroups;
}
