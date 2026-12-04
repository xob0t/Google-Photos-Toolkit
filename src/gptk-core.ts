import Api, { TaskStoppedError } from './api/api';
import ApiUtils from './api/api-utils';
import { timeToHHMMSS, isPatternValid, allOrFirstError } from './utils/helpers';
import log from './ui/logic/log';
import getFromStorage from './utils/getFromStorage';
import * as filters from './filters';
import { apiSettingsDefault } from './api/api-utils-default-presets';
import { getPrepAction } from './source-actions';
import type { MediaItem, Filter, Source, Action, Album, ApiSettings, LibraryTimelinePage } from './types';

type ActionHandler = (params: ExecuteActionParams & { apiUtils: ApiUtils }) => Promise<void>;

export interface ExecuteActionParams {
  mediaItems: MediaItem[];
  source: Source;
  targetAlbum?: Album;
  newTargetAlbumName?: string;
  preserveOrder: boolean;
  /** The ApiUtils of the run doing the action. Defaults to {@link Core.apiUtils}. */
  apiUtils?: ApiUtils;
}

export default class Core {
  api: Api;
  apiUtils!: ApiUtils;

  private processRunning = false;
  /** Incremented by every {@link actionWithFilter} call. */
  private runCounter = 0;
  /** The run that owns {@link isProcessRunning}, or null when none does. */
  private activeRunId: number | null = null;
  /**
   * True from the start of a run until it has fully unwound, even after Stop.
   * A new run can't start before then, so a stopped run's pending reads,
   * filters and writes never overlap a newer run.
   */
  private runInFlight = false;

  private actionHandlers: Record<string, ActionHandler>;

  constructor() {
    this.api = new Api();

    this.actionHandlers = {
      restoreTrash: async (p) => p.apiUtils.restoreFromTrash(p.mediaItems),
      unLock: async (p) => p.apiUtils.removeFromLockedFolder(p.mediaItems),
      lock: async (p) => p.apiUtils.moveToLockedFolder(p.mediaItems),
      toExistingAlbum: async (p) => {
        if (!p.targetAlbum) throw new Error(Core.actionInputError('toExistingAlbum', p) ?? 'No target album specified');
        await p.apiUtils.addToExistingAlbum(p.mediaItems, p.targetAlbum, p.preserveOrder);
      },
      toNewAlbum: async (p) => {
        if (!p.newTargetAlbumName) throw new Error('No album name specified');
        await p.apiUtils.addToNewAlbum(p.mediaItems, p.newTargetAlbumName, p.preserveOrder);
      },
      toTrash: async (p) => p.apiUtils.moveToTrash(p.mediaItems),
      removeFromAlbum: async (p) => {
        if (p.source !== 'albums') {
          throw new Error('Remove from album requires the Albums source');
        }
        await p.apiUtils.removeFromAlbum(p.mediaItems);
      },
      toArchive: async (p) => p.apiUtils.sendToArchive(p.mediaItems),
      unArchive: async (p) => p.apiUtils.unArchive(p.mediaItems),
      toFavorite: async (p) => p.apiUtils.setAsFavorite(p.mediaItems),
      unFavorite: async (p) => p.apiUtils.unFavorite(p.mediaItems),
      copyDescFromOther: async (p) => p.apiUtils.copyDescriptionFromOther(p.mediaItems),
      setDateFromFilename: async (p) => p.apiUtils.setTimestampFromFilename(p.mediaItems),
      exportMetadata: async (p) => p.apiUtils.exportMetadata(p.mediaItems),
    };
  }

  /**
   * True while a task (or an album refresh) is running. The UI reads it, and
   * the Stop button sets it to false. Setting it from outside also detaches
   * the current run, so that run stays stopped even if a new run starts
   * before it has finished unwinding.
   */
  get isProcessRunning(): boolean {
    return this.processRunning;
  }

  set isProcessRunning(value: boolean) {
    this.processRunning = value;
    this.activeRunId = null;
  }

  /**
   * True while run `runId` may keep working: the process is running and no
   * Stop or newer run has replaced it. A stopped run that is still awaiting
   * a request checks this, not {@link isProcessRunning}, so it can't pick up
   * the flag of a run started after it.
   */
  /** True while a task or album refresh is running, or a stopped run is still unwinding. */
  get isBusy(): boolean {
    return this.processRunning || this.runInFlight;
  }

