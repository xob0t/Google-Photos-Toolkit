import { generateFilterDescription } from './filter-description-gen';
import getFormData from './utils/getFormData';
import { disableActionBar } from './utils/disable-action-bar';
import { core } from '../../globals';
import { getSourceActionHint } from '../../source-actions';
import type { Filter, Source } from '../../types';

export function updateUI(): void {
  function toggleVisibility(element: HTMLElement, toggle: boolean): void {
    const allDescendants = element.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>('input, select, button, textarea');
    if (toggle) {
      element.style.display = 'block';
      for (const node of allDescendants) node.disabled = false;
    } else {
      element.style.display = 'none';
      for (const node of allDescendants) node.disabled = true;
    }
  }

  function filterPreviewUpdate(): void {
    const previewElement = document.querySelector('.filter-preview span');
    if (!previewElement) return;
    try {
      const description = generateFilterDescription(getFormData('.filters-form'));
      previewElement.textContent = description;
    } catch {
      previewElement.textContent = 'Failed to generate description';
    }
  }

  function isActiveTab(tabName: string): boolean {
    const checkedInput = document.querySelector('input[name="source"]:checked');
    return checkedInput?.id === tabName;
  }

  function lockedFolderTabState(): void {
    const lockedFolderTab = document.getElementById('lockedFolder') as HTMLInputElement | null;
    if (lockedFolderTab && !window.location.href.includes('lockedfolder')) {
      lockedFolderTab.disabled = true;
      if (lockedFolderTab.parentNode instanceof HTMLElement) {
        lockedFolderTab.parentNode.title = 'To process items in the locked folder, you must open GPTK while in it';
      }
    }
  }

  function updateActionButtonStates(): void {
    const setDisabled = (id: string, disabled: boolean): void => {
      const el = document.getElementById(id) as HTMLButtonElement | null;
      if (el) el.disabled = disabled;
    };

    setDisabled('unArchive', archivedExcluded);
    setDisabled('toFavorite', favoritesOnly || isActiveTab('favorites'));
    setDisabled('unFavorite', favoritesExcluded);
    setDisabled('toArchive', archivedOnly);
    setDisabled('restoreTrash', !isActiveTab('trash'));
    setDisabled('toTrash', isActiveTab('trash'));
    setDisabled('lock', isActiveTab('lockedFolder'));
    setDisabled('unLock', !isActiveTab('lockedFolder'));
    setDisabled('copyDescFromOther', isActiveTab('trash'));

    const hintEl = document.querySelector<HTMLElement>('.source-action-hint');
    if (hintEl) {
      const activeSource = document.querySelector('input[name="source"]:checked')?.id as Source | undefined;
      const hint = activeSource ? getSourceActionHint(activeSource) : undefined;
      hintEl.textContent = hint ?? '';
      hintEl.hidden = !hint;
    }

    // Soft-disabled (not the `disabled` attribute) so the hint tooltip still
    // shows on hover — browsers suppress title tooltips on disabled buttons.
    const removeFromAlbumBtn = document.getElementById('removeFromAlbum') as HTMLButtonElement | null;
    if (removeFromAlbumBtn) {
      const albumsActive = isActiveTab('albums');
      removeFromAlbumBtn.classList.toggle('not-applicable', !albumsActive);
      removeFromAlbumBtn.setAttribute('aria-disabled', String(!albumsActive));
      removeFromAlbumBtn.title = albumsActive
        ? 'Remove items from their album'
        : 'Source must be Albums to remove items from an album';
    }
  }

  function updateFilterVisibility(): void {
    const filterElements: Record<string, HTMLElement | null> = {
      livePhotoType: (document.querySelector('.type input[value=live]'))?.parentNode as HTMLElement | null,
      includeAlbums: document.querySelector<HTMLElement>('.include-albums'),
      owned: document.querySelector<HTMLElement>('.owned'),
      location: document.querySelector<HTMLElement>('.location'),
      search: document.querySelector<HTMLElement>('.search'),
      favorite: document.querySelector<HTMLElement>('.favorite'),
      quality: document.querySelector<HTMLElement>('.quality'),
      size: document.querySelector<HTMLElement>('.size'),
      resolution: document.querySelector<HTMLElement>('.resolution'),
      filename: document.querySelector<HTMLElement>('.filename'),
      description: document.querySelector<HTMLElement>('.description'),
      space: document.querySelector<HTMLElement>('.space'),
      excludeAlbums: document.querySelector<HTMLElement>('.exclude-albums'),
      uploadStatus: document.querySelector<HTMLElement>('.upload-status'),
      archive: document.querySelector<HTMLElement>('.archive'),
      excludeShared: document.querySelector<HTMLElement>('.exclude-shared'),
      excludeFavorite: document.querySelector<HTMLElement>('.exclude-favorites'),
    };

    Object.values(filterElements).forEach((el) => {
      if (el) toggleVisibility(el, false);
    });

    if (isActiveTab('albums') && filterElements.includeAlbums) {
      toggleVisibility(filterElements.includeAlbums, true);
    }
    if (['library', 'search', 'favorites'].some(isActiveTab)) {
      if (filterElements.owned) toggleVisibility(filterElements.owned, true);
      if (filterElements.uploadStatus) toggleVisibility(filterElements.uploadStatus, true);
      if (filterElements.archive) toggleVisibility(filterElements.archive, true);
    }
    if (isActiveTab('search')) {
      if (filterElements.search) toggleVisibility(filterElements.search, true);
      if (filterElements.favorite) toggleVisibility(filterElements.favorite, true);
    }
    if (!isActiveTab('trash')) {
      if (filterElements.livePhotoType) toggleVisibility(filterElements.livePhotoType, true);
      if (filterElements.quality) toggleVisibility(filterElements.quality, true);
      if (filterElements.size) toggleVisibility(filterElements.size, true);
      if (filterElements.resolution) toggleVisibility(filterElements.resolution, true);
      if (filterElements.location) toggleVisibility(filterElements.location, true);
      if (filterElements.filename) toggleVisibility(filterElements.filename, true);
      if (filterElements.description) toggleVisibility(filterElements.description, true);
      if (filterElements.space) toggleVisibility(filterElements.space, true);
      if (!isActiveTab('lockedFolder') && filterElements.excludeAlbums) {
        toggleVisibility(filterElements.excludeAlbums, true);
      }
      if (!isActiveTab('sharedLinks') && filterElements.excludeShared) {
        toggleVisibility(filterElements.excludeShared, true);
      }
    }
    if (isActiveTab('library') && filterElements.excludeFavorite) {
      toggleVisibility(filterElements.excludeFavorite, true);
    }
  }

  lockedFolderTabState();

  const filter = getFormData('.filters-form') as unknown as Filter;

  const favoritesOnly = filter.favorite === 'true';
  const favoritesExcluded = filter.excludeFavorites === 'true' || filter.favorite === 'false';
  const archivedOnly = filter.archived === 'true';
  const archivedExcluded = filter.archived === 'false';

  if (core.isBusy) {
    // Also while a stopped task is still unwinding: a new task can't start until it has.
    disableActionBar(true);
    const stopBtn = document.getElementById('stopProcess');
    if (stopBtn) stopBtn.style.display = core.isProcessRunning ? 'block' : 'none';
  } else {
    const stopBtn = document.getElementById('stopProcess');
    if (stopBtn) stopBtn.style.display = 'none';
    disableActionBar(false);
    updateActionButtonStates();
  }

  updateFilterVisibility();
  filterPreviewUpdate();
  highlightActiveFilters();
}

