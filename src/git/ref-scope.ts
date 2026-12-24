export const EXCLUDED_REF_ARGS = [
  '--exclude=refs/stash',
  '--exclude=refs/multica/*',
] as const;

export function isExcludedRef(refname: string): boolean {
  return refname === 'refs/stash' || refname.startsWith('refs/multica/');
}