  isRunActive(runId: number): boolean {
    return this.processRunning && this.activeRunId === runId;
  }

  private startRun(): number {
    const runId = ++this.runCounter;
    this.processRunning = true;
    this.activeRunId = runId;
    return runId;
  }

  /** Clears the running flag, but only if `runId` still owns it. */
  private finishRun(runId: number): void {
    if (this.activeRunId !== runId) return;
    this.processRunning = false;
    this.activeRunId = null;
  }

  /**
   * Returns why `actionId` can't run with these inputs, or null if it can.
   * Checked before any item is read or changed, so e.g. Trash items are never
   * restored for an "Add to album" whose target album no longer exists.
   */
  static actionInputError(
    actionId: string,
    params: { source: Source; targetAlbum?: Album; newTargetAlbumName?: string }
  ): string | null {
    if (actionId === 'toExistingAlbum' && !params.targetAlbum) {
      return 'No target album specified. Refresh the album list and pick the album again.';
    }
    if (actionId === 'toNewAlbum' && !params.newTargetAlbumName) return 'No album name specified';
    if (actionId === 'removeFromAlbum' && params.source !== 'albums') {
      return 'Remove from album requires the Albums source';
    }
    return null;
  }

  async getAndFilterMedia(filter: Filter, source: Source): Promise<MediaItem[]> {
    const mediaItems = await this.fetchMediaItems(source, filter);
    log(`Found items: ${mediaItems.length}`);
    if (!this.isProcessRunning || !mediaItems?.length) return mediaItems;

    const filteredItems = await this.applyFilters(mediaItems, filter, source);
    return filteredItems;
  }

  async fetchMediaItems(source: Source, filter: Filter): Promise<MediaItem[]> {
    const sourceHandlers: Record<Source, () => Promise<MediaItem[]>> = {
      library: async () => {
        log('Reading library');
        return filter.dateType === 'uploaded'
          ? await this.getLibraryItemsByUploadDate(filter)
          : await this.getLibraryItemsByTakenDate(filter);
      },
      search: async () => {
        log('Reading search results');
        return await this.apiUtils.getAllSearchItems(filter.searchQuery ?? '');
      },
      trash: async () => {
        log('Getting trash items');
        return await this.apiUtils.getAllTrashItems();
      },
      lockedFolder: async () => {
        log('Getting locked folder items');
        return await this.apiUtils.getAllLockedFolderItems();
      },
      favorites: async () => {
        log('Getting favorite items');
        return await this.apiUtils.getAllFavoriteItems();
      },
      sharedLinks: async () => {
        log('Getting shared links');
        const sharedLinks = await this.apiUtils.getAllSharedLinks();
        if (!sharedLinks || sharedLinks.length === 0) {
          log('No shared links found', 'error');
          return [];
        }
        log(`Shared Links Found: ${sharedLinks.length}`);
        const sharedLinkItems = await allOrFirstError(
          sharedLinks.map(async (sharedLink) => {
            log('Getting shared link items');
            return await this.apiUtils.getAllMediaInSharedLink(sharedLink.linkId);
          })
        );
        return sharedLinkItems.flat();
      },
      albums: async () => {
        if (!filter.albumsInclude) {
          log('No target album!', 'error');
          throw new Error('no target album');
        }
        const albumMediaKeys = Array.isArray(filter.albumsInclude) ? filter.albumsInclude : [filter.albumsInclude];
        // Only trust a known boolean isShared; a missing value (stale/old cache) stays unknown so the fetch below resolves it.
        const sharedByAlbumKey = new Map<string, boolean>(
          (getFromStorage<Album[]>('albums') ?? [])
            .filter((album) => typeof album.isShared === 'boolean')
            .map((album) => [album.mediaKey, album.isShared as boolean])
        );
        if (albumMediaKeys.some((albumMediaKey) => !sharedByAlbumKey.has(albumMediaKey))) {
          const albums = await this.apiUtils.getAllAlbums();
          for (const album of albums) {
            if (typeof album.isShared === 'boolean') sharedByAlbumKey.set(album.mediaKey, album.isShared);
          }
        }
        const albumItems = await allOrFirstError(
          albumMediaKeys.map(async (albumMediaKey) => {
            log('Getting album items');
            const { title: albumTitle, items } = await this.apiUtils.getAllMediaInAlbumWithContext(albumMediaKey);
            return items.map((item) => ({
              ...item,
              sourceAlbumMediaKey: albumMediaKey,
              sourceAlbumTitle: albumTitle,
              sourceAlbumIsShared: sharedByAlbumKey.get(albumMediaKey) ?? false,
            }));
          })
        );
        return albumItems.flat();
      },
    };

    const handler = sourceHandlers[source];
    if (!handler) {
      log(`Unknown source: ${source}`, 'error');
      return [];
    }

    const mediaItems = await handler();
    log('Source read complete');
    return mediaItems;
  }

