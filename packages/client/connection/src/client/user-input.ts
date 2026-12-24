/**
 * Tells the Host when somebody last used this page, so that it can tell a person from a page that acts by itself.
 *
 * An open page calls the Host without anybody there, for example after each reconnect. Those calls look exactly like
 * calls caused by a click. So the page remembers its last real input, and its next RPC call carries how long ago
 * that was. Each input is reported until one call succeeds and then never again: a page nobody touches has nothing
 * to report, however often it reconnects.
 */

/** Request header with the age of the last unreported input, in whole milliseconds. */
export const USER_INPUT_AGE_HEADER = 'x-dsh-user-input-age-ms'

/** Input a person makes on purpose. Moving the pointer is left out: a layout change under it can look the same. */
const INPUT_EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const

/** How the listeners are added. The Host project compiles this file too, and has no browser types. */
export interface UserInputListenerOptions {
  readonly capture: boolean
  readonly passive: boolean
  readonly signal: AbortSignal
}

/** The part of `window` that is needed here. */
export interface UserInputTarget {
  addEventListener(type: string, listener: (event: { readonly isTrusted: boolean }) => void, options: UserInputListenerOptions): void
}

/** Clocks in milliseconds. */
export interface UserInputClock {
  /** Unix time. It goes on while the computer sleeps, but can be corrected. */
  now(): number
  /** Time that only moves forward, but can stand still while the computer sleeps. */
  elapsed(): number
}

/** One input that no successful call has reported yet. */
export interface UnreportedInput {
  readonly ageMs: number
  /** Call it once the Host has answered the call that carried the age. */
  reported(): void
}

/** The last input on this page, or `undefined` when there is none left to report. */
export type UserInput = () => UnreportedInput | undefined

/**
 * Watch a page for input until `signal` aborts.
 * @param target - the page's window.
 * @param signal - stops watching.
 * @param clock - clocks to measure the age with.
 * @returns a read of the last unreported input.
 */
export function watchUserInput(
  target: UserInputTarget,
  signal: AbortSignal,
  clock: UserInputClock = { now: () => Date.now(), elapsed: () => performance.now() },
): UserInput {
  let last: { readonly now: number; readonly elapsed: number } | undefined
  const listener = (event: { readonly isTrusted: boolean }): void => {
    // Events that a script dispatches are not trusted.
    if (event.isTrusted) last = { now: clock.now(), elapsed: clock.elapsed() }
  }
  for (const type of INPUT_EVENTS) target.addEventListener(type, listener, { capture: true, passive: true, signal })
  return () => {
    const input = last
    if (input === undefined) return undefined
    return {
      // The longer of the two, so neither sleep nor a corrected clock makes the input look more recent.
      ageMs: Math.round(Math.max(clock.now() - input.now, clock.elapsed() - input.elapsed)),
      reported: () => { if (last === input) last = undefined },
    }
  }
}
