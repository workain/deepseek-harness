/** Index loaded, successful outgoing receipts without searching the transcript at render time. */
import type { ChatConversationViewNode, ChatNode } from '../contract/chat-nodes.ts'

function receipt(node: ChatConversationViewNode): string | undefined {
  if (node.kind !== 'tool-call' || node.visibility !== 'visible') return undefined
  const { root } = (node as ChatNode<'tool-call'>).data
  if (!('kind' in root) || root.isError || root.call === null || root.content.length !== 1) return undefined
  if (root.name !== 'send_session_message' && root.name !== 'create_workspace_session') return undefined
  const block = root.content[0]
  if (block?.type !== 'text') return undefined
  let result: unknown
  try {
    result = JSON.parse(block.text)
  } catch (_error: unknown) {
    return undefined
  }
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined
  const data = result as Record<string, unknown>
  const send = root.name === 'send_session_message'
  if (send ? data.status !== 'accepted' : data.task !== 'sent') return undefined
  const target = send ? data.targetSessionId : data.sessionId
  const id = send ? data.messageId : data.taskMessageId
  if (typeof target !== 'string' || !target || typeof id !== 'string' || !id) return undefined
  return JSON.stringify([target, id])
}

/** A duplicate receipt is ambiguous; only a unique visible call can be inspected. */
export class PeerQuestions {
  private readonly keys = new Map<string, string>()
  private readonly calls = new Map<string, Set<string>>()

  /** @param nodes - complete replacement window. */
  replace(nodes: readonly ChatConversationViewNode[]): void {
    this.keys.clear()
    this.calls.clear()
    this.update(nodes)
  }

  /** @param nodes - changed nodes, including hidden replacements. */
  update(nodes: readonly ChatConversationViewNode[]): void {
    for (const node of nodes) {
      const previous = this.keys.get(node.key)
      if (previous !== undefined) {
        const calls = this.calls.get(previous)!
        calls.delete(node.id)
        if (calls.size === 0) this.calls.delete(previous)
        this.keys.delete(node.key)
      }
      const key = receipt(node)
      if (key === undefined) continue
      const calls = this.calls.get(key) ?? new Set<string>()
      calls.add(node.id)
      this.calls.set(key, calls)
      this.keys.set(node.key, key)
    }
  }

  /**
   * @param sender - exact target of the outgoing message.
   * @param messageId - recorded reply reference.
   * @returns the original tool call id when unambiguous.
   */
  find(sender: string, messageId: string): string | undefined {
    const calls = this.calls.get(JSON.stringify([sender, messageId]))
    return calls?.size === 1 ? calls.values().next().value : undefined
  }
}