  async applyFilters(mediaItems: MediaItem[], filter: Filter, source: Source): Promise<MediaItem[]> {
    let filteredItems = mediaItems;

    const filtersToApply: Array<{ condition: boolean; method: () => MediaItem[] | Promise<MediaItem[]> }> = [
      {
        condition: source !== 'library' && Boolean(filter.lowerBoundaryDate ?? filter.higherBoundaryDate),
        method: () => filters.filterByDate(filteredItems, filter),
      },
      {
        condition: !!filter.albumsExclude,
        method: async () => await this.excludeAlbumItems(filteredItems, filter),
      },
      {
        condition: !!filter.excludeShared,
        method: async () => await this.excludeSharedItems(filteredItems),
      },
      {
        condition: !!filter.owned,
        method: () => filters.filterOwned(filteredItems, filter),
      },
      {
        condition: Boolean(filter.hasLocation ?? filter.boundSouth ?? filter.boundWest ?? filter.boundNorth ?? filter.boundEast),
        method: () => filters.filterByLocation(filteredItems, filter),
      },
      {
        condition: !!filter.uploadStatus,
        method: () => filters.filterByUploadStatus(filteredItems, filter),
      },
      {
        condition: !!filter.archived,
        method: () => filters.filterArchived(filteredItems, filter),
      },
      {
        condition: Boolean(filter.favorite ?? filter.excludeFavorites),
        method: () => filters.filterFavorite(filteredItems, filter),
      },
      {
        condition: !!filter.type,
        method: () => filters.filterByMediaType(filteredItems, filter),
      },
      {
        condition: Boolean(filter.minWidth ?? filter.maxWidth ?? filter.minHeight ?? filter.maxHeight),
        method: () => filters.resolutionFilter(filteredItems, filter),
      },
      {
        condition: Boolean(filter.minDuration ?? filter.maxDuration),
        method: () => filters.durationFilter(filteredItems, filter),
      },
    ];

    for (const { condition, method } of filtersToApply) {
      if (condition && filteredItems.length) {
        filteredItems = await method();
      }
    }

    if (
      filteredItems.length &&
      (filter.space ?? filter.quality ?? filter.lowerBoundarySize ?? filter.higherBoundarySize ?? filter.fileNameRegex ?? filter.descriptionRegex)
    ) {
      filteredItems = await this.extendMediaItemsWithMediaInfo(filteredItems);

      const extendedFilters: Array<{ condition: boolean; method: () => MediaItem[] }> = [
        { condition: !!filter.fileNameRegex, method: () => filters.fileNameFilter(filteredItems, filter) },
        { condition: !!filter.descriptionRegex, method: () => filters.descriptionFilter(filteredItems, filter) },
        { condition: !!filter.space, method: () => filters.spaceFilter(filteredItems, filter) },
        { condition: !!filter.quality, method: () => filters.qualityFilter(filteredItems, filter) },
        {
          condition: Boolean(filter.lowerBoundarySize ?? filter.higherBoundarySize),
          method: () => filters.sizeFilter(filteredItems, filter),
        },
      ];

      for (const { condition, method } of extendedFilters) {
        if (condition && filteredItems.length) {
          filteredItems = method();
        }
      }
    }

    if (filter.sortBySize && filteredItems.length) {
      filteredItems = await this.extendMediaItemsWithMediaInfo(filteredItems);
      filteredItems.sort((a, b) => (b.size ?? 0) - (a.size ?? 0));
    }

    if (filteredItems.length > 0 && filter.similarityThreshold) {
      filteredItems = await filters.filterSimilar(this, filteredItems, filter);
    }

    return filteredItems;
  }

