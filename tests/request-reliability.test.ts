import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// api.ts and getFromStorage read the Tampermonkey `unsafeWindow` global through
// windowGlobalData at module load. Stub it so the modules load under Node.
vi.mock('../src/windowGlobalData', () => ({ windowGlobalData: { at: 'token', path: '/', 'f.sid': '1', bl: 'bl' } }));

const logMock = vi.hoisted(() => vi.fn());
vi.mock('../src/ui/logic/log', () => ({ default: logMock }));

import Api, { ApiRequestError, TaskStoppedError } from '../src/api/api';
import ApiUtils from '../src/api/api-utils';
import Core from '../src/gptk-core';
import type { Action, AlbumItemsPage, ApiSettings, LibraryGenericPage, LibraryTimelinePage, MediaItem } from '../src/types';

const settings: ApiSettings = {
  maxConcurrentSingleApiReq: 1,
  maxConcurrentBatchApiReq: 2,
  operationSize: 4,
  lockedFolderOpSize: 4,
  infoSize: 2,
};

function makeItem(key: string): MediaItem {
  return { mediaKey: key, dedupKey: key, timestamp: 0, creationTimestamp: 0 };
}

function makeUtils(): ApiUtils {
  const core = { isProcessRunning: true } as unknown as Core;
  return new ApiUtils(core, settings);
}

/** Lets a test press Stop: `stop()` clears the flag the ApiUtils reads. */
function makeStoppableUtils(): { utils: ApiUtils; stop: () => void } {
  const core = { isProcessRunning: true } as unknown as Core;
  return { utils: new ApiUtils(core, settings), stop: () => (core.isProcessRunning = false) };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function loggedMessages(): string[] {
  return logMock.mock.calls.map((call) => String(call[0]));
}

function rejection(rpcid = 'E1Cajb'): ApiRequestError {
  return new ApiRequestError(`Google API error 3 for ${rpcid}`, { rpcid, code: 3, retryable: false });
}

/** A batchexecute body: the XSSI prefix, a length line, then the envelope. */
function batchBody(envelope: unknown[]): string {
  const json = JSON.stringify([envelope]);
  return `)]}'\n\n${json.length}\n${json}\n`;
}

function textResponse(body: string, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    text: () => Promise.resolve(body),
  } as Response;
}

