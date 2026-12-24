import type { CSSProperties } from 'react'
import { BAR_META, type BarKind } from './fills'

type BarProps = {
  kind: BarKind
  className?: string
  style?: CSSProperties
  decorative?: boolean
  name?: string
}

export function Bar({ kind, className, style, decorative = false, name }: BarProps) {
  const meta = BAR_META[kind]
  const classes = `bar bar-${kind} ${className ?? ''}`
  if (decorative) {
    return <span aria-hidden="true" data-bar={kind} className={classes} style={style} />
  }
  return (
    <span
      role="img"
      aria-label={`${name ?? meta.name} (${meta.pattern})`}
      data-bar={kind}
      className={classes}
      style={style}
    />
  )
}