  async excludeAlbumItems(mediaItems: MediaItem[], filter: Filter): Promise<MediaItem[]> {
    const albumMediaKeys = Array.isArray(filter.albumsExclude) ? filter.albumsExclude : [filter.albumsExclude ?? ''];

    const excludedItemArrays = await allOrFirstError(
      albumMediaKeys.map(async (albumMediaKey) => {
        log('Getting album items to exclude');
        return await this.apiUtils.getAllMediaInAlbum(albumMediaKey);
      })
    );

    log('Excluding album items');
    const excludeKeys = new Set(excludedItemArrays.flat().map((item) => item.dedupKey));
    return mediaItems.filter((mediaItem) => !excludeKeys.has(mediaItem.dedupKey));
  }

  async excludeSharedItems(mediaItems: MediaItem[]): Promise<MediaItem[]> {
    log('Getting shared links items to exclude');
    const sharedLinks = await this.apiUtils.getAllSharedLinks();

    const excludedItemArrays = await allOrFirstError(
      sharedLinks.map(async (sharedLink) => {
        return await this.apiUtils.getAllMediaInSharedLink(sharedLink.linkId);
      })
    );

    log('Excluding shared items');
    const excludeKeys = new Set(excludedItemArrays.flat().map((item) => item.dedupKey));
    return mediaItems.filter((mediaItem) => !excludeKeys.has(mediaItem.dedupKey));
  }

  async extendMediaItemsWithMediaInfo(mediaItems: MediaItem[]): Promise<MediaItem[]> {
    const mediaInfoData = await this.apiUtils.getBatchMediaInfoChunked(mediaItems);

    const infoByKey = new Map(mediaInfoData.map((info) => [info.mediaKey, info]));
    const extendedMediaItems = mediaItems.map((item) => {
      const matchingInfoItem = infoByKey.get(item.mediaKey);
      return { ...item, ...matchingInfoItem };
    });
    return extendedMediaItems;
  }

  /**
   * Called when a library page comes back empty (no page, or no items). With no page token, the
   * request was for the first page or for items older than a timestamp, so
   * an empty answer means there is nothing (older) to read. With a page
   * token, Google promised more items; reporting what we have as the whole
   * library would let the action run on part of it, so abort instead.
   */
  private static assertNotMidListGap(order: string, requestedPageId: string | null): void {
    if (requestedPageId) {
      throw new Error(`Library read by ${order} failed: a page came back empty in the middle of the library`);
    }
  }

