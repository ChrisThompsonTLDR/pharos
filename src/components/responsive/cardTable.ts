export const cardTable = {
  table: 'max-sm:block',
  head: 'max-sm:sr-only',
  body: 'max-sm:block',
  row: 'max-sm:block max-sm:px-3 max-sm:py-2',
  title: 'max-sm:block max-sm:px-0 max-sm:py-[3px] max-sm:text-[14px]',
  cell: 'max-sm:flex max-sm:items-baseline max-sm:justify-between max-sm:gap-3 max-sm:px-0 max-sm:py-[3px] max-sm:before:shrink-0 max-sm:before:text-[12px] max-sm:before:font-semibold max-sm:before:text-muted max-sm:before:content-[attr(data-label)]',
} as const

const gridColumns =
  'sm:grid-cols-[8rem_9rem_11rem_7rem_minmax(5rem,1fr)_9rem_9rem_minmax(16rem,2fr)]'

export const identifier = 'sm:whitespace-nowrap'

export const gridTable = {
  table: 'block sm:min-w-[74rem]',
  head: 'max-sm:sr-only sm:block',
  headRow: `sm:grid ${gridColumns}`,
  body: 'block',
  row: `max-sm:block max-sm:px-3 max-sm:py-2 sm:grid ${gridColumns} [content-visibility:auto] max-sm:[contain-intrinsic-size:auto_11rem] sm:[contain-intrinsic-size:auto_5.5rem]`,
  title: `${cardTable.title} sm:min-w-0 sm:truncate`,
  cell: `${cardTable.cell} sm:min-w-0`,
  wrap: 'sm:min-w-0 sm:truncate',
} as const
