import Api, { isApiRejection, TaskStoppedError } from './api';
import { getNextPageId } from './pagination';
import log from '../ui/logic/log';
import splitArrayIntoChunks from '../utils/splitArrayIntoChunks';
import { apiSettingsDefault } from './api-utils-default-presets';
import { parseDateFromFilename, formatParsedDate } from '../utils/parseDateFromFilename';
import type { MediaItem, Album, SharedLink, ApiSettings, PaginatedPage, ItemInfoExt, BulkMediaInfo } from '../types';
import type Core from '../gptk-core';

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */

type ApiMethod = (...args: any[]) => Promise<any>;

/**
 * Counters shared by every chunk of one write operation, so bisection gives
 * up once for the whole operation when every item is rejected.
 */
interface BisectionStats {
  /** Items applied by a request made after splitting a rejected batch. */
  applied: number;
  /** Single items Google rejected. */
  rejected: number;
  /** Items in rejected batches that were not split because of the cap. */
  notIsolated: number;
}

function newBisectionStats(): BisectionStats {
  return { applied: 0, rejected: 0, notIsolated: 0 };
}

/** What happened to the items of one write chunk. */
interface ChunkOutcome<T> {
  /** Items Google rejected, or that kept failing after retries. */
  failed: T[];
  /** Items not applied because the task was stopped first. */
  notProcessed: T[];
  /** The first error seen, for the log. */
  error?: unknown;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A media-info response must cover every requested key. An item with no
 * info would keep `takesUpSpace`, `isOriginalQuality` and `size` unset, and
 * filters would decide about it blind.
 */
function assertCoversKeys(info: unknown[], requestedKeys: string[], name: string): void {
  const returned = new Set(info.map((entry) => (entry as { mediaKey?: unknown } | null)?.mediaKey));
  const missing = requestedKeys.filter((key) => !returned.has(key));
  if (missing.length > 0) {
    console.error(`[GPTK] ${name} returned no info for:`, missing);
    throw new Error(`${name} returned no info for ${missing.length} of ${requestedKeys.length} items`);
  }
}

/** `fn.bind()` renames the function to `bound fn`; logs should show the plain name. */
function methodName(fn: ApiMethod): string {
  return fn.name.replace(/^bound /, '') || 'request';
}

export default class ApiUtils {
  api: Api;
  core: Core;
  maxConcurrentSingleApiReq: number;
  maxConcurrentBatchApiReq: number;
  operationSize: number;
  lockedFolderOpSize: number;
  infoSize: number;

  /**
   * Items a write action could not apply during this task (rejected by
   * Google, or a batch that kept failing after retries). A new ApiUtils is
   * created for every task, so this starts empty each run.
   */
  readonly failedItems: unknown[] = [];

  /**
   * Items a write action did not apply because the task was stopped first
   * (never sent, or not retried). Reported separately from failedItems.
   */
  readonly notProcessedItems: unknown[] = [];

  /** Number of items write actions applied during this task. */
  appliedCount = 0;

  /** The task run this instance belongs to, see {@link Core.isRunActive}. */
  private readonly runId: number | undefined;

  private static readonly MAX_REJECTIONS_WITHOUT_SUCCESS = 50;

  constructor(core: Core, settings?: ApiSettings, runId?: number) {
    this.core = core;
    this.runId = runId;
    // A task's requests stop retrying once the task is stopped. The shared
    // console/UI instance (no runId) keeps the old behavior.
    this.api = new Api(runId === undefined ? {} : { isTaskActive: () => this.isActive() });

    const resolvedSettings = settings ?? apiSettingsDefault;
    this.maxConcurrentSingleApiReq = Math.floor(Number(resolvedSettings.maxConcurrentSingleApiReq));
    this.maxConcurrentBatchApiReq = Math.floor(Number(resolvedSettings.maxConcurrentBatchApiReq));
    this.operationSize = Math.floor(Number(resolvedSettings.operationSize));
    this.lockedFolderOpSize = Math.floor(Number(resolvedSettings.lockedFolderOpSize));
    this.infoSize = Math.floor(Number(resolvedSettings.infoSize));
  }

