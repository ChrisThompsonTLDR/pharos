export const buttonClass =
  'inline-flex items-center gap-[6px] rounded-ui border border-line bg-surface px-[10px] py-[4px] text-[13px] hover:bg-surface-2 disabled:cursor-not-allowed disabled:text-muted disabled:opacity-70 disabled:hover:bg-surface'

export function plural(count: number): string {
  return count === 1 ? '1 workflow' : `${count} workflows`
}
