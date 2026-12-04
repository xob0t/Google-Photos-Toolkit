import Api from './api/api';
import ApiUtils from './api/api-utils';
import { timeToHHMMSS, isPatternValid } from './utils/helpers';
import log from './ui/logic/log';
import getFromStorage from './utils/getFromStorage';
import * as filters from './filters';
import { apiSettingsDefault } from './api/api-utils-default-presets';
import type { MediaItem, Filter, Source, Action, Album, ApiSettings, LibraryTimelinePage } from './types';

type ActionHandler = (params: ExecuteActionParams) => Promise<void>;

interface ExecuteActionParams {
  mediaItems: MediaItem[];
  source: Source;
  targetAlbum?: Album;
  newTargetAlbumName?: string;
  preserveOrder: boolean;
}

export default class Core {
  isProcessRunning: boolean;
  api: Api;
  apiUtils!: ApiUtils;

  private actionHandlers: Record<string, ActionHandler>;

  constructor() {
    this.isProcessRunning = false;
    this.api = new Api();

    this.actionHandlers = {
      restoreTrash: async (p) => this.apiUtils.restoreFromTrash(p.mediaItems),
      unLock: async (p) => this.apiUtils.removeFromLockedFolder(p.mediaItems),
      lock: async (p) => this.apiUtils.moveToLockedFolder(p.mediaItems),
      toExistingAlbum: async (p) => {
        if (!p.targetAlbum) throw new Error('No target album specified');
        await this.apiUtils.addToExistingAlbum(p.mediaItems, p.targetAlbum, p.preserveOrder);
      },
      toNewAlbum: async (p) => {
        if (!p.newTargetAlbumName) throw new Error('No album name specified');
        await this.apiUtils.addToNewAlbum(p.mediaItems, p.newTargetAlbumName, p.preserveOrder);
      },
      toTrash: async (p) => this.apiUtils.moveToTrash(p.mediaItems),
      removeFromAlbum: async (p) => {
        if (p.source !== 'albums') {
          throw new Error('Remove from album requires the Albums source');
        }
        await this.apiUtils.removeFromAlbum(p.mediaItems);
      },
      toArchive: async (p) => this.apiUtils.sendToArchive(p.mediaItems),
      unArchive: async (p) => this.apiUtils.unArchive(p.mediaItems),
      toFavorite: async (p) => this.apiUtils.setAsFavorite(p.mediaItems),
      unFavorite: async (p) => this.apiUtils.unFavorite(p.mediaItems),
      copyDescFromOther: async (p) => this.apiUtils.copyDescriptionFromOther(p.mediaItems),
      setDateFromFilename: async (p) => this.apiUtils.setTimestampFromFilename(p.mediaItems),
      exportMetadata: async (p) => this.apiUtils.exportMetadata(p.mediaItems),
    };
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
        const sharedLinkItems = await Promise.all(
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
        const albumItems = await Promise.all(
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

    const excludedItemArrays = await Promise.all(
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

    const excludedItemArrays = await Promise.all(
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
   * Called when a library page comes back empty. With no page token, the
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
        // `continue` here re-requested the same page forever.
        if (!mediaPage) {
          Core.assertNotMidListGap('taken date', requestedPageId);
          break;
        }
        nextPageTimestamp = mediaPage.lastItemTimestamp - 1;
        if (!mediaPage.items || mediaPage.items.length === 0) continue;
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
        // `continue` here re-requested the same page forever.
        if (!mediaPage) {
          Core.assertNotMidListGap('taken date', requestedPageId);
          break;
        }
        nextPageTimestamp = mediaPage.lastItemTimestamp - 1;
        if (!mediaPage.items || mediaPage.items.length === 0) continue;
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
        // `continue` here re-requested the same page forever.
        if (!mediaPage) {
          Core.assertNotMidListGap('taken date', requestedPageId);
          break;
        }
        nextPageTimestamp = mediaPage.lastItemTimestamp - 1;
        if (!mediaPage.items || mediaPage.items.length === 0) continue;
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
      if (!mediaPage) {
        Core.assertNotMidListGap('upload date', requestedPageId);
        break;
      }
      if (!mediaPage.items || mediaPage.items.length === 0) continue;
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

    this.isProcessRunning = true;
    document.dispatchEvent(new Event('change'));
    this.apiUtils = new ApiUtils(this, apiSettings ?? apiSettingsDefault);

    try {
      const startTime = new Date();
      const mediaItems = await this.getAndFilterMedia(filter, source);

      if (!mediaItems?.length) {
        log('No items to process');
        return;
      }

      if (!this.isProcessRunning) return;

      await this.executeAction(action, {
        mediaItems,
        source,
        targetAlbum,
        newTargetAlbumName,
        preserveOrder: Boolean(filter.similarityThreshold ?? filter.sortBySize),
      });

      const elapsed = timeToHHMMSS(new Date().getTime() - startTime.getTime());
      const failedCount = this.apiUtils.failedItems.length;
      if (failedCount > 0) {
        log(`${failedCount} items could not be processed. See the errors above; the browser console lists their keys.`, 'error');
        log(`Task finished with errors in ${elapsed}`, 'error');
      } else {
        log(`Task completed in ${elapsed}`, 'success');
      }
    } catch (error) {
      log((error instanceof Error ? error.stack : String(error)) ?? 'Unknown error', 'error');
    } finally {
      this.isProcessRunning = false;
    }
  }

  async executeAction(action: Action, params: ExecuteActionParams): Promise<void> {
    log(`Items to process: ${params.mediaItems.length}`);

    let actionId = action.elementId;
    if (actionId === 'restoreTrash' || params.source === 'trash') actionId = 'restoreTrash';
    if (actionId === 'unLock' || params.source === 'lockedFolder') actionId = 'unLock';

    const handler = this.actionHandlers[actionId];
    if (handler) {
      await handler(params);
    } else {
      log(`Unknown action: ${actionId}`, 'error');
    }
  }
}