  /**
   * True while the task this instance belongs to may keep sending requests.
   * An instance made for a task run stops as soon as that run is stopped or
   * replaced by a newer one, even if the newer one is running.
   */
  isActive(): boolean {
    return this.runId === undefined ? this.core.isProcessRunning : this.core.isRunActive(this.runId);
  }

  private downloadTextFile(fileName: string, content: string, type: string): void {
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const downloadLink = document.createElement('a');
    downloadLink.href = url;
    downloadLink.download = fileName;
    downloadLink.style.display = 'none';

    document.body.appendChild(downloadLink);
    downloadLink.click();
    downloadLink.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  private toCsvValue(value: unknown): string {
    if (value === undefined || value === null) return '';
    if (value instanceof Date) return value.toISOString();
    let text: string;
    if (typeof value === 'object') {
      text = JSON.stringify(value) ?? '';
    } else if (typeof value === 'string') {
      text = value;
    } else if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
      text = value.toString();
    } else if (typeof value === 'symbol') {
      text = value.description ?? '';
    } else {
      text = '';
    }
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  /**
   * Runs `worker` over `chunks`, at most `maxConcurrent` at a time.
   * Stops scheduling when the task is cancelled. If a worker throws, no new
   * chunks are started, the running ones are awaited, and the first error is
   * rethrown.
   *
   * @returns The chunks that were never started because the task was stopped.
   */
  private async runChunks<T>(chunks: T[][], maxConcurrent: number, worker: (chunk: T[]) => Promise<void>): Promise<T[][]> {
    const pool = new Set<Promise<void>>();
    let failure: { error: unknown } | undefined;
    let started = 0;

    for (const chunk of chunks) {
      if (!this.isActive() || failure) break;
      while (pool.size >= maxConcurrent) {
        await Promise.race(pool);
      }
      if (!this.isActive() || failure) break;
      started++;

      const promise: Promise<void> = worker(chunk)
        .catch((error: unknown) => {
          failure ??= { error };
        })
        .finally(() => {
          pool.delete(promise);
        });
      pool.add(promise);
    }
    await Promise.all(pool);
    if (failure) throw failure.error;
    return chunks.slice(started);
  }

  /**
   * Sends `chunk` to a write RPC. If Google rejects the batch, splits it in
   * half and retries each half, down to single items, so one rejected item
   * (e.g. one the user doesn't own) doesn't take the rest of the batch with
   * it. Transport failures that survived makeApiRequest's retries are not
   * split: the whole chunk is reported as failed.
   *
   * Splitting a batch where every item is rejected costs about two requests
   * per item. When that happens (the target album is gone, say), `stats`
   * stops further splitting once {@link MAX_REJECTIONS_WITHOUT_SUCCESS}
   * single items were rejected and none got through. `stats` is shared by
   * the whole operation, so the cap applies once, not once per chunk; after
   * it, a rejected batch is reported as failed without being split.
   *
   * The task is checked before every request, including each half of a
   * split, so a stopped task sends no more writes. Items it didn't get to
   * are returned as `notProcessed`; items already applied stay applied.
   */
  private async applyWithBisection<T>(
    apiMethod: ApiMethod,
    chunk: T[],
    args: unknown[],
    results: unknown[],
    stats: BisectionStats,
    isSplit = false
  ): Promise<ChunkOutcome<T>> {
    if (!this.isActive()) return { failed: [], notProcessed: chunk };
    try {
      const result: unknown = await apiMethod.call(this.api, chunk, ...args);
      // Write RPCs may answer with a null payload on success; only a thrown
      // error counts as a failure. Array results are kept for callers that
      // count them (copyDescriptionFromOther).
      if (Array.isArray(result)) results.push(...result);
      if (isSplit) stats.applied += chunk.length;
      this.appliedCount += chunk.length;
      return { failed: [], notProcessed: [] };
    } catch (error) {
      if (error instanceof TaskStoppedError) return { failed: [], notProcessed: chunk };
      if (chunk.length === 1 && isApiRejection(error)) stats.rejected++;
      if (chunk.length === 1 || !isApiRejection(error)) {
        return { failed: chunk, notProcessed: [], error };
      }
      if (stats.applied === 0 && stats.rejected >= ApiUtils.MAX_REJECTIONS_WITHOUT_SUCCESS) {
        stats.notIsolated += chunk.length;
        return { failed: chunk, notProcessed: [], error };
      }
      const middle = Math.ceil(chunk.length / 2);
      const left = await this.applyWithBisection(apiMethod, chunk.slice(0, middle), args, results, stats, true);
      const right = await this.applyWithBisection(apiMethod, chunk.slice(middle), args, results, stats, true);
      return {
        failed: [...left.failed, ...right.failed],
        notProcessed: [...left.notProcessed, ...right.notProcessed],
        error: left.error ?? right.error ?? error,
      };
    }
  }

  /** Logs once per operation that the rejection cap stopped splitting. */
  private reportBisectionCap(name: string, stats: BisectionStats): void {
    if (stats.notIsolated === 0) return;
    log(
      `${name}: stopped isolating rejected items after ${ApiUtils.MAX_REJECTIONS_WITHOUT_SUCCESS} consecutive rejections; ` +
        `${stats.notIsolated} items in rejected batches were not attempted one by one and are counted as failed`,
      'error'
    );
  }

  private recordOutcome(name: string, chunk: unknown[], outcome: ChunkOutcome<unknown>): void {
    const { failed, notProcessed, error } = outcome;
    this.notProcessedItems.push(...notProcessed);
    if (failed.length === 0) return;
    this.failedItems.push(...failed);
    const reason = errorMessage(error);
    if (chunk.length === 1) {
      log(`${name} failed: ${reason}`, 'error');
    } else if (isApiRejection(error)) {
      log(`${name}: ${failed.length} of ${chunk.length} items were rejected (${reason})`, 'error');
    } else {
      log(`${name} failed for ${failed.length} items: ${reason}`, 'error');
    }
    console.error(`[GPTK] ${name} could not process:`, failed);
  }

  /**
   * Runs a write RPC over `itemsArray` in chunks of `operationSize`.
   * Rejected items are isolated (see applyWithBisection) and added to
   * {@link failedItems}; the rest of the items are still applied.
   */
  async executeWithConcurrency(
    apiMethod: ApiMethod,
    operationSize: number,
    itemsArray: any[],
    ...args: any[]
  ): Promise<any[]> {
    const name = methodName(apiMethod);
    const results: any[] = [];
    const chunkedItems = splitArrayIntoChunks(itemsArray, operationSize);
    const maxConcurrentApiReq =
      operationSize === 1 ? this.maxConcurrentSingleApiReq : this.maxConcurrentBatchApiReq;
    const stats = newBisectionStats();
    let processed = 0;

    const notStarted = await this.runChunks(chunkedItems, maxConcurrentApiReq, async (chunk) => {
      if (operationSize !== 1) log(`Processing ${chunk.length} items`);
      const outcome = await this.applyWithBisection(apiMethod, chunk, args, results, stats);
      this.recordOutcome(name, chunk, outcome);
      processed += chunk.length;
      if (operationSize === 1 && processed % 100 === 0) {
        log(`Processed ${processed} items`);
      }
    });
    for (const chunk of notStarted) this.notProcessedItems.push(...chunk);
    this.reportBisectionCap(name, stats);
    return results;
  }

  /**
   * Runs a read RPC over `itemsArray` in chunks of `operationSize`.
   * Any failed chunk aborts the whole read: carrying on with part of the
   * data missing would let filters act on items they know nothing about.
   * A read cut short by Stop throws {@link TaskStoppedError} for the same
   * reason.
   */
  async fetchWithConcurrency(
    apiMethod: ApiMethod,
    operationSize: number,
    itemsArray: any[],
    ...args: any[]
  ): Promise<any[]> {
    return await this.fetchChunks(apiMethod, operationSize, itemsArray, args);
  }

  /** {@link fetchWithConcurrency}, plus an optional check of each chunk's result. */
  private async fetchChunks(
    apiMethod: ApiMethod,
    operationSize: number,
    itemsArray: any[],
    args: any[],
    validate?: (result: unknown[], chunk: any[], name: string) => void
  ): Promise<any[]> {
    const name = methodName(apiMethod);
    const results: any[] = [];
    const chunkedItems = splitArrayIntoChunks(itemsArray, operationSize);

    const notStarted = await this.runChunks(chunkedItems, this.maxConcurrentBatchApiReq, async (chunk) => {
      if (operationSize !== 1) log(`Processing ${chunk.length} items`);
      let result: unknown;
      try {
        result = await apiMethod.call(this.api, chunk, ...args);
      } catch (error) {
        throw new Error(`${name} failed for a batch of ${chunk.length} items: ${errorMessage(error)}`);
      }
      if (!Array.isArray(result)) {
        throw new Error(`${name} returned no data for a batch of ${chunk.length} items`);
      }
      validate?.(result, chunk, name);
      results.push(...result);
    });
    if (notStarted.length > 0) {
      throw new TaskStoppedError(`${name} was stopped before all items were read`);
    }
    return results;
  }

  /**
   * Reads every page of a paginated source. A page that fails (after
   * makeApiRequest's retries) aborts the read: a partial list must not be
   * mistaken for a complete one, e.g. an exclusion list that came back short.
   */
  async getAllItems<T>(
    apiMethod: (...args: any[]) => Promise<PaginatedPage<T>>,
    ...args: any[]
  ): Promise<T[]> {
    return this.readPages(apiMethod, args);
  }

  private async readPages<T>(
    apiMethod: (...args: any[]) => Promise<PaginatedPage<T>>,
    args: any[],
    { allowEmptyLastPage = false } = {}
  ): Promise<T[]> {
    const items: T[] = [];
    const seen = new Set<string>();
    let nextPageId: string | undefined;
    do {
      if (!this.isActive()) return items;
      try {
        const page = await apiMethod.call(this.api, ...args, nextPageId);
        if (allowEmptyLastPage && page && !page.nextPageId && !page.items?.length) break;
        nextPageId = getNextPageId(page, nextPageId, seen);
        if (page?.items && page.items.length > 0) {
          log(`Found ${page.items.length} items`);
          items.push(...page.items);
        }
      } catch (error) {
        log(`Error fetching page from ${methodName(apiMethod)}: ${errorMessage(error)}`, 'error');
        throw error;
      }
    } while (nextPageId);
    return items;
  }

  async getAllAlbums(): Promise<Album[]> {
    // The album directory can end with an empty page. Keep stricter checks
    // for media lists used to decide which items to exclude from an action.
    return this.readPages<Album>(this.api.getAlbums.bind(this.api), [], { allowEmptyLastPage: true });
  }

  async getAllSharedLinks(): Promise<SharedLink[]> {
    return await this.getAllItems<SharedLink>(this.api.getSharedLinks.bind(this.api));
  }

  async getAllMediaInSharedLink(sharedLinkId: string): Promise<MediaItem[]> {
    return await this.getAllItems<MediaItem>(this.api.getAlbumPage.bind(this.api), sharedLinkId);
  }

  async getAllMediaInAlbum(albumMediaKey: string): Promise<MediaItem[]> {
    return await this.getAllItems<MediaItem>(this.api.getAlbumPage.bind(this.api), albumMediaKey);
  }

  async getAllMediaInAlbumWithContext(albumMediaKey: string): Promise<{ title?: string; items: MediaItem[] }> {
    const items: MediaItem[] = [];
    let title: string | undefined;
    const seen = new Set<string>();
    let nextPageId: string | null = null;
    do {
      if (!this.isActive()) return { title, items };
      try {
        const page = await this.api.getAlbumPage(albumMediaKey, nextPageId);
        nextPageId = getNextPageId(page, nextPageId, seen) ?? null;
        title ??= page?.title;
        if (page?.items && page.items.length > 0) {
          log(`Found ${page.items.length} items`);
          items.push(...page.items);
        }
      } catch (error) {
        log(`Error fetching album page: ${errorMessage(error)}`, 'error');
        throw error;
      }
    } while (nextPageId);
    return { title, items };
  }

  async getAllTrashItems(): Promise<MediaItem[]> {
    return await this.getAllItems<MediaItem>(this.api.getTrashItems.bind(this.api));
  }

  async getAllFavoriteItems(): Promise<MediaItem[]> {
    return await this.getAllItems<MediaItem>(this.api.getFavoriteItems.bind(this.api));
  }

  async getAllSearchItems(searchQuery: string): Promise<MediaItem[]> {
    return await this.getAllItems<MediaItem>(this.api.search.bind(this.api), searchQuery);
  }

  async getAllLockedFolderItems(): Promise<MediaItem[]> {
    return await this.getAllItems<MediaItem>(this.api.getLockedFolderItems.bind(this.api));
  }

  async moveToLockedFolder(mediaItems: MediaItem[]): Promise<void> {
    log(`Moving ${mediaItems.length} items to locked folder`);
    const dedupKeyArray = mediaItems.map((item) => item.dedupKey);
    await this.executeWithConcurrency(this.api.moveToLockedFolder.bind(this.api), this.lockedFolderOpSize, dedupKeyArray);
  }

  async removeFromLockedFolder(mediaItems: MediaItem[]): Promise<void> {
    log(`Moving ${mediaItems.length} items out of locked folder`);
    const dedupKeyArray = mediaItems.map((item) => item.dedupKey);
    await this.executeWithConcurrency(this.api.removeFromLockedFolder.bind(this.api), this.lockedFolderOpSize, dedupKeyArray);
  }

  async moveToTrash(mediaItems: MediaItem[]): Promise<void> {
    log(`Moving ${mediaItems.length} items to trash`);
    const dedupKeyArray = mediaItems.map((item) => item.dedupKey);
    await this.executeWithConcurrency(this.api.moveItemsToTrash.bind(this.api), this.operationSize, dedupKeyArray);
  }

  async restoreFromTrash(trashItems: MediaItem[]): Promise<void> {
    log(`Restoring ${trashItems.length} items from trash`);
    const dedupKeyArray = trashItems.map((item) => item.dedupKey);
    await this.executeWithConcurrency(this.api.restoreFromTrash.bind(this.api), this.operationSize, dedupKeyArray);
  }

  /**
   * Removes items from their album(s) without trashing them.
   *
   * Only valid for items fetched via the Albums source: their album-scoped
   * `mediaKey` (from getAlbumPage) is the key the removal RPCs expect — not
   * the library dedupKey. Items are grouped by source album and routed to the
   * shared- or regular-album RPC, then sent in configured batches.
   *
   * @param mediaItems - The album items to remove.
   */
  async removeFromAlbum(mediaItems: MediaItem[]): Promise<void> {
    log(`Removing ${mediaItems.length} items from album`);

    const itemsByAlbum = new Map<string, MediaItem[]>();
    for (const item of mediaItems) {
      const albumKey = item.sourceAlbumMediaKey ?? '';
      const group = itemsByAlbum.get(albumKey);
      if (group) group.push(item);
      else itemsByAlbum.set(albumKey, [item]);
    }

    for (const [albumMediaKey, items] of itemsByAlbum) {
      const itemMediaKeys = items.map((item) => item.mediaKey);
      if (items[0]?.sourceAlbumIsShared) {
        // Shared albums use a different RPC that also needs the album key.
        const removeFromShared = (chunk: string[]): Promise<unknown> => this.api.removeItemsFromSharedAlbum(albumMediaKey, chunk);
        await this.executeWithConcurrency(removeFromShared, this.operationSize, itemMediaKeys);
      } else {
        await this.executeWithConcurrency(this.api.removeItemsFromAlbum.bind(this.api), this.operationSize, itemMediaKeys);
      }
    }
  }

  async sendToArchive(mediaItems: MediaItem[]): Promise<void> {
    log(`Sending ${mediaItems.length} items to archive`);
    const filtered = mediaItems.filter((item) => item?.isArchived !== true);
    if (filtered.length === 0) {
      log('All target items are already archived');
      return;
    }
    const dedupKeyArray = filtered.map((item) => item.dedupKey);
    await this.executeWithConcurrency(this.api.setArchive.bind(this.api), this.operationSize, dedupKeyArray, true);
  }

  async unArchive(mediaItems: MediaItem[]): Promise<void> {
    log(`Removing ${mediaItems.length} items from archive`);
    const filtered = mediaItems.filter((item) => item?.isArchived !== false);
    if (filtered.length === 0) {
      log('All target items are not archived');
      return;
    }
    const dedupKeyArray = filtered.map((item) => item.dedupKey);
    await this.executeWithConcurrency(this.api.setArchive.bind(this.api), this.operationSize, dedupKeyArray, false);
  }

  async setAsFavorite(mediaItems: MediaItem[]): Promise<void> {
    log(`Setting ${mediaItems.length} items as favorite`);
    const filtered = mediaItems.filter((item) => item?.isFavorite !== true);
    if (filtered.length === 0) {
      log('All target items are already favorite');
      return;
    }
    const dedupKeyArray = filtered.map((item) => item.dedupKey);
    await this.executeWithConcurrency(this.api.setFavorite.bind(this.api), this.operationSize, dedupKeyArray, true);
  }

  async unFavorite(mediaItems: MediaItem[]): Promise<void> {
    log(`Removing ${mediaItems.length} items from favorites`);
    const filtered = mediaItems.filter((item) => item?.isFavorite !== false);
    if (filtered.length === 0) {
      log('All target items are not favorite');
      return;
    }
    const dedupKeyArray = filtered.map((item) => item.dedupKey);
    await this.executeWithConcurrency(this.api.setFavorite.bind(this.api), this.operationSize, dedupKeyArray, false);
  }

  /**
   * Google Photos albums have a hard limit of 20,000 items.
   * When the item count would exceed this, we split across
   * sequentially numbered albums.
   *
   * @see https://developers.google.com/photos/library/guides/manage-albums#adding-items-to-album
   */
  private static readonly ALBUM_ITEM_LIMIT = 20_000;

  async addToExistingAlbum(
    mediaItems: MediaItem[],
    targetAlbum: Album,
    preserveOrder = false
  ): Promise<void> {
    const existingCount = targetAlbum.itemCount ?? 0;
    const remaining = Math.max(0, ApiUtils.ALBUM_ITEM_LIMIT - existingCount);

    if (mediaItems.length <= remaining) {
      await this.addItemsToSingleAlbum(mediaItems, targetAlbum, preserveOrder);
    } else {
      const firstBatch = mediaItems.slice(0, remaining);
      const overflow = mediaItems.slice(remaining);

      if (firstBatch.length > 0) {
        log(`Album "${targetAlbum.title}" can accept ${remaining} more items (limit: ${ApiUtils.ALBUM_ITEM_LIMIT})`);
        await this.addItemsToSingleAlbum(firstBatch, targetAlbum, preserveOrder);
      }

      const overflowChunks = splitArrayIntoChunks(overflow, ApiUtils.ALBUM_ITEM_LIMIT);
      for (let i = 0; i < overflowChunks.length; i++) {
        const chunk = overflowChunks[i];
        if (!this.isActive()) {
          this.notProcessedItems.push(...chunk.map((item) => item.mediaKey));
          continue;
        }
        const overflowName = `${targetAlbum.title} (${i + 2})`;
        log(`Creating overflow album "${overflowName}" for ${chunk.length} items`);
        const newAlbumMediaKey = await this.api.createAlbum(overflowName);
        const overflowAlbum: Album = {
          title: overflowName,
          isShared: false,
          mediaKey: newAlbumMediaKey,
          itemCount: 0,
        };
        await this.addItemsToSingleAlbum(chunk, overflowAlbum, preserveOrder);
      }
    }
  }

  private async addItemsToSingleAlbum(
    mediaItems: MediaItem[],
    targetAlbum: Album,
    preserveOrder: boolean
  ): Promise<void> {
    log(`Adding ${mediaItems.length} items to album "${targetAlbum.title}"`);
    const mediaKeyArray = mediaItems.map((item) => item.mediaKey);

    const addItemFunction = targetAlbum.isShared
      ? this.api.addItemsToSharedAlbum.bind(this.api)
      : this.api.addItemsToAlbum.bind(this.api);

    await this.executeWithConcurrency(addItemFunction, this.operationSize, mediaKeyArray, targetAlbum.mediaKey);

    if (preserveOrder) {
      log('Setting album item order');
      const albumItems = await this.getAllMediaInAlbum(targetAlbum.mediaKey);
      const orderMap = new Map<string, number>();
      mediaItems.forEach((item, index) => {
        orderMap.set(item.dedupKey, index);
      });
      const sortedAlbumItems = [...albumItems].sort((a, b) => {
        const indexA = orderMap.get(a.dedupKey) ?? Infinity;
        const indexB = orderMap.get(b.dedupKey) ?? Infinity;
        return indexA - indexB;
      });
      const sortedMediaKeys = sortedAlbumItems.map((item) => item.mediaKey);
      for (const key of sortedMediaKeys.reverse()) {
        if (!this.isActive()) break;
        await this.api.setAlbumItemOrder(targetAlbum.mediaKey, [key]);
      }
    }
  }

  async addToNewAlbum(
    mediaItems: MediaItem[],
    targetAlbumName: string,
    preserveOrder = false
  ): Promise<void> {
    log(`Creating new album "${targetAlbumName}"`);
    const album: Album = {
      title: targetAlbumName,
      isShared: false,
      mediaKey: await this.api.createAlbum(targetAlbumName),
      itemCount: 0,
    };
    await this.addToExistingAlbum(mediaItems, album, preserveOrder);
  }

  async getBatchMediaInfoChunked(mediaItems: MediaItem[]): Promise<BulkMediaInfo[]> {
    log("Getting items' media info");
    const mediaKeyArray = mediaItems.map((item) => item.mediaKey);
    return await this.fetchChunks(this.api.getBatchMediaInfo.bind(this.api), this.infoSize, mediaKeyArray, [], assertCoversKeys);
  }

  private async copyOneDescriptionFromOther(mediaItems: MediaItem[]): Promise<[boolean]> {
    try {
      const item = mediaItems[0];
      const itemInfoExt: ItemInfoExt = await this.api.getItemInfoExt(item.mediaKey);
      if (itemInfoExt.descriptionFull || !itemInfoExt.other) {
        return [false];
      }
      // Adding a zero-width space (U+200B) since the Google Photos API
      // doesn't allow the description to be identical to the "Other" field.
      const description = itemInfoExt.other + '\u200B';
      await this.api.setItemDescription(item.dedupKey, description);
      return [true];
    } catch (error) {
      console.error('Error in copyOneDescriptionFromOther:', error);
      throw error;
    }
  }

  async copyDescriptionFromOther(mediaItems: MediaItem[]): Promise<void> {
    log(`Copying up to ${mediaItems.length} descriptions from 'Other' field`);
    const results = await this.executeWithConcurrency(
      this.copyOneDescriptionFromOther.bind(this),
      1,
      mediaItems
    );
    log(`Copied ${results.filter(Boolean).length} descriptions from 'Other' field`);
  }

  /**
   * Set the date/time of media items based on dates parsed from their filenames.
   * Uses exiftool-style date parsing algorithm:
   * - Looks for 4 consecutive digits as year (YYYY)
   * - Followed by 2 digits each for month, day, hour, minute, second
   * - Separator-agnostic (works with -, _, /, or no separator)
   *
   * Useful for screenshots or bulk-uploaded photos that have the date
   * in the filename but not in the embedded EXIF metadata.
   *
   * @param mediaItems - Array of media items to process.
   *
   * @example
   * // Supported filename formats:
   * // IMG_20230515_143022.jpg → 2023-05-15 14:30:22
   * // Screenshot_2023-05-15-14-30-22.png → 2023-05-15 14:30:22
   * // photo_20230515.jpg → 2023-05-15 00:00:00
   * // 2023_05_15_photo.jpg → 2023-05-15 00:00:00
   */
  async setTimestampFromFilename(mediaItems: MediaItem[]): Promise<void> {
    log(`Processing ${mediaItems.length} items to set dates from filenames`);

    const mediaInfoData = await this.getBatchMediaInfoChunked(mediaItems);

    const infoByKey = new Map(mediaInfoData.map((info) => [info.mediaKey, info]));

    const itemsWithInfo = mediaItems.map((item) => {
      const info = infoByKey.get(item.mediaKey);
      return {
        ...item,
        fileName: info?.fileName,
        timezoneOffset: info?.timezoneOffset ?? item.timezoneOffset,
      };
    });

    const itemsToUpdate: Array<{
      dedupKey: string;
      timestampSec: number;
      timezoneSec: number;
      fileName: string;
      formattedDate: string;
    }> = [];

    for (const item of itemsWithInfo) {
      if (!item.fileName) continue;

      const parsedDate = parseDateFromFilename(item.fileName);
      if (!parsedDate) continue;

      const timestampSec = Math.floor(parsedDate.timestamp / 1000);

      const timezoneSec = item.timezoneOffset
        ? Math.floor(item.timezoneOffset / 1000)
        : 0;

      itemsToUpdate.push({
        dedupKey: item.dedupKey,
        timestampSec,
        timezoneSec,
        fileName: item.fileName,
        formattedDate: formatParsedDate(parsedDate),
      });
    }

    if (itemsToUpdate.length === 0) {
      log('No items with parseable dates in filenames');
      return;
    }

    log(`Found ${itemsToUpdate.length} items with parseable dates in filenames`);

    const chunks = splitArrayIntoChunks(itemsToUpdate, this.operationSize);
    const setItemsTimestamp = this.api.setItemsTimestamp.bind(this.api);
    const name = methodName(setItemsTimestamp);
    // One rejection budget for the whole update, not one per chunk.
    const stats = newBisectionStats();
    let successCount = 0;

    for (const chunk of chunks) {
      // Once the task is stopped, each remaining chunk comes back as not processed.
      const outcome = await this.applyWithBisection(setItemsTimestamp, chunk, [], [], stats);
      this.recordOutcome(name, chunk, outcome);

      const notApplied = new Set([...outcome.failed, ...outcome.notProcessed]);
      for (const item of chunk) {
        if (notApplied.has(item)) continue;
        successCount++;
        log(`Set date for "${item.fileName}" to ${item.formattedDate}`);
      }
    }
    this.reportBisectionCap(name, stats);

    log(`Successfully set dates for ${successCount} of ${itemsToUpdate.length} items`);
  }

  async exportMetadata(mediaItems: MediaItem[]): Promise<void> {
    log(`Fetching metadata for ${mediaItems.length} items`);

    const mediaInfoData = await this.getBatchMediaInfoChunked(mediaItems);
    const infoByKey = new Map(mediaInfoData.map((info) => [info.mediaKey, info]));

    const headers = [
      'mediaKey',
      'dedupKey',
      'sourceAlbumMediaKey',
      'sourceAlbumTitle',
      'fileName',
      'description',
      'takenAt',
      'uploadedAt',
      'timezoneOffsetMs',
      'width',
      'height',
      'durationMs',
      'livePhotoDurationMs',
      'sizeBytes',
      'takesUpSpace',
      'spaceTakenBytes',
      'isOriginalQuality',
      'isArchived',
      'isFavorite',
      'isOwned',
      'hasLocation',
      'locationName',
      'latitude',
      'longitude',
      'thumbnailUrl',
    ];

    const rows = mediaItems.map((item) => {
      const info = infoByKey.get(item.mediaKey);
      const timestamp = info?.timestamp ?? item.timestamp;
      const creationTimestamp = info?.creationTimestamp ?? item.creationTimestamp;
      const coordinates = item.geoLocation?.coordinates ?? [];

      return [
        item.mediaKey,
        item.dedupKey,
        item.sourceAlbumMediaKey,
        item.sourceAlbumTitle,
        info?.fileName ?? item.fileName,
        info?.descriptionFull ?? item.descriptionFull ?? item.descriptionShort,
        timestamp ? new Date(timestamp) : undefined,
        creationTimestamp ? new Date(creationTimestamp) : undefined,
        info?.timezoneOffset ?? item.timezoneOffset,
        item.resWidth,
        item.resHeight,
        item.duration,
        item.livePhotoDuration,
        info?.size ?? item.size,
        info?.takesUpSpace ?? item.takesUpSpace,
        info?.spaceTaken ?? item.spaceTaken,
        info?.isOriginalQuality ?? item.isOriginalQuality,
        item.isArchived,
        item.isFavorite,
        item.isOwned,
        item.geoLocation ? true : false,
        item.geoLocation?.name,
        coordinates[0],
        coordinates[1],
        item.thumb,
      ];
    });

    const csv = [headers, ...rows]
      .map((row) => row.map((value) => this.toCsvValue(value)).join(','))
      .join('\n');

    this.downloadTextFile('metadata.csv', `${csv}\n`, 'text/csv');
    log(`Downloaded metadata for ${mediaItems.length} items`);
  }
}
