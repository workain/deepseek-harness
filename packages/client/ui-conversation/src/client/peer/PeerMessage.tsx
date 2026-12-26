/** Shared disclosure for Workain messages in Chat and the pending queue. */
import { useState } from 'react'
import { DisclosureRow, IconChevronDownOutlineRegular, IconPaperPlaneOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { FactoryComponentPropsOf } from '@deepseek-ai/dsh-client-ui-slots'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import css from './PeerMessage.module.css'

type Props = FactoryComponentPropsOf<'conversation.peer.message'>

function shortId(id: string, ids: readonly string[]): string {
  const value = id.replace(/^session-/u, '') || id
  let width = 8
  for (const other of ids) {
    if (other === id) continue
    const candidate = other.replace(/^session-/u, '') || other
    if (candidate === value || candidate.startsWith(value)) return id
    while (width < value.length && candidate.startsWith(value.slice(0, width))) width++
  }
  if (width > 10) {
    const suffix = value.slice(-8)
    if (!ids.some(other => other !== id && other.endsWith(suffix))) return `…${suffix}`
  }
  return value.slice(0, width)
}

function body(content: Props['content'], offset: unknown): string | undefined {
  const block = content[0]
  if (content.length !== 1 || block?.type !== 'text' || typeof offset !== 'number'
    || !Number.isSafeInteger(offset) || offset < 0) return undefined
  const lines = block.text.slice(offset).split('\n')
  if (!lines.every(line => line.startsWith('> '))) return undefined
  return lines.map(line => line.slice(2)).join('\n')
}

/**
 * Read attribution only from ledgered source fields. Withheld or incomplete records never expose the envelope.
 * @param props - recorded content and session-scoped presentation seats.
 * @returns one compact row with an optional full-text disclosure.
 */
export function PeerMessage({ source, content, time, useSessions, useSessionAccess, useConversation,
  useInspectCall, findQuestion, t }: Props) {
  const [open, setOpen] = useState(false)
  const record = source as Record<string, unknown>
  const kind = record.peerKind
  const sender = typeof record.senderSessionId === 'string' ? SessionId(record.senderSessionId) : undefined
  const withheld = record.withheld === true
  const valid = !withheld && record.kind === 'agent-message' && record.form === 'relay' && record.ledgered === true
    && sender !== undefined && sender !== '' && (kind === 'task' || kind === 'reply' || kind === 'message')
  const allowed = useSessionAccess(sender ?? SessionId(''), 'session/list')
  const id = useSessions(list => withheld || !sender ? undefined : shortId(sender, list.ids))
  const title = useSessions(list => {
    if (withheld || !sender) return undefined
    const listed = list.phase === 'ready' && list.ids.includes(sender)
    return valid && listed && allowed === true ? list.byId[sender]?.title?.trim() : undefined
  })
  const inspect = useInspectCall(value => value)
  const replyTo = record.replyTo
  const question = useConversation(snapshot => valid && allowed === true && kind === 'reply' && sender !== undefined
    && typeof replyTo === 'string' && replyTo !== '' ? findQuestion(snapshot, sender, replyTo) : undefined)
  const text = withheld ? undefined : valid && record.bodyOffset !== undefined
    ? body(content, record.bodyOffset)
    : content.filter(block => block.type === 'text').map(block => block.text).join('\n') || undefined
  const label = withheld ? t('peer.withheld') : !valid ? t('peer.unknown')
    : kind === 'task' ? t('peer.task') : kind === 'reply' ? t('peer.reply') : t('peer.message')
  const preview = valid && text !== undefined && typeof record.preview === 'string' ? record.preview : undefined
  const timestamp = typeof record.sentAt === 'number' ? record.sentAt : time
  const date = timestamp === undefined ? undefined : new Date(timestamp)
  const clock = date !== undefined && Number.isFinite(date.getTime()) ? date : undefined
  return (
    <DisclosureRow
      className={css.root}
      previewChevron={false}
      icon={text === undefined ? <IconPaperPlaneOutlineRegular size={14} /> : <IconChevronDownOutlineRegular size={14} />}
      title={label}
      expandable={text !== undefined}
      expandOnRowClick
      open={open && text !== undefined}
      onToggle={() => { setOpen(value => !value) }}
      keepContentWhenOpen
      contentClassName={css.lineWidth}
      contentLayoutClassName={css.line}
      collapsedContent={<>
        {id && <bdi className={id.length > 10 ? css.longSender : css.sender}>{id}</bdi>}
        {title && <bdi className={css.title}>{title}</bdi>}
        <bdi className={css.preview}>{preview}</bdi>
        {clock && <time className={css.clock} dateTime={clock.toISOString()}>
          {clock.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}
        </time>}
      </>}
    >
      <div className={css.body}>
        <bdi className={css.fullName}>{sender}</bdi>
        {title && <bdi className={css.fullName}>{title}</bdi>}
        <div className={css.text}>{text}</div>
        {inspect && question && <button className={css.question} type="button" onClick={() => { inspect(question) }}>
          {t('peer.question')}
        </button>}
      </div>
    </DisclosureRow>
  )
}