  async getLibraryItemsByTakenDate(filter: Filter): Promise<MediaItem[]> {
    let source: string | undefined;
    if (filter.archived === 'true') {
      source = 'archive';
    } else if (filter.archived === 'false') {
      source = 'library';
    }

    let lowerBoundaryDate = new Date(filter.lowerBoundaryDate ?? '').getTime();
    let higherBoundaryDate = new Date(filter.higherBoundaryDate ?? '').getTime();

    lowerBoundaryDate = isNaN(lowerBoundaryDate) ? -Infinity : lowerBoundaryDate;
    higherBoundaryDate = isNaN(higherBoundaryDate) ? Infinity : higherBoundaryDate;

    const mediaItems: MediaItem[] = [];

    let nextPageId: string | null = null;

    if ((Number.isInteger(lowerBoundaryDate) || Number.isInteger(higherBoundaryDate)) && filter.intervalType === 'include') {
      let nextPageTimestamp: number | null = higherBoundaryDate !== Infinity ? higherBoundaryDate : null;
      do {
        if (!this.isProcessRunning) return mediaItems;
        const requestedPageId: string | null = nextPageId;
        const mediaPage: LibraryTimelinePage = await this.api.getItemsByTakenDate(nextPageTimestamp, source ?? null, requestedPageId);
        nextPageId = mediaPage?.nextPageId ?? null;
        // `continue` here re-requested the same page forever. An empty page
        // answering a timestamp-only request is the end of the timeline.
        if (!mediaPage?.items?.length) {
          Core.assertNotMidListGap('taken date', requestedPageId);
          break;
        }
        nextPageTimestamp = mediaPage.lastItemTimestamp - 1;
        mediaPage.items = mediaPage.items.filter((item) => item.timestamp >= lowerBoundaryDate && item.timestamp <= higherBoundaryDate);
        if (!mediaPage.items || mediaPage.items.length === 0) continue;
        log(`Found ${mediaPage.items.length} items`);
        mediaItems.push(...mediaPage.items);
      } while ((nextPageId && !nextPageTimestamp) || (nextPageTimestamp && nextPageTimestamp > lowerBoundaryDate));
    } else if ((Number.isInteger(lowerBoundaryDate) || Number.isInteger(higherBoundaryDate)) && filter.intervalType === 'exclude') {
      let nextPageTimestamp: number | null = null;
      do {
        if (!this.isProcessRunning) return mediaItems;
        const requestedPageId: string | null = nextPageId;
        const mediaPage: LibraryTimelinePage = await this.api.getItemsByTakenDate(nextPageTimestamp, source ?? null, requestedPageId);
        nextPageId = mediaPage?.nextPageId ?? null;
        // `continue` here re-requested the same page forever. An empty page
        // answering a timestamp-only request is the end of the timeline.
        if (!mediaPage?.items?.length) {
          Core.assertNotMidListGap('taken date', requestedPageId);
          break;
        }
        nextPageTimestamp = mediaPage.lastItemTimestamp - 1;
        mediaPage.items = mediaPage.items.filter((item) => item.timestamp < lowerBoundaryDate || item.timestamp > higherBoundaryDate);

        if (nextPageTimestamp > lowerBoundaryDate && nextPageTimestamp < higherBoundaryDate) {
          nextPageTimestamp = lowerBoundaryDate;
        } else {
          nextPageTimestamp = mediaPage.lastItemTimestamp - 1;
        }

        if (!mediaPage.items || mediaPage.items.length === 0) continue;

        log(`Found ${mediaPage.items.length} items`);
        mediaItems.push(...mediaPage.items);
      } while (nextPageId);
    } else {
      let nextPageTimestamp: number | null = null;
      do {
        if (!this.isProcessRunning) return mediaItems;
        const requestedPageId: string | null = nextPageId;
        const mediaPage: LibraryTimelinePage = await this.api.getItemsByTakenDate(nextPageTimestamp, source ?? null, requestedPageId);
        nextPageId = mediaPage?.nextPageId ?? null;
        // `continue` here re-requested the same page forever. An empty page
        // answering a timestamp-only request is the end of the timeline.
        if (!mediaPage?.items?.length) {
          Core.assertNotMidListGap('taken date', requestedPageId);
          break;
        }
        nextPageTimestamp = mediaPage.lastItemTimestamp - 1;
        log(`Found ${mediaPage.items.length} items`);
        mediaItems.push(...mediaPage.items);
      } while (nextPageId);
    }

    return mediaItems;
  }

  async getLibraryItemsByUploadDate(filter: Filter): Promise<MediaItem[]> {
    let lowerBoundaryDate = new Date(filter.lowerBoundaryDate ?? '').getTime();
    let higherBoundaryDate = new Date(filter.higherBoundaryDate ?? '').getTime();

    lowerBoundaryDate = isNaN(lowerBoundaryDate) ? -Infinity : lowerBoundaryDate;
    higherBoundaryDate = isNaN(higherBoundaryDate) ? Infinity : higherBoundaryDate;

    const mediaItems: MediaItem[] = [];

    let nextPageId: string | null = null;
    let skipTheRest = false;

    do {
      if (!this.isProcessRunning) return mediaItems;
      const requestedPageId = nextPageId;
      const mediaPage = await this.api.getItemsByUploadedDate(requestedPageId);
      nextPageId = mediaPage?.nextPageId ?? null;
      // Checked on the raw page, before the date filter below can empty it.
      if (!mediaPage?.items?.length) {
        Core.assertNotMidListGap('upload date', requestedPageId);
        if (!mediaPage) break;
        continue;
      }
      const lastTimeStamp = mediaPage.items[mediaPage.items.length - 1].creationTimestamp;
      let filteredPageItems = mediaPage.items;
      if (filter.intervalType === 'include') {
        filteredPageItems = mediaPage.items.filter(
          (item: MediaItem) => item.creationTimestamp >= lowerBoundaryDate && item.creationTimestamp <= higherBoundaryDate
        );
        skipTheRest = lastTimeStamp < lowerBoundaryDate;
      } else if (filter.intervalType === 'exclude') {
        filteredPageItems = mediaPage.items.filter(
          (item: MediaItem) => item.creationTimestamp < lowerBoundaryDate || item.creationTimestamp > higherBoundaryDate
        );
      }
      if (!filteredPageItems || filteredPageItems.length === 0) continue;
      log(`Found ${filteredPageItems.length} items`);
      mediaItems.push(...filteredPageItems);
    } while (nextPageId && !skipTheRest);

    return mediaItems;
  }

