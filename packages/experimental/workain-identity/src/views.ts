/**
 * The open views of this Host, and until when harness-control said yes to each (harness-control#2938).
 *
 * A yes is valid for at most {@link VIEW_YES_MS}, counted from when it was asked for. While a view has one, this class
 * asks again every {@link VIEW_RENEW_MS} about everything the view has open. When a yes ends without a new one, or
 * harness-control refuses, the view's connections end, and every later call is refused until harness-control says yes
 * again. So neither the end of a view nor an outage of harness-control needs a message to this Host.
 *
 * Everything here is kept by view, never by person. The admin's own connections, their role and anybody's last-seen
 * time are in other classes, which never hear of a view.
 *
 * @module @deepseek-ai/dsh-workain-identity/src/views
 */

import type { ViewAnswer, ViewCheck, ViewObject } from './view-check.ts'
import { viewKeyOf, type ViewPrincipal } from './view-principal.ts'

/** Longest time a yes is valid, in milliseconds. */
export const VIEW_YES_MS = 10_000
/** How often a yes is asked for again, in milliseconds. */
export const VIEW_RENEW_MS = 3000
/** How often {@link Views} looks whether something is due, in milliseconds. */
export const VIEW_TICK_MS = 250
/** How long before the end of a yes the connections end, in milliseconds, so that a busy Host still keeps the time. */
export const VIEW_MARGIN_MS = 1000
/** Questions one view may start per tick, so that a view with many open sessions does not ask for all of them at once. */
const RENEWALS_PER_TICK = 4
/**
 * Sessions one view keeps open. One more ends the view's connections; its page connects again and asks only for what
 * it still shows. It bounds the questions to harness-control.
 */
export const MAX_OPEN_SESSIONS = 20

/** What the access rules of a view read. Every answer is about this moment; keep none. */
export interface WorkainViews {
  /**
   * Get a yes for the view, and for one session or search in it, unless there is one. It settles either way; ask
   * {@link sessions}, {@link opened} or {@link searched} afterwards.
   * @param view - the caller.
   * @param object - what the call shows besides names.
   */
  confirm(view: ViewPrincipal, object?: ViewObject): Promise<void>
  /**
   * @param view - the caller.
   * @returns the sessions the view may list; `undefined` without a yes to the view.
   */
  sessions(view: ViewPrincipal): ReadonlySet<string> | undefined
  /**
   * @param view - the caller.
   * @returns the sessions whose content the view may show now.
   */
  opened(view: ViewPrincipal): ReadonlySet<string>
  /**
   * @param view - the caller.
   * @param text - the text to search for.
   * @returns whether harness-control has this search on record and said yes to it.
   */
  searched(view: ViewPrincipal, text: string): boolean
  /**
   * When the view closes unless the admin confirms it, for the page to show. harness-control enforces it.
   * @param view - the caller.
   * @returns Unix seconds; `undefined` without a yes to the view.
   */
  confirmBy(view: ViewPrincipal): number | undefined
  /**
   * Hear when an answer of this service changed for a view.
   * @param listener - receives the view; it must not throw.
   * @returns disposer removing it.
   */
  onChange(listener: (view: ViewPrincipal) => void): () => void
}

/** What {@link Views} needs from outside. */
export interface ViewsOptions {
  readonly check: ViewCheck
  /** Ends the Peer with this key. */
  readonly end: (peerKey: string) => void
  /** A clock that never goes back, in milliseconds. */
  readonly elapsed: () => number
  /** Calls `run` every {@link VIEW_TICK_MS} until the returned function is called. */
  readonly every: (run: () => void) => () => void
  /** How long a view without a request is kept, in milliseconds. */
  readonly maxIdleMs: number
}

interface OpenView {
  readonly view: ViewPrincipal
  requestedAt: number
  /** When the view's connections end. Without any yes yet, as long after the first request as a yes would last. */
  until: number
  /** The answer to `list`; `undefined` before the first yes. */
  names: ReadonlySet<string> | undefined
  confirmBy: number | undefined
  /** When the yes to a session, or to a searched text, ends. */
  readonly opened: Map<string, number>
  readonly searched: Map<string, number>
  /** Questions without an answer yet. */
  readonly asking: Map<string, Promise<void>>
  /** When each question was last asked. */
  readonly askedAt: Map<string, number>
}

const LIST: ViewObject = { kind: 'list', id: null }

/** See the module comment. */
export class Views implements WorkainViews {
  private readonly views = new Map<string, OpenView>()
  private readonly listeners = new Set<(view: ViewPrincipal) => void>()
  private stop: (() => void) | undefined

  /** @param options - see {@link ViewsOptions}. */
  constructor(private readonly options: ViewsOptions) {}

  /**
   * Take note of a request with a verified assertion. It gives the view nothing.
   * @param view - the view it names.
   */
  requested(view: ViewPrincipal): void {
    this.stateOf(view).requestedAt = this.options.elapsed()
  }

  async confirm(view: ViewPrincipal, object: ViewObject = LIST): Promise<void> {
    const state = this.stateOf(view)
    const needed: Promise<void>[] = []
    if (this.sessions(view) === undefined) needed.push(this.ask(state, LIST))
    if (object.kind === 'session' && !this.opened(view).has(object.id) || object.kind === 'search' && !this.searched(view, object.id)) {
      needed.push(this.ask(state, object))
    }
    await Promise.all(needed)
  }

