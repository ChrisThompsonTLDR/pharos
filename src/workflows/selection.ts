export type Selection = { ids: ReadonlySet<string>; allMatching: boolean }

export const emptySelection: Selection = { ids: new Set(), allMatching: false }

export function toggleId(selection: Selection, id: string): Selection {
  const ids = new Set(selection.ids)
  if (ids.has(id)) {
    ids.delete(id)
  } else {
    ids.add(id)
  }
  return { ids, allMatching: false }
}

export function selectLoaded(selection: Selection, loaded: readonly string[]): Selection {
  return { ids: new Set([...selection.ids, ...loaded]), allMatching: false }
}

export function selectAllMatching(): Selection {
  return { ids: new Set(), allMatching: true }
}

export function selectionSize(selection: Selection): number {
  return selection.ids.size
}

export type LoadedState = 'none' | 'some' | 'all'

export function loadedState(selection: Selection, loaded: readonly string[]): LoadedState {
  if (selection.allMatching) {
    return 'all'
  }
  const chosen = loaded.filter((id) => selection.ids.has(id)).length
  if (chosen === 0) {
    return 'none'
  }
  return chosen === loaded.length ? 'all' : 'some'
}

export function hasSelection(selection: Selection): boolean {
  return selection.allMatching || selection.ids.size > 0
}
