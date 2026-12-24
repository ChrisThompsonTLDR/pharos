import { escapeInvisible } from '../untrusted/escapeInvisible'

/**
 * A name or id chosen by a monitored application or read from the audit log.
 * `<bdi>` keeps a right-to-left run from reordering the text around it, and
 * the escapes make invisible and bidi characters readable.
 */
export function Untrusted({ text }: { text: string }) {
  return <bdi>{escapeInvisible(text)}</bdi>
}