  sessions(view: ViewPrincipal): ReadonlySet<string> | undefined {
    const state = this.views.get(viewKeyOf(view))
    return state !== undefined && this.options.elapsed() < state.until ? state.names : undefined
  }

  opened(view: ViewPrincipal): ReadonlySet<string> {
    if (this.sessions(view) === undefined) return new Set()
    const now = this.options.elapsed()
    return new Set([...this.stateOf(view).opened].filter(([, until]) => now < until).map(([id]) => id))
  }

  searched(view: ViewPrincipal, text: string): boolean {
    return this.sessions(view) !== undefined && this.options.elapsed() < (this.stateOf(view).searched.get(text) ?? 0)
  }

  confirmBy(view: ViewPrincipal): number | undefined {
    return this.sessions(view) === undefined ? undefined : this.stateOf(view).confirmBy
  }

  onChange(listener: (view: ViewPrincipal) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Forget every view. Their Peers are not ended, and nothing is open to them. */
  dispose(): void {
    this.views.clear()
    this.stop?.()
    this.stop = undefined
  }

  private stateOf(view: ViewPrincipal): OpenView {
    const key = viewKeyOf(view)
    const existing = this.views.get(key)
    if (existing !== undefined) return existing
    const now = this.options.elapsed()
    const state: OpenView = {
      view, requestedAt: now, until: now + VIEW_YES_MS, names: undefined, confirmBy: undefined,
      opened: new Map(), searched: new Map(), asking: new Map(), askedAt: new Map(),
    }
    this.views.set(key, state)
    this.stop ??= this.options.every(() => { this.tick() })
    return state
  }

  /** Ask one question, at most once at a time, and apply its answer. */
  private ask(state: OpenView, object: ViewObject): Promise<void> {
    const question = JSON.stringify(object)
    const existing = state.asking.get(question)
    if (existing !== undefined) return existing
    const askedAt = this.options.elapsed()
    const asking = this.options.check(state.view, object)
      .then((answer) => { this.apply(state, object, answer, askedAt) })
      .finally(() => { state.asking.delete(question) })
    state.asking.set(question, asking)
    state.askedAt.set(question, askedAt)
    return asking
  }

  private apply(state: OpenView, object: ViewObject, answer: ViewAnswer, askedAt: number): void {
    const key = viewKeyOf(state.view)
    // The view was ended while it was asked about: what connects next asks for itself.
    if (this.views.get(key) !== state || answer === undefined) return
    if (answer === 'no') {
      // A refusal of something that was open ends it at once. Otherwise there is nothing to end.
      if (object.kind === 'list' ? state.names !== undefined : object.kind === 'session' && state.opened.has(object.id)) this.drop(key)
      return
    }
    const until = askedAt + Math.min(VIEW_YES_MS, answer.seconds * 1000)
    let changed = false
    switch (object.kind) {
      case 'list': {
        const names = new Set(answer.sessions)
        const before = state.names ?? names
        changed = state.names === undefined || names.size !== state.names.size || [...names].some(id => !before.has(id))
          || state.confirmBy !== answer.confirmBy
        state.confirmBy = answer.confirmBy
        state.names = names
        state.until = until
        break
      }
      case 'session':
        changed = !state.opened.has(object.id)
        if (changed && state.opened.size >= MAX_OPEN_SESSIONS) {
          this.drop(key)
          return
        }
        state.opened.set(object.id, until)
        break
      case 'search':
        state.searched.set(object.id, until)
        break
      /* v8 ignore next 2 -- closed union. */
      default:
        throw new Error(`workain-identity: unknown view object ${JSON.stringify(object satisfies never)}`)
    }
    if (changed) this.changed(state.view)
  }

  private tick(): void {
    const now = this.options.elapsed()
    const over = (until: number): boolean => now >= until - VIEW_MARGIN_MS
    for (const [key, state] of this.views) {
      if (now - state.requestedAt >= this.options.maxIdleMs || over(state.until) || [...state.opened.values()].some(over)) {
        this.drop(key)
        continue
      }
      for (const [text, until] of state.searched) if (over(until)) state.searched.delete(text)
      if (state.names === undefined) continue
      const due = [LIST, ...[...state.opened.keys()].map(id => ({ kind: 'session', id } as const))]
        .map(object => ({ object, question: JSON.stringify(object) }))
        // What is open was asked for, so its time is known.
        .filter(({ question }) => !state.asking.has(question) && now - (state.askedAt.get(question) as number) >= VIEW_RENEW_MS)
      for (const { object } of due.slice(0, RENEWALS_PER_TICK)) void this.ask(state, object)
    }
    if (this.views.size === 0) this.dispose()
  }

  /** Forget everything that was said about a view, and end its connections. */
  private drop(key: string): void {
    const state = this.views.get(key)
    this.views.delete(key)
    this.options.end(key)
    if (state !== undefined) this.changed(state.view)
  }

  private changed(view: ViewPrincipal): void {
    for (const listener of this.listeners) listener(view)
  }
}