function hasChangedFromDefault(container: HTMLElement): boolean {
  const textInputs = container.querySelectorAll<HTMLInputElement>('input[type="text"], input[type="input"], input[type="number"], input[type="datetime-local"]');
  for (const input of textInputs) {
    if (input.value.trim() !== input.defaultValue.trim()) return true;
  }

  const radios = container.querySelectorAll<HTMLInputElement>('input[type="radio"]');
  for (const radio of radios) {
    if (radio.checked !== radio.defaultChecked) return true;
  }

  const checkboxes = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
  for (const checkbox of checkboxes) {
    if (checkbox.checked !== checkbox.defaultChecked) return true;
  }

  const selects = container.querySelectorAll<HTMLSelectElement>('select');
  for (const select of selects) {
    for (const option of select.options) {
      if (option.selected !== option.defaultSelected) return true;
    }
  }

  return false;
}

function highlightActiveFilters(): void {
  const filtersForm = document.querySelector<HTMLFormElement>('.filters-form');
  if (!filtersForm) return;

  const detailsList = filtersForm.querySelectorAll<HTMLDetailsElement>('details');
  for (const details of detailsList) {
    details.classList.toggle('filter-active', hasChangedFromDefault(details));
  }

  const checkboxFieldsets = filtersForm.querySelectorAll<HTMLElement>(':scope > fieldset');
  for (const fieldset of checkboxFieldsets) {
    fieldset.classList.toggle('filter-active', hasChangedFromDefault(fieldset));
  }
}
