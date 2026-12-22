// Keep old links to search results and the explicit AI reply editor working.
export function atTools({ search, hash }: { search: string; hash: string }) {
  const params = new URLSearchParams(search)
  return hash === '#personal-queue' || hash === '#desk-work' || hash === '#desk-cases' ||
    params.get('view') === 'work' || params.has('q') || params.get('scope') === 'transcript' || params.get('ai') === '1'
}
