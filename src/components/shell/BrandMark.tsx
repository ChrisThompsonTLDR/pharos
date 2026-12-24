export function BrandMark({ size }: { size: number }) {
  return (
    <picture>
      <source srcSet="/pharos-mark-dark.svg" media="(prefers-color-scheme: dark)" />
      <img src="/pharos-mark.svg" alt="" aria-hidden="true" width={size} height={size} />
    </picture>
  )
}
