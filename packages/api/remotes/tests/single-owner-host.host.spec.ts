/** Without the organization launch marker, approvals and questions wait for the owner, as before harness-control#2908. */
import { describe, expect, it, vi } from 'vitest'
import { unansweredFixture } from './unanswered-fixture.ts'

describe('a request on a single-owner Host', () => {
  it('waits for the owner to connect, and goes on waiting when the owner leaves', async () => {
    const host = await unansweredFixture()
    const settled = vi.fn()
    void host.approvalCall().then(settled, settled)
    void host.questionCall().then(settled, settled)
    const both = ['approval/request', 'user-questions/request']
    await vi.waitFor(() => { expect(host.waiting().sort()).toEqual(both) })
    const leave = await host.connect({ kind: 'owner' })
    await leave()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(host.waiting().sort()).toEqual(both)
    expect(settled).not.toHaveBeenCalled()
    expect(host.body).not.toHaveBeenCalled()
  })

  it('keeps the error text for a request no answerer takes', async () => {
    const host = await unansweredFixture()
    host.agent.ctx.on('approval/request', () => Promise.resolve('unavailable' as const), { prepend: true })
    expect((await host.approvalCall()).content)
      .toEqual([{ type: 'text', text: 'Error: tool "needs-approval" requires approval, but no approval channel is available' }])
  })
})
