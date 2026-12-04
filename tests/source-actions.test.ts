import { describe, it, expect, vi } from 'vitest';

// gptk-core transitively imports windowGlobalData, which reads the Tampermonkey
// `unsafeWindow` global at module load. Stub it so the module loads under Node.
vi.mock('../src/windowGlobalData', () => ({ windowGlobalData: {} }));
vi.mock('../src/ui/logic/log', () => ({ default: vi.fn() }));

import Core from '../src/gptk-core';
import type ApiUtils from '../src/api/api-utils';
import { getPrepAction } from '../src/source-actions';
import type { MediaItem, Source } from '../src/types';

describe('getPrepAction', () => {
  it('restores trashed items before state-changing actions', () => {
    expect(getPrepAction('toExistingAlbum', 'trash')?.actionId).toBe('restoreTrash');
    expect(getPrepAction('toArchive', 'trash')?.actionId).toBe('restoreTrash');
  });

  it('unlocks locked-folder items before state-changing actions', () => {
    expect(getPrepAction('toNewAlbum', 'lockedFolder')?.actionId).toBe('unLock');
  });

  it('adds no step for read-only actions', () => {
    expect(getPrepAction('exportMetadata', 'trash')).toBeUndefined();
    expect(getPrepAction('exportMetadata', 'lockedFolder')).toBeUndefined();
  });

  it('adds no step for the prep action itself or other sources', () => {
    expect(getPrepAction('restoreTrash', 'trash')).toBeUndefined();
    expect(getPrepAction('unLock', 'lockedFolder')).toBeUndefined();
    expect(getPrepAction('toArchive', 'library')).toBeUndefined();
  });
});

describe('Core.executeAction source handling', () => {
  const items: MediaItem[] = [
    { mediaKey: 'a', dedupKey: 'dedup-a', timestamp: 0, creationTimestamp: 0 },
    { mediaKey: 'b', dedupKey: 'dedup-b', timestamp: 0, creationTimestamp: 0 },
  ];

  interface Fake {
    active: boolean;
    failedItems: unknown[];
    notProcessedItems: unknown[];
    [method: string]: unknown;
  }

  function setup(): { core: Core; utils: Fake; calls: string[]; received: Record<string, string[]> } {
    const calls: string[] = [];
    const received: Record<string, string[]> = {};
    const record = (name: string) => async (mediaItems: MediaItem[]): Promise<void> => {
      calls.push(name);
      received[name] = mediaItems.map((item) => item.mediaKey);
    };
    const core = new Core();
    core.isProcessRunning = true;
    const utils: Fake = {
      active: true,
      failedItems: [],
      notProcessedItems: [],
      isActive: () => utils.active,
      restoreFromTrash: record('restoreFromTrash'),
      removeFromLockedFolder: record('removeFromLockedFolder'),
      addToExistingAlbum: record('addToExistingAlbum'),
      exportMetadata: record('exportMetadata'),
    };
    core.apiUtils = utils as unknown as ApiUtils;
    return { core, utils, calls, received };
  }

  const run = (core: Core, elementId: string, source: Source): Promise<void> =>
    core.executeAction(
      { elementId },
      { mediaItems: items, source, targetAlbum: { mediaKey: 'album' } as never, preserveOrder: false }
    );

  it('exports metadata from trash without restoring (#152)', async () => {
    const { core, calls } = setup();
    await run(core, 'exportMetadata', 'trash');
    expect(calls).toEqual(['exportMetadata']);
  });

  it('exports metadata from the locked folder without unlocking', async () => {
    const { core, calls } = setup();
    await run(core, 'exportMetadata', 'lockedFolder');
    expect(calls).toEqual(['exportMetadata']);
  });

  it('restores from trash, then adds to the album', async () => {
    const { core, calls, received } = setup();
    await run(core, 'toExistingAlbum', 'trash');
    expect(calls).toEqual(['restoreFromTrash', 'addToExistingAlbum']);
    expect(received.addToExistingAlbum).toEqual(['a', 'b']);
  });

  it('unlocks, then adds to the album', async () => {
    const { core, calls } = setup();
    await run(core, 'toExistingAlbum', 'lockedFolder');
    expect(calls).toEqual(['removeFromLockedFolder', 'addToExistingAlbum']);
  });

  it('restores only once for the Restore action', async () => {
    const { core, calls } = setup();
    await run(core, 'restoreTrash', 'trash');
    expect(calls).toEqual(['restoreFromTrash']);
  });

  it('does not run the action if stopped during the restore', async () => {
    const { core, utils, calls } = setup();
    utils.restoreFromTrash = async (): Promise<void> => {
      calls.push('restoreFromTrash');
      utils.active = false;
    };
    await run(core, 'toExistingAlbum', 'trash');
    expect(calls).toEqual(['restoreFromTrash']);
  });

  it('does not run the action of a stale run, even if a newer run set the shared flag', async () => {
    const { core, utils, calls } = setup();
    utils.restoreFromTrash = async (): Promise<void> => {
      calls.push('restoreFromTrash');
      utils.active = false; // this run was stopped...
      core.isProcessRunning = true; // ...and a newer run started
    };
    await run(core, 'toExistingAlbum', 'trash');
    expect(calls).toEqual(['restoreFromTrash']);
  });

  it('skips items whose restore failed or was not attempted', async () => {
    const { core, utils, calls, received } = setup();
    utils.restoreFromTrash = async (): Promise<void> => {
      calls.push('restoreFromTrash');
      utils.failedItems.push('dedup-a');
    };
    await run(core, 'toExistingAlbum', 'trash');
    expect(calls).toEqual(['restoreFromTrash', 'addToExistingAlbum']);
    expect(received.addToExistingAlbum).toEqual(['b']);
  });

  it('restores nothing when the target album is missing', async () => {
    const { core, calls } = setup();
    const error = await core
      .executeAction({ elementId: 'toExistingAlbum' }, { mediaItems: items, source: 'trash', preserveOrder: false })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(calls).toEqual([]);
  });

  it('restores nothing for a new album without a name', async () => {
    const { core, calls } = setup();
    await core
      .executeAction({ elementId: 'toNewAlbum' }, { mediaItems: items, source: 'trash', preserveOrder: false })
      .catch(() => undefined);
    expect(calls).toEqual([]);
  });

  it('skips the action when no item was unlocked', async () => {
    const { core, utils, calls } = setup();
    utils.removeFromLockedFolder = async (): Promise<void> => {
      calls.push('removeFromLockedFolder');
      utils.notProcessedItems.push('dedup-a', 'dedup-b');
    };
    await run(core, 'toExistingAlbum', 'lockedFolder');
    expect(calls).toEqual(['removeFromLockedFolder']);
  });
});
