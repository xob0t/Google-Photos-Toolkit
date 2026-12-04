import type { Source } from './types';

/** Actions that only read items and must never change their state. */
export const READ_ONLY_ACTIONS: ReadonlySet<string> = new Set(['exportMetadata']);

export interface PrepAction {
  actionId: 'restoreTrash' | 'unLock';
  /** Past participle used in logs and the confirmation dialog. */
  done: string;
  /** Hint shown in the action bar while the source is active. */
  hint: string;
}

/**
 * Sources whose items have to be moved back into the library before a
 * state-changing action can apply to them.
 */
const SOURCE_PREP_ACTIONS: Partial<Record<Source, PrepAction>> = {
  trash: {
    actionId: 'restoreTrash',
    done: 'restored from trash',
    hint: 'Trash source: every action except Export Metadata restores the items from trash first, then applies.',
  },
  lockedFolder: {
    actionId: 'unLock',
    done: 'moved out of the locked folder',
    hint: 'Locked Folder source: every action except Export Metadata moves the items out of the locked folder first, then applies.',
  },
};

/**
 * Returns the step that runs before `actionId` on `source`, e.g. restoring
 * trashed items before adding them to an album. Read-only actions and the
 * prep action itself get no extra step.
 */
export function getPrepAction(actionId: string, source: Source): PrepAction | undefined {
  if (READ_ONLY_ACTIONS.has(actionId)) return undefined;
  const prep = SOURCE_PREP_ACTIONS[source];
  if (!prep || prep.actionId === actionId) return undefined;
  return prep;
}

/** Action bar hint for the source, if it adds a prep step. */
export function getSourceActionHint(source: Source): string | undefined {
  return SOURCE_PREP_ACTIONS[source]?.hint;
}
