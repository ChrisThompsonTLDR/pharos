import type { ReactNode } from 'react'

const edge = 'linear-gradient(to right, var(--surface), var(--surface))'
const shade = 'radial-gradient(farthest-side at 0 50%, rgb(0 0 0 / 0.28), transparent)'
const shadeEnd = 'radial-gradient(farthest-side at 100% 50%, rgb(0 0 0 / 0.28), transparent)'

export function ScrollBox({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section
      aria-label={label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a keyboard user must be able to scroll the table sideways
      tabIndex={0}
      data-scroll-box
      className="max-w-full overflow-x-auto"
      style={{
        background: `${edge} left / 16px 100% no-repeat local, ${edge} right / 16px 100% no-repeat local, ${shade} left / 10px 100% no-repeat scroll, ${shadeEnd} right / 10px 100% no-repeat scroll`,
      }}
    >
      {children}
    </section>
  )
}
