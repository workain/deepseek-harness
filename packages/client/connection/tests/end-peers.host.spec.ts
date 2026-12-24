/** Ending the Peers of resolved callers (harness-control#2947), over a real HTTP server. */
import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import type { WebRoute, WebServer } from '@deepseek-ai/dsh-host-webserver'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, inject, type HostConnectionHandle, type PeerPrincipalResolver, type PeerScope } from '../src/index.ts'
import { provideBrowserCredentials } from './browser-credentials.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'test-tenant': { readonly kind: 'test-tenant'; readonly tenant: string }
  }
}

const byName: PeerPrincipalResolver = (request) => {
  const name = (request.headers as Record<string, string | undefined>)['x-tenant']
  return name === undefined
    ? { rejection: 401 }
    : { principal: { kind: 'test-tenant', tenant: name }, peerKey: `tenant:${name}` }
}

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Connection mounted through its plugin, with its routes served by a real server. */
async function serve() {
  const ctx = new Context()
  provideBrowserCredentials(ctx)
  const routes: WebRoute[] = []
  ctx.provide('webServer', {
    host: '127.0.0.1', port: 0, protocol: 'http:',
    register: (route: WebRoute) => {
      routes.push(route)
      return () => { routes.splice(routes.indexOf(route), 1) }
    },
    registerUpgrade: () => () => {},
    tapIndex: () => () => {},
  } as unknown as WebServer)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  const connection = ctx.get('connection') as HostConnectionHandle
  connection.registerPrincipalResolver(byName)
  const failures: unknown[] = []
  const server = createServer((request, response) => {
    const route = routes.find(candidate => candidate.kind === 'prefix' && request.url!.startsWith(`${candidate.path}/`))!
    // A cut-off request rejects its handler, as one whose browser went away does.
    Promise.resolve(route.handler(request, response)).catch((error: unknown) => { failures.push(error) })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  cleanups.push(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => { server.close(resolve) })
    await fiber.dispose()
  })
  const { port } = server.address() as AddressInfo

  /** Start a request; `outcome` is its whole answer, or `cut off`. */
  const open = (tenant: string, path: string, method = 'GET') => {
    let outcome!: (value: string) => void
    const settled = new Promise<string>((resolve) => { outcome = resolve })
    let started!: (response: IncomingMessage) => void
    const headers = new Promise<IncomingMessage>((resolve) => { started = resolve })
    const request: ClientRequest = httpRequest({ host: '127.0.0.1', port, path, method, agent: false, headers: { 'x-tenant': tenant } }, (response) => {
      started(response)
      let text = ''
      response.on('data', (chunk: Buffer) => { text += chunk.toString() })
      response.on('end', () => { outcome(text) })
      response.on('error', () => { outcome('cut off') })
    })
    request.on('error', () => { outcome('cut off') })
    return { request, settled, headers }
  }
  const peerOf = (tenant: string): PeerScope => {
    const admission = connection.admit({ headers: { host: 'localhost', 'x-tenant': tenant } })
    if (!('peer' in admission)) throw new Error('the fixture resolver refused')
    return admission.peer
  }
  return { ctx, connection, open, peerOf }
}

const matching = (tenant: string) => ({ principal }: { readonly principal: { readonly kind: string } }) =>
  (principal as { tenant?: string }).tenant === tenant

