/** Markdown images from another origin: a link that names the address and opens it in a new tab. */
import type { ReactNode } from 'react'
import { HoverCard } from '../HoverCard.tsx'
import { IconRightUpOutlineRegular } from '../icons/index.tsx'
import { useMarkdownDelegate } from './MarkdownDelegate.tsx'
import css from './MarkdownText.module.css'

/**
 * Compare an image address with the page, as the browser would resolve it.
 * @param url - Absolute HTTP(S) address from the document.
 * @returns The resolved address when its origin is not the page's; undefined for the page's own origin.
 */
export function outsideImageAddress(url: string): URL | undefined {
  const address = new URL(url, document.baseURI)
  return address.origin === new URL(document.baseURI).origin ? undefined : address
}

/** Replace the middle of a longer text with an ellipsis, keeping `head` and `tail` characters. */
function cutMiddle(text: string, head: number, tail: number): string {
  return text.length <= head + tail + 1 ? text : `${text.slice(0, head)}…${text.slice(-tail)}`
}

/**
 * The placeholder of one image from another origin. Nothing is requested before the reader follows the link.
 * A long address is cut inside the user name, the host and the path separately, so the end of the host, which
 * names its owner, always stays; the hover card shows the whole address, also on keyboard focus.
 * @param props.address - Resolved image address.
 * @param props.alt - Authored alternative text.
 * @param props.label - Localized text saying what the link opens; absent for owners that supply none.
 * @returns The link.
 */
export function OutsideImage({ address, alt, label }: {
  readonly address: URL
  readonly alt: string
  readonly label: string | undefined
}): ReactNode {
  const { getTriggerProps } = useMarkdownDelegate()
  const { href, host, protocol } = address
  // The host cannot occur in the scheme, and a user name before it ends with the first `@` of the serialized address.
  const user = address.username === '' && address.password === '' ? '' : href.slice(protocol.length + 2, href.indexOf('@') + 1)
  const rest = href.slice(protocol.length + 2 + user.length + host.length)
  return <HoverCard inline fitContent
    anchor={<a className={css.outsideImage} href={href} target="_blank" rel="noopener noreferrer" data-outside-image=""
      {...getTriggerProps?.({ kind: 'url', url: href })}>
      <IconRightUpOutlineRegular size={14} className={css.linkIcon} />
      {alt !== '' && <><bdi>{alt}</bdi>{' '}</>}
      {label !== undefined && <><span className={css.outsideImageLabel}>{label}</span>{' '}</>}
      <span className={css.outsideImageAddress} dir="ltr">
        {protocol}{'//'}{cutMiddle(user, 10, 10)}<strong data-host="">{cutMiddle(host, 12, 32)}</strong>{cutMiddle(rest, 12, 32)}
      </span>
    </a>}
    content={<span className={css.outsideImageFull} dir="ltr">{href}</span>} />
}