beforeEach(() => {
  logMock.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// ─── Api.makeApiRequest ─────────────────────────────────────────────

describe('Api.makeApiRequest', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { location: { pathname: '/' } });
  });

  it('returns the parsed payload', async () => {
    const fetchMock = vi.fn().mockResolvedValue(textResponse(batchBody(['wrb.fr', 'w7TP3c', '[1,2]', null, null, null, 'generic'])));
    vi.stubGlobal('fetch', fetchMock);

    await expect(new Api().makeApiRequest('w7TP3c', [])).resolves.toEqual([1, 2]);
  });

  it('throws the error code from an error envelope without retrying', async () => {
    const fetchMock = vi.fn().mockResolvedValue(textResponse(batchBody(['wrb.fr', 'w7TP3c', null, null, null, [3], 'generic'])));
    vi.stubGlobal('fetch', fetchMock);

    const error = await new Api().makeApiRequest('w7TP3c', []).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ApiRequestError);
    expect((error as ApiRequestError).message).toBe('Google API error 3 for w7TP3c');
    expect((error as ApiRequestError).code).toBe(3);
    expect((error as ApiRequestError).retryable).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries a null payload with no error code, then rejects it (#108, #151)', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(textResponse(batchBody(['wrb.fr', 'w7TP3c', null, null, null, null, 'generic'])));
    vi.stubGlobal('fetch', fetchMock);

    const request = new Api().makeApiRequest('w7TP3c', []).catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    const error = await request;

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(error).toBeInstanceOf(ApiRequestError);
    expect((error as ApiRequestError).retryable).toBe(false);
    expect((error as ApiRequestError).message).toContain('Missing payload');
  });

  it('recovers when a missing payload is transient', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(textResponse(batchBody(['wrb.fr', 'lcxiM', null, null, null, null, 'generic'])))
      .mockResolvedValueOnce(textResponse(batchBody(['wrb.fr', 'lcxiM', '["ok"]', null, null, null, 'generic'])));
    vi.stubGlobal('fetch', fetchMock);

    const request = new Api().makeApiRequest('lcxiM', []);
    await vi.runAllTimersAsync();

    await expect(request).resolves.toEqual(['ok']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('passes a timeout signal and retries after a timeout', async () => {
    vi.useFakeTimers();
    const timeout = new DOMException('The operation timed out.', 'TimeoutError');
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(timeout)
      .mockResolvedValueOnce(textResponse(batchBody(['wrb.fr', 'lcxiM', '["ok"]', null, null, null, 'generic'])));
    vi.stubGlobal('fetch', fetchMock);

    const request = new Api().makeApiRequest('lcxiM', []);
    await vi.runAllTimersAsync();

    await expect(request).resolves.toEqual(['ok']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('stays retryable when only some attempts had a missing payload', async () => {
    vi.useFakeTimers();
    const missing = textResponse(batchBody(['wrb.fr', 'w7TP3c', null, null, null, null, 'generic']));
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))
      .mockResolvedValueOnce(missing)
      .mockResolvedValueOnce(missing);
    vi.stubGlobal('fetch', fetchMock);

    const request = new Api().makeApiRequest('w7TP3c', []).catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    const error = await request;

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(error).toBeInstanceOf(ApiRequestError);
    // Not a rejection, so a write batch is not split over a timeout.
    expect((error as ApiRequestError).retryable).toBe(true);
  });

  it('does not retry once the task is stopped', async () => {
    vi.useFakeTimers();
    let active = true;
    const fetchMock = vi.fn().mockImplementation(() => {
      active = false; // Stop pressed while the first attempt was in flight.
      return Promise.resolve(textResponse('', 503));
    });
    vi.stubGlobal('fetch', fetchMock);

    const request = new Api({ isTaskActive: () => active }).makeApiRequest('XwAOJf', []).catch((e: unknown) => e);
    await vi.runAllTimersAsync();

    expect(await request).toBeInstanceOf(TaskStoppedError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends nothing once the task is stopped, even on the first attempt', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const error = await new Api({ isTaskActive: () => false }).makeApiRequest('AQNOFd', []).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(TaskStoppedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('retries HTTP 5xx and gives up with a retryable error', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(textResponse('', 503));
    vi.stubGlobal('fetch', fetchMock);

    const request = new Api().makeApiRequest('lcxiM', []).catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    const error = await request;

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(error).toBeInstanceOf(ApiRequestError);
    expect((error as ApiRequestError).retryable).toBe(true);
    expect((error as ApiRequestError).message).toContain('HTTP 503');
  });
});

// ─── Api.createAlbum ────────────────────────────────────────────────

describe('Api.createAlbum', () => {
  it('returns the new album key', async () => {
    const api = new Api();
    vi.spyOn(api, 'makeApiRequest').mockResolvedValue([['ALBUM_KEY']]);
    await expect(api.createAlbum('Trip')).resolves.toBe('ALBUM_KEY');
  });

  it('throws when no album key comes back', async () => {
    const api = new Api();
    vi.spyOn(api, 'makeApiRequest').mockResolvedValue(null);
    await expect(api.createAlbum('Trip')).rejects.toThrow('Album "Trip" was not created');
  });

  it('stops addToNewAlbum before adding anything', async () => {
    const utils = makeUtils();
    vi.spyOn(utils.api, 'makeApiRequest').mockResolvedValue([[]]);
    const add = vi.spyOn(utils.api, 'addItemsToAlbum');

    await expect(utils.addToNewAlbum([makeItem('a')], 'Trip')).rejects.toThrow('was not created');
    expect(add).not.toHaveBeenCalled();
  });
});

// ─── ApiUtils.getAllItems ───────────────────────────────────────────

describe('ApiUtils.getAllItems', () => {
  it('refreshes albums across empty pages with missing or empty item lists (#160)', async () => {
    const utils = makeUtils();
    const request = vi.spyOn(utils.api, 'makeApiRequest')
      .mockResolvedValueOnce([[['a']], 'p2'])
      .mockResolvedValueOnce([null, 'p3'])
      .mockResolvedValueOnce([[], 'p4'])
      .mockResolvedValueOnce([[['b']]]);

    const albums = await utils.getAllAlbums();

    expect(albums.map((album) => album.mediaKey)).toEqual(['a', 'b']);
    expect(request.mock.calls.map(([, data]) => (data as unknown[])[0])).toEqual([null, 'p2', 'p3', 'p4']);
  });

  it.each([
    { payload: [[]] },
    { payload: [null, null] },
    { payload: [] },
  ])('finishes an album refresh on an empty final page ($payload)', async ({ payload }) => {
    const utils = makeUtils();
    const request = vi.spyOn(utils.api, 'makeApiRequest')
      .mockResolvedValueOnce([[['a']], 'p2'])
      .mockResolvedValueOnce(payload);

    const albums = await utils.getAllAlbums();

    expect(albums.map((album) => album.mediaKey)).toEqual(['a']);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('still rejects a missing album response', async () => {
    const utils = makeUtils();
    vi.spyOn(utils.api, 'makeApiRequest')
      .mockResolvedValueOnce([[['a']], 'p2'])
      .mockResolvedValueOnce(null);

    await expect(utils.getAllAlbums()).rejects.toThrow('came back empty');
  });

  it('aborts when an empty page points back to an earlier page', async () => {
    const utils = makeUtils();
    const get = vi.spyOn(utils.api, 'getAlbums')
      .mockResolvedValueOnce({ nextPageId: 'p2' })
      .mockResolvedValueOnce({ items: [], nextPageId: 'p3' })
      .mockResolvedValueOnce({ items: [], nextPageId: 'p2' })
      .mockRejectedValue(new Error('unexpected extra request'));

    await expect(utils.getAllAlbums()).rejects.toThrow('repeated page token');
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('keeps the album title when skipping an empty page', async () => {
    const utils = makeUtils();
    vi.spyOn(utils.api, 'getAlbumPage')
      .mockResolvedValueOnce({ title: 'Trip', items: [makeItem('a')], nextPageId: 'p2' })
      .mockResolvedValueOnce({ items: [], nextPageId: 'p3' })
      .mockResolvedValueOnce({ items: [makeItem('b')] });

    await expect(utils.getAllMediaInAlbumWithContext('ALB')).resolves.toEqual({
      title: 'Trip', items: [makeItem('a'), makeItem('b')],
    });
  });

  it('rethrows when a page fails instead of returning a partial list', async () => {
    const utils = makeUtils();
    vi.spyOn(utils.api, 'getAlbumPage')
      .mockResolvedValueOnce({ items: [makeItem('a')], nextPageId: 'p2' } as AlbumItemsPage)
      .mockRejectedValueOnce(new Error('network down'));

    await expect(utils.getAllMediaInAlbum('ALB')).rejects.toThrow('network down');
  });

  it('rethrows from getAllMediaInAlbumWithContext too', async () => {
    const utils = makeUtils();
    vi.spyOn(utils.api, 'getAlbumPage')
      .mockResolvedValueOnce({ items: [makeItem('a')], nextPageId: 'p2' } as AlbumItemsPage)
      .mockRejectedValueOnce(new Error('network down'));

    await expect(utils.getAllMediaInAlbumWithContext('ALB')).rejects.toThrow('network down');
  });

  it('throws when a later page comes back empty', async () => {
    const utils = makeUtils();
    vi.spyOn(utils.api, 'getAlbumPage')
      .mockResolvedValueOnce({ items: [makeItem('a')], nextPageId: 'p2' } as AlbumItemsPage)
      .mockResolvedValueOnce(null as unknown as AlbumItemsPage);

    await expect(utils.getAllMediaInAlbum('ALB')).rejects.toThrow('came back empty');
  });

  it('throws when a later page has an empty item list and no next token', async () => {
    const utils = makeUtils();
    vi.spyOn(utils.api, 'getAlbumPage')
      .mockResolvedValueOnce({ items: [makeItem('a')], nextPageId: 'p2' } as AlbumItemsPage)
      .mockResolvedValueOnce({ items: [] as MediaItem[] } as AlbumItemsPage);

    await expect(utils.getAllMediaInAlbum('ALB')).rejects.toThrow('came back empty');
  });

  it('treats an empty first page as an empty list', async () => {
    const utils = makeUtils();
    vi.spyOn(utils.api, 'getTrashItems').mockResolvedValueOnce(null as unknown as AlbumItemsPage);

    await expect(utils.getAllTrashItems()).resolves.toEqual([]);
  });

  it('aborts album exclusion when the exclusion list cannot be read', async () => {
    const core = new Core();
    core.isProcessRunning = true;
    core.apiUtils = new ApiUtils(core, settings);
    vi.spyOn(core.apiUtils.api, 'getAlbumPage')
      .mockResolvedValueOnce({ items: [makeItem('a')], nextPageId: 'p2' } as AlbumItemsPage)
      .mockRejectedValueOnce(new Error('network down'));

    await expect(core.excludeAlbumItems([makeItem('a'), makeItem('b')], { albumsExclude: 'ALB' })).rejects.toThrow('network down');
  });

  it('aborts album exclusion when a continuation page has no items', async () => {
    const core = new Core();
    core.isProcessRunning = true;
    core.apiUtils = new ApiUtils(core, settings);
    vi.spyOn(core.apiUtils.api, 'getAlbumPage')
      .mockResolvedValueOnce({ items: [makeItem('a')], nextPageId: 'p2' } as AlbumItemsPage)
      .mockResolvedValueOnce({ items: [] as MediaItem[] } as AlbumItemsPage);

    await expect(core.excludeAlbumItems([makeItem('a'), makeItem('b')], { albumsExclude: 'ALB' })).rejects.toThrow('came back empty');
  });
});

// ─── Write batches ──────────────────────────────────────────────────

describe('ApiUtils.executeWithConcurrency (writes)', () => {
  it('applies the good items of a rejected batch and reports the bad ones', async () => {
    const utils = makeUtils();
    const applied: string[] = [];
    const add = vi.spyOn(utils.api, 'addItemsToAlbum').mockImplementation((keys: string[]) => {
      if (keys.includes('bad1') || keys.includes('bad2')) return Promise.reject(rejection());
      applied.push(...keys);
      return Promise.resolve(null);
    });

    const items = ['a', 'bad1', 'b', 'c', 'd', 'e', 'bad2', 'f'].map(makeItem);
    await utils.addToExistingAlbum(items, { mediaKey: 'ALB', title: 'Album', isShared: false, itemCount: 0 });

    expect(applied.sort()).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(utils.failedItems).toEqual(['bad1', 'bad2']);
    // Every call targets the same album.
    for (const call of add.mock.calls) expect(call[1]).toBe('ALB');
  });

  it('does not split a batch that failed for transport reasons', async () => {
    const utils = makeUtils();
    const archive = vi.spyOn(utils.api, 'setArchive').mockRejectedValue(
      new ApiRequestError('w7TP3c request failed after 3 attempts: HTTP 503', { rpcid: 'w7TP3c', retryable: true })
    );

    await utils.sendToArchive(['a', 'b', 'c'].map(makeItem));

    expect(archive).toHaveBeenCalledTimes(1);
    expect(utils.failedItems).toEqual(['a', 'b', 'c']);
  });

  it('counts a null result from a write as success', async () => {
    const utils = makeUtils();
    vi.spyOn(utils.api, 'moveToLockedFolder').mockResolvedValue(null);

    await utils.moveToLockedFolder(['a', 'b'].map(makeItem));

    expect(utils.failedItems).toEqual([]);
  });

  it('stops splitting when every item is rejected', async () => {
    const utils = makeUtils();
    utils.operationSize = 200;
    const trash = vi.spyOn(utils.api, 'moveItemsToTrash').mockRejectedValue(rejection('XwAOJf'));

    const items = Array.from({ length: 200 }, (_, i) => makeItem(`k${i}`));
    await utils.moveToTrash(items);

    expect(utils.failedItems).toHaveLength(200);
    // Full bisection would take 2n - 1 = 399 requests.
    expect(trash.mock.calls.length).toBeLessThan(150);
  });

  it('sends no more writes after Stop during splitting and keeps what was applied', async () => {
    const { utils, stop } = makeStoppableUtils();
    const trash = vi.spyOn(utils.api, 'moveItemsToTrash').mockImplementation((keys: string[]) => {
      if (keys.length === 4) return Promise.reject(rejection('XwAOJf'));
      stop(); // Stop pressed while the left half was in flight.
      return Promise.resolve(null);
    });

    await utils.moveToTrash(['a', 'b', 'c', 'd'].map(makeItem));

    // The whole batch, then the left half. The right half is never sent.
    expect(trash.mock.calls.map((call) => call[0])).toEqual([['a', 'b', 'c', 'd'], ['a', 'b']]);
    expect(utils.appliedCount).toBe(2);
    expect(utils.notProcessedItems).toEqual(['c', 'd']);
    expect(utils.failedItems).toEqual([]);
  });

  it('reports chunks that never started after Stop as not processed', async () => {
    const { utils, stop } = makeStoppableUtils();
    utils.maxConcurrentBatchApiReq = 1;
    vi.spyOn(utils.api, 'setArchive').mockImplementation(() => {
      stop();
      return Promise.resolve(null);
    });

    await utils.sendToArchive(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'].map(makeItem));

    expect(utils.appliedCount).toBe(4);
    expect(utils.notProcessedItems).toEqual(['e', 'f', 'g', 'h', 'i']);
  });

  it('shares one rejection budget across the chunks of a timestamp update', async () => {
    const utils = makeUtils();
    const keys = Array.from({ length: 200 }, (_, i) => `k${i}`);
    vi.spyOn(utils.api, 'getBatchMediaInfo').mockImplementation((chunk: string[]) =>
      Promise.resolve(chunk.map((mediaKey) => ({ mediaKey, fileName: 'IMG_20230515_143022.jpg' })) as never)
    );
    const setTimestamp = vi.spyOn(utils.api, 'setItemsTimestamp').mockRejectedValue(rejection('DaSgWe'));

    await utils.setTimestampFromFilename(keys.map(makeItem));

    expect(utils.failedItems).toHaveLength(200);
    // 50 chunks of 4. A fresh budget per chunk never reaches the cap and
    // splits every chunk fully: 7 requests each, 350 in total.
    expect(setTimestamp.mock.calls.length).toBeLessThan(150);
    expect(loggedMessages().some((m) => m.includes('stopped isolating rejected items after 50 consecutive rejections'))).toBe(true);
  });

  it('logs the method name without the "bound " prefix', async () => {
    const utils = makeUtils();
    vi.spyOn(utils.api, 'setFavorite').mockRejectedValue(rejection('Ftfh0'));

    await utils.setAsFavorite([makeItem('a')]);

    const messages = logMock.mock.calls.map((call) => String(call[0]));
    expect(messages.some((m) => m.startsWith('setFavorite failed: Google API error 3'))).toBe(true);
    expect(messages.some((m) => m.includes('bound '))).toBe(false);
  });
});

// ─── Read batches ───────────────────────────────────────────────────

describe('ApiUtils.getBatchMediaInfoChunked (reads)', () => {
  it('aborts when a chunk fails instead of returning partial info', async () => {
    const utils = makeUtils();
    const info = vi
      .spyOn(utils.api, 'getBatchMediaInfo')
      .mockResolvedValueOnce([{ mediaKey: 'a' }, { mediaKey: 'b' }] as never)
      .mockRejectedValueOnce(rejection('EWgK9e'));

    await expect(utils.getBatchMediaInfoChunked(['a', 'b', 'c', 'd'].map(makeItem))).rejects.toThrow(
      'getBatchMediaInfo failed for a batch of 2 items'
    );
    // A read is never bisected.
    expect(info).toHaveBeenCalledTimes(2);
  });

  it('aborts when a chunk is missing info for one of its items', async () => {
    const utils = makeUtils();
    vi.spyOn(utils.api, 'getBatchMediaInfo').mockResolvedValue([{ mediaKey: 'a', takesUpSpace: true }] as never);

    await expect(utils.getBatchMediaInfoChunked(['a', 'b'].map(makeItem))).rejects.toThrow(
      'getBatchMediaInfo returned no info for 1 of 2 items'
    );
  });

  it('aborts the space filter when media info is partial', async () => {
    const core = runningCore();
    core.apiUtils = new ApiUtils(core, settings);
    vi.spyOn(core.apiUtils.api, 'getBatchMediaInfo').mockResolvedValue([{ mediaKey: 'a', takesUpSpace: true }] as never);

    await expect(core.applyFilters(['a', 'b'].map(makeItem), { space: 'non-consuming' }, 'library')).rejects.toThrow('returned no info');
  });

  it('aborts when a chunk returns no data', async () => {
    const utils = makeUtils();
    vi.spyOn(utils.api, 'getBatchMediaInfo').mockResolvedValue(null as never);

    await expect(utils.getBatchMediaInfoChunked([makeItem('a')])).rejects.toThrow('returned no data');
  });
});

// ─── Core library loops ─────────────────────────────────────────────

function timelinePage(keys: string[], timestamp: number, nextPageId?: string): LibraryTimelinePage {
  return {
    items: keys.map((k) => ({ ...makeItem(k), timestamp })),
    nextPageId,
    lastItemTimestamp: timestamp,
  } as LibraryTimelinePage;
}

function runningCore(): Core {
  const core = new Core();
  core.isProcessRunning = true;
  return core;
}

describe('Core.getLibraryItemsByTakenDate', () => {
  it.each([
    ['all items', {}],
    ['include', { intervalType: 'include', lowerBoundaryDate: '1970-01-01' }],
    ['exclude', { intervalType: 'exclude', higherBoundaryDate: '1970-01-01' }],
  ] as const)('skips empty pages without losing the timestamp cursor (%s)', async (_name, filter) => {
    const core = runningCore();
    const get = vi.spyOn(core.api, 'getItemsByTakenDate')
      .mockResolvedValueOnce(timelinePage(['a'], 5000, 'p2'))
      .mockResolvedValueOnce(timelinePage([], NaN, 'p3'))
      .mockResolvedValueOnce(timelinePage(['b'], 3000))
      .mockResolvedValue(timelinePage([], NaN));

    const items = await core.getLibraryItemsByTakenDate({ ...filter });

    expect(items.map((item) => item.mediaKey)).toEqual(['a', 'b']);
    expect(get).toHaveBeenNthCalledWith(3, 4999, null, 'p3');
  });

  it('stops at an empty page in the "include" loop instead of re-requesting it forever', async () => {
    const core = runningCore();
    const pages = [timelinePage(['a'], 5000)];
    const get = vi.spyOn(core.api, 'getItemsByTakenDate').mockImplementation(() => {
      // Guard: if the loop regresses, end it via the cancel flag so the test fails instead of hanging.
      if (get.mock.calls.length > 10) core.isProcessRunning = false;
      return Promise.resolve((pages.shift() ?? null) as LibraryTimelinePage);
    });

    const items = await core.getLibraryItemsByTakenDate({ intervalType: 'include', higherBoundaryDate: '2030-01-01' });

    expect(items.map((i) => i.mediaKey)).toEqual(['a']);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('stops at an empty page in the "exclude" loop', async () => {
    const core = runningCore();
    const get = vi.spyOn(core.api, 'getItemsByTakenDate').mockResolvedValue(null as unknown as LibraryTimelinePage);

    const items = await core.getLibraryItemsByTakenDate({ intervalType: 'exclude', lowerBoundaryDate: '2020-01-01' });

    expect(items).toEqual([]);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('throws when a page requested by page token comes back empty', async () => {
    const core = runningCore();
    vi.spyOn(core.api, 'getItemsByTakenDate')
      .mockResolvedValueOnce(timelinePage(['a'], 5000, 'p2'))
      .mockResolvedValue(null as unknown as LibraryTimelinePage);

    await expect(core.getLibraryItemsByTakenDate({})).rejects.toThrow('came back empty');
  });

  it.each([
    ['all items', {}],
    ['"include" interval', { intervalType: 'include', higherBoundaryDate: '2030-01-01' }],
    ['"exclude" interval', { intervalType: 'exclude', lowerBoundaryDate: '1970-01-01T00:00:01Z', higherBoundaryDate: '1970-01-01T00:00:02Z' }],
  ] as const)('throws when a page requested by page token has no items (%s)', async (_name, filter) => {
    const core = runningCore();
    vi.spyOn(core.api, 'getItemsByTakenDate')
      .mockResolvedValueOnce(timelinePage(['a'], 5000, 'p2'))
      .mockResolvedValue(timelinePage([], NaN));

    await expect(core.getLibraryItemsByTakenDate({ ...filter })).rejects.toThrow('came back empty');
  });

  it('ends normally when a timestamp-only page has no items (end of the timeline)', async () => {
    const core = runningCore();
    const get = vi
      .spyOn(core.api, 'getItemsByTakenDate')
      .mockResolvedValueOnce(timelinePage(['a'], 5000))
      .mockResolvedValue(timelinePage([], NaN));

    const items = await core.getLibraryItemsByTakenDate({ intervalType: 'include', higherBoundaryDate: '2030-01-01' });

    expect(items.map((i) => i.mediaKey)).toEqual(['a']);
    expect(get).toHaveBeenCalledTimes(2);
    // The second request paged by timestamp, without a token.
    expect(get.mock.calls[1][2]).toBeNull();
  });
});

describe('Core.getLibraryItemsByUploadDate', () => {
  it('skips empty pages with a next token', async () => {
    const core = runningCore();
    const get = vi.spyOn(core.api, 'getItemsByUploadedDate')
      .mockResolvedValueOnce({ items: [makeItem('a')], nextPageId: 'p2' })
      .mockResolvedValueOnce({ nextPageId: 'p3' })
      .mockResolvedValueOnce({ items: [makeItem('b')] });

    const items = await core.getLibraryItemsByUploadDate({ dateType: 'uploaded' });

    expect(items.map((item) => item.mediaKey)).toEqual(['a', 'b']);
    expect(get).toHaveBeenNthCalledWith(3, 'p3');
  });

  it('throws when a later page comes back empty instead of returning part of the library', async () => {
    const core = runningCore();
    const get = vi
      .spyOn(core.api, 'getItemsByUploadedDate')
      .mockResolvedValueOnce({ items: [makeItem('a')], nextPageId: 'p2' } as LibraryGenericPage)
      .mockResolvedValue(null as unknown as LibraryGenericPage);

    await expect(core.getLibraryItemsByUploadDate({ dateType: 'uploaded' })).rejects.toThrow('came back empty');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('returns an empty list when the first page is empty', async () => {
    const core = runningCore();
    vi.spyOn(core.api, 'getItemsByUploadedDate').mockResolvedValue(null as unknown as LibraryGenericPage);

    await expect(core.getLibraryItemsByUploadDate({ dateType: 'uploaded' })).resolves.toEqual([]);
  });

  it('throws when a later page has an empty item list and no next token', async () => {
    const core = runningCore();
    vi.spyOn(core.api, 'getItemsByUploadedDate')
      .mockResolvedValueOnce({ items: [makeItem('a')], nextPageId: 'p2' } as LibraryGenericPage)
      .mockResolvedValue({ items: [] as MediaItem[] } as LibraryGenericPage);

    await expect(core.getLibraryItemsByUploadDate({ dateType: 'uploaded' })).rejects.toThrow('came back empty');
  });

  it('returns an empty list when the first page has no items', async () => {
    const core = runningCore();
    vi.spyOn(core.api, 'getItemsByUploadedDate').mockResolvedValue({ items: [] as MediaItem[] } as LibraryGenericPage);

    await expect(core.getLibraryItemsByUploadDate({ dateType: 'uploaded' })).resolves.toEqual([]);
  });
});

// ─── Core.actionWithFilter summary ──────────────────────────────────

describe('Core.actionWithFilter', () => {
  beforeEach(() => {
    vi.stubGlobal('document', { dispatchEvent: vi.fn() });
  });

  const archiveAction = { elementId: 'toArchive' } as Action;

  it('reports failed items instead of a green "Task completed"', async () => {
    const core = new Core();
    vi.spyOn(core, 'getAndFilterMedia').mockResolvedValue(['a', 'bad', 'b'].map(makeItem));
    vi.spyOn(Api.prototype, 'setArchive').mockImplementation((keys: string[]) =>
      keys.includes('bad') ? Promise.reject(rejection('w7TP3c')) : Promise.resolve(null)
    );

    await core.actionWithFilter(archiveAction, {}, 'library', undefined, undefined, settings);

    const calls = logMock.mock.calls.map((call) => [String(call[0]), call[1]]);
    expect(calls).toContainEqual(['1 items could not be processed. See the errors above; the browser console lists their keys.', 'error']);
    expect(calls.some(([message, type]) => message.startsWith('Task finished with errors') && type === 'error')).toBe(true);
    expect(calls.some(([message]) => message.startsWith('Task completed'))).toBe(false);
  });

  it('reports a run stopped during splitting as stopped, never "Task completed"', async () => {
    const core = new Core();
    vi.spyOn(core, 'getAndFilterMedia').mockResolvedValue(['a', 'b', 'c', 'd'].map(makeItem));
    const archive = vi.spyOn(Api.prototype, 'setArchive').mockImplementation((keys: string[]) => {
      if (keys.length === 4) return Promise.reject(rejection('w7TP3c'));
      core.isProcessRunning = false; // Stop button
      return Promise.resolve(null);
    });

    await core.actionWithFilter(archiveAction, {}, 'library', undefined, undefined, settings);

    expect(archive).toHaveBeenCalledTimes(2);
    const calls = logMock.mock.calls.map((call) => [String(call[0]), call[1]]);
    expect(calls.some(([message, type]) => message.startsWith('Stopped: 2 items applied, 2 not processed') && type === 'error')).toBe(true);
    expect(calls.some(([message]) => message.startsWith('Task completed'))).toBe(false);
  });

  it('refuses a new run until a stopped run has unwound, and the stopped run sends nothing', async () => {
    const core = new Core();
    const readA = deferred<MediaItem[]>();
    const getMedia = vi
      .spyOn(core, 'getAndFilterMedia')
      .mockReturnValueOnce(readA.promise)
      .mockResolvedValueOnce([makeItem('b1')]);
    const archive = vi.spyOn(Api.prototype, 'setArchive').mockResolvedValue(null);

    const runA = core.actionWithFilter(archiveAction, {}, 'library', undefined, undefined, settings);
    core.isProcessRunning = false; // Stop A while it is still reading
    expect(core.isBusy).toBe(true);

    // B is refused while A is still unwinding; it doesn't take over the running flag.
    await core.actionWithFilter(archiveAction, {}, 'library', undefined, undefined, settings);
    expect(getMedia).toHaveBeenCalledTimes(1);
    expect(core.isProcessRunning).toBe(false);
    expect(loggedMessages().some((m) => m.startsWith('The previous task is still stopping'))).toBe(true);

    readA.resolve(['a1', 'a2'].map(makeItem));
    await runA;
    expect(archive).not.toHaveBeenCalled();
    expect(core.isBusy).toBe(false);

    // Once A has unwound, a new run works normally.
    await core.actionWithFilter(archiveAction, {}, 'library', undefined, undefined, settings);
    expect(archive.mock.calls.map((call) => call[0])).toEqual([['b1']]);
    expect(core.isProcessRunning).toBe(false);
  });

  it('sends no more writes from a stopped run once a new run has started', async () => {
    const core = new Core();
    const firstWrite = deferred<null>();
    const readB = deferred<MediaItem[]>();
    vi.spyOn(core, 'getAndFilterMedia')
      .mockResolvedValueOnce(['a1', 'a2', 'a3', 'a4', 'a5'].map(makeItem))
      .mockReturnValueOnce(readB.promise);
    const archive = vi
      .spyOn(Api.prototype, 'setArchive')
      .mockReturnValueOnce(firstWrite.promise)
      .mockResolvedValue(null);
    const oneAtATime: ApiSettings = { ...settings, maxConcurrentBatchApiReq: 1 };

    const runA = core.actionWithFilter(archiveAction, {}, 'library', undefined, undefined, oneAtATime);
    await vi.waitFor(() => expect(archive).toHaveBeenCalledTimes(1));
    core.isProcessRunning = false; // Stop A during its first write
    const runB = core.actionWithFilter(archiveAction, {}, 'library', undefined, undefined, oneAtATime);

    firstWrite.resolve(null);
    await runA;

    // A's second chunk (a5) is not sent; B was refused while A was unwinding.
    expect(archive.mock.calls.map((call) => call[0])).toEqual([['a1', 'a2', 'a3', 'a4']]);
    expect(loggedMessages().some((m) => m.startsWith('Stopped: 4 items applied, 1 not processed'))).toBe(true);

    readB.resolve([]);
    await runB;
  });

  it('stays busy until every parallel album read has settled, even after one fails', async () => {
    const core = new Core();
    const slowAlbum = deferred<{ title?: string; items: MediaItem[] }>();
    vi.spyOn(ApiUtils.prototype, 'getAllAlbums').mockResolvedValue([]);
    vi.spyOn(ApiUtils.prototype, 'getAllMediaInAlbumWithContext').mockImplementation((albumMediaKey: string) =>
      albumMediaKey === 'A' ? Promise.reject(new Error('page failed')) : slowAlbum.promise
    );
    const archive = vi.spyOn(Api.prototype, 'setArchive').mockResolvedValue(null);

    const run = core.actionWithFilter(archiveAction, { albumsInclude: ['A', 'B'] }, 'albums', undefined, undefined, settings);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Album A failed, but B is still pending: the run must not be released yet.
    expect(core.isBusy).toBe(true);

    slowAlbum.resolve({ items: [makeItem('b1')] });
    await run;
    expect(core.isBusy).toBe(false);
    expect(archive).not.toHaveBeenCalled();
    expect(loggedMessages().some((m) => m.includes('page failed'))).toBe(true);
  });

  it('logs "Task completed" when every item was applied', async () => {
    const core = new Core();
    vi.spyOn(core, 'getAndFilterMedia').mockResolvedValue(['a', 'b'].map(makeItem));
    vi.spyOn(Api.prototype, 'setArchive').mockResolvedValue(null);

    await core.actionWithFilter(archiveAction, {}, 'library', undefined, undefined, settings);

    const calls = logMock.mock.calls.map((call) => [String(call[0]), call[1]]);
    expect(calls.some(([message, type]) => message.startsWith('Task completed') && type === 'success')).toBe(true);
  });
});