describe('endPeers', () => {
  it('ends the matching Peer only, and the next request of that caller gets a new one', async () => {
    const { connection, peerOf } = await serve()
    const [a, b] = [peerOf('a'), peerOf('b')]
    const offered: unknown[] = []
    expect(connection.endPeers((peer) => { offered.push(peer); return peer.peerKey === 'tenant:a' }, { transfers: 'end' })).toBe(1)
    expect(offered).toEqual([
      { principal: { kind: 'test-tenant', tenant: 'a' }, peerKey: 'tenant:a' },
      { principal: { kind: 'test-tenant', tenant: 'b' }, peerKey: 'tenant:b' },
    ])
    await vi.waitFor(() => { expect(a.signal.aborted).toBe(true) })
    expect(b.signal.aborted).toBe(false)
    expect(connection.browserPeer.signal.aborted).toBe(false)
    expect(peerOf('b')).toBe(b)
    expect(peerOf('a')).not.toBe(a)
    expect(peerOf('a').signal.aborted).toBe(false)
    expect(connection.endPeers(() => false, { transfers: 'end' })).toBe(0)
  })

  it('reports a failed cleanup and still ends the Peer', async () => {
    const { ctx, connection, peerOf } = await serve()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const peer = peerOf('a')
    vi.spyOn(peer as unknown as { dispose(): Promise<void> }, 'dispose').mockRejectedValue(new Error('cleanup failed'))
    connection.endPeers(() => true, { transfers: 'end' })
    await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith(expect.stringContaining('cleaning up an ended Peer failed')) })
    expect(peerOf('a')).not.toBe(peer)
  })

  it.each(['end', 'finish'] as const)('cuts off an answer that is still awaited, with transfers: %s', async (transfers) => {
    const { connection, open } = await serve()
    const waiting: AbortSignal[] = []
    connection.rpc.handle('/fixture', (_endpoint, _payload, signal) => {
      waiting.push(signal)
      return new Promise(() => {})
    })
    connection.fetch.registerAdmission(() => true)
    const answer = Promise.withResolvers<undefined>()
    connection.fetch.register({
      path: '/api/slow.fixture', methods: ['GET'], requestBody: 'buffered',
      fetch: async (request) => { waiting.push(request.signal); await answer.promise; return new Response('content') },
    })
    const body = JSON.stringify({ type: 'client-request', rpcId: 'r', method: 'wait', payload: {} })
    const channel = open('a', '/fixture/wait', 'POST')
    channel.request.setHeader('content-type', 'application/json')
    channel.request.end(body)
    const [mine, theirs] = [open('a', '/api/slow.fixture'), open('b', '/api/slow.fixture')]
    mine.request.end()
    theirs.request.end()
    await vi.waitFor(() => { expect(waiting).toHaveLength(3) })
    connection.endPeers(matching('a'), { transfers })
    expect(await mine.settled).toBe('cut off')
    expect(await channel.settled).toBe('cut off')
    // The handler learns of it the way it learns of a closed browser.
    await vi.waitFor(() => { expect(waiting.filter(signal => signal.aborted)).toHaveLength(2) })
    answer.resolve(undefined)
    expect(await theirs.settled).toBe('content')
  })

  it.each([['end', 'cut off', 'cut off'], ['finish', 'first last', 'stored']] as const)(
    'with transfers: %s, a running download is "%s" and a running upload "%s"',
    async (transfers, downloaded, uploaded) => {
      const { connection, open } = await serve()
      connection.fetch.registerAdmission(() => true)
      const more = Promise.withResolvers<undefined>()
      connection.fetch.register({
        path: '/api/download.fixture', methods: ['GET'], requestBody: 'buffered',
        fetch: () => Promise.resolve(new Response(new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(Buffer.from('first '))
            await more.promise
            controller.enqueue(Buffer.from('last'))
            controller.close()
          },
        }))),
      })
      const receiving = Promise.withResolvers<undefined>()
      connection.fetch.register({
        path: '/api/upload.fixture', methods: ['POST'], requestBody: 'streaming',
        fetch: async (request) => {
          for await (const _chunk of request.body!) receiving.resolve(undefined)
          return new Response('stored')
        },
      })
      const download = open('a', '/api/download.fixture')
      download.request.end()
      await download.headers
      const upload = open('a', '/api/upload.fixture', 'POST')
      upload.request.write('some')
      await receiving.promise
      connection.endPeers(matching('a'), { transfers })
      if (transfers === 'end') expect(await Promise.all([download.settled, upload.settled])).toEqual([downloaded, uploaded])
      more.resolve(undefined)
      upload.request.end(' more')
      expect(await Promise.all([download.settled, upload.settled])).toEqual([downloaded, uploaded])
    },
  )
})
