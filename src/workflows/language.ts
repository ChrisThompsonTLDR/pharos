export type Language = { known: true; name: 'Python' | 'TypeScript' } | { known: false }

export function languageOf(serialization: string | null): Language {
  if (serialization === 'py_pickle') {
    return { known: true, name: 'Python' }
  }
  if (serialization === 'js_superjson') {
    return { known: true, name: 'TypeScript' }
  }
  return { known: false }
}