  preChecks(filter: Filter): void {
    if (filter.fileNameRegex) {
      const isValid = isPatternValid(filter.fileNameRegex);
      if (isValid !== true) throw new Error(String(isValid));
    }
    if (filter.descriptionRegex) {
      const isValid = isPatternValid(filter.descriptionRegex);
      if (isValid !== true) throw new Error(String(isValid));
    }
    if (parseInt(filter.lowerBoundarySize ?? '0') >= parseInt(filter.higherBoundarySize ?? '0') &&
        parseInt(filter.lowerBoundarySize ?? '0') > 0 && parseInt(filter.higherBoundarySize ?? '0') > 0) {
      throw new Error('Invalid Size Filter');
    }
    const minW = parseInt(filter.minWidth ?? '0');
    const maxW = parseInt(filter.maxWidth ?? '0');
    if (minW > 0 && maxW > 0 && minW >= maxW) {
      throw new Error('Invalid Resolution Filter: Min Width must be less than Max Width');
    }
    const minH = parseInt(filter.minHeight ?? '0');
    const maxH = parseInt(filter.maxHeight ?? '0');
    if (minH > 0 && maxH > 0 && minH >= maxH) {
      throw new Error('Invalid Resolution Filter: Min Height must be less than Max Height');
    }
    const minDuration = parseFloat(filter.minDuration ?? '');
    const maxDuration = parseFloat(filter.maxDuration ?? '');
    if (!isNaN(minDuration) && minDuration < 0) {
      throw new Error('Invalid Duration Filter: Min Duration must not be negative');
    }
    if (!isNaN(maxDuration) && maxDuration < 0) {
      throw new Error('Invalid Duration Filter: Max Duration must not be negative');
    }
    if (!isNaN(minDuration) && !isNaN(maxDuration) && minDuration >= maxDuration) {
      throw new Error('Invalid Duration Filter: Min Duration must be less than Max Duration');
    }
    const bS = parseFloat(filter.boundSouth ?? '');
    const bW = parseFloat(filter.boundWest ?? '');
    const bN = parseFloat(filter.boundNorth ?? '');
    const bE = parseFloat(filter.boundEast ?? '');
    const hasSomeBounds = [bS, bW, bN, bE].some((v) => !isNaN(v));
    const hasAllBounds = [bS, bW, bN, bE].every((v) => !isNaN(v));
    if (hasSomeBounds && !hasAllBounds) {
      throw new Error('Bounding Box: All four coordinates (South, West, North, East) are required');
    }
    if (hasAllBounds && bS >= bN) {
      throw new Error('Bounding Box: South latitude must be less than North latitude');
    }
  }

  async actionWithFilter(
    action: Action,
    filter: Filter,
    source: Source,
    targetAlbum?: Album,
    newTargetAlbumName?: string,
    apiSettings?: ApiSettings
  ): Promise<void> {
    try {
      this.preChecks(filter);
    } catch (error) {
      log(String(error), 'error');
      return;
    }

    const inputError = Core.actionInputError(action.elementId, { source, targetAlbum, newTargetAlbumName });
    if (inputError) {
      log(inputError, 'error');
      return;
    }

    if (this.isBusy) {
      log(
        this.runInFlight
          ? 'The previous task is still stopping (waiting for requests already sent). Try again in a moment.'
          : 'Another task is running',
        'error'
      );
      return;
    }

    const runId = this.startRun();
    this.runInFlight = true;
    // Kept in a local: a newer run replaces this.apiUtils, and this run's
    // writes and summary must keep using its own instance.
    let apiUtils: ApiUtils;
    try {
      apiUtils = new ApiUtils(this, apiSettings ?? apiSettingsDefault, runId);
    } catch (error) {
      // Never leave the busy flags set: that would lock the action bar until reload.
      this.finishRun(runId);
      this.runInFlight = false;
      throw error;
    }
    this.apiUtils = apiUtils;

    try {
      document.dispatchEvent(new Event('change'));
      const startTime = new Date();
      const mediaItems = await this.getAndFilterMedia(filter, source);

      if (!this.isRunActive(runId)) {
        log('Stopped before any items were changed');
        return;
      }

      if (!mediaItems?.length) {
        log('No items to process');
        return;
      }

      await this.executeAction(action, {
        mediaItems,
        source,
        targetAlbum,
        newTargetAlbumName,
        preserveOrder: Boolean(filter.similarityThreshold ?? filter.sortBySize),
        apiUtils,
      });

      const elapsed = timeToHHMMSS(new Date().getTime() - startTime.getTime());
      const failedCount = apiUtils.failedItems.length;
      const notProcessedCount = apiUtils.notProcessedItems.length;
      if (failedCount > 0) {
        log(`${failedCount} items could not be processed. See the errors above; the browser console lists their keys.`, 'error');
      }
      if (!this.isRunActive(runId) || notProcessedCount > 0) {
        // Never green: the user stopped the task, so some of it may not have run.
        const failedPart = failedCount > 0 ? `, ${failedCount} failed` : '';
        log(`Stopped: ${apiUtils.appliedCount} items applied, ${notProcessedCount} not processed${failedPart} (${elapsed})`, 'error');
      } else if (failedCount > 0) {
        log(`Task finished with errors in ${elapsed}`, 'error');
      } else {
        log(`Task completed in ${elapsed}`, 'success');
      }
    } catch (error) {
      if (error instanceof TaskStoppedError) {
        log(`Stopped: ${error.message}. ${apiUtils.appliedCount} items applied`, 'error');
      } else {
        log((error instanceof Error ? error.stack : String(error)) ?? 'Unknown error', 'error');
      }
    } finally {
      this.finishRun(runId);
      this.runInFlight = false;
      document.dispatchEvent(new Event('change'));
    }
  }

  async executeAction(action: Action, params: ExecuteActionParams): Promise<void> {
    const apiUtils = params.apiUtils ?? this.apiUtils;
    if (!apiUtils.isActive()) return;
    log(`Items to process: ${params.mediaItems.length}`);

    const actionId = action.elementId;
    const handler = this.actionHandlers[actionId];
    if (!handler) {
      log(`Unknown action: ${actionId}`, 'error');
      return;
    }

    // Before the prep step: never restore or unlock items for an action that can't run.
    const inputError = Core.actionInputError(actionId, params);
    if (inputError) throw new Error(inputError);

    let mediaItems = params.mediaItems;

    // Trash / Locked Folder items must be moved back into the library before
    // a state-changing action can apply to them. Read-only actions skip this.
    const prep = getPrepAction(actionId, params.source);
    if (prep) {
      log(`Source requires items to be ${prep.done} before "${actionId}"`);
      const failedBefore = apiUtils.failedItems.length;
      const notProcessedBefore = apiUtils.notProcessedItems.length;

      await this.actionHandlers[prep.actionId]({ ...params, apiUtils });
      // Checks this run, not the shared flag: a newer run must not revive a stopped one.
      if (!apiUtils.isActive()) return;

      // Restore and unlock record their items by dedupKey. Items that weren't
      // moved stay in the trash / locked folder; don't apply the action to them.
      const notMoved = new Set([
        ...apiUtils.failedItems.slice(failedBefore),
        ...apiUtils.notProcessedItems.slice(notProcessedBefore),
      ]);
      if (notMoved.size > 0) {
        mediaItems = mediaItems.filter((item) => !notMoved.has(item.dedupKey));
        log(`${params.mediaItems.length - mediaItems.length} items were not ${prep.done} and are skipped for "${actionId}"`, 'error');
        if (mediaItems.length === 0) return;
      }
    }

    await handler({ ...params, mediaItems, apiUtils });
  }
}
