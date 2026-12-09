/**
 * A bounded on-disk spool of usage records waiting for harness-control.
 *
 * Records are written as segment files (`<15-digit ms>-<seq>.jsonl`, one JSON record per line, at
 * most {@link SpoolLimits.segmentRecords} each) with write-to-temp-then-rename, so a crash leaves
 * either a whole segment or none. The sender always works on the oldest segment. The spool is bounded
 * by record count and age: when either is exceeded the OLDEST segments are deleted and the number of
 * dropped records is reported to the caller for logging.
 *
 * Synchronous file I/O on small files, called only from the emitter's timer, never from the turn path.
 *
 * @module @deepseek-ai/dsh-workain-usage-emitter/src/spool
 */

import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Spool bounds. */
export interface SpoolLimits {
  /** Most records kept across all segments; the oldest are dropped beyond it. */
  readonly maxRecords: number
  /** Oldest segment age kept, in ms. */
  readonly maxAgeMs: number
  /** Most records per segment (and so per request). */
  readonly segmentRecords: number
}

/** One segment as the spool tracks it, without its contents. */
export interface Segment {
  readonly file: string
  readonly createdAtMs: number
  records: number
  /** Half of a segment hc found too large: never merged again, or the split would be undone. */
  split?: true
}

const SEGMENT_NAME = /^(\d{15})-(\d+)\.jsonl$/

/** Oldest first: by creation time, then by sequence number, both numerically (`-10` after `-9`). */
function bySegmentOrder(a: string, b: string): number {
  const [, ta = '0', sa = '0'] = SEGMENT_NAME.exec(a) ?? []
  const [, tb = '0', sb = '0'] = SEGMENT_NAME.exec(b) ?? []
  return Number(ta) - Number(tb) || Number(sa) - Number(sb)
}

/** The on-disk spool. */
export class Spool {
  private readonly segments: Segment[] = []
  private seq = 0

  /**
   * Open the spool directory, creating it, and adopt segments left by an earlier run.
   * @param dir - spool directory (private to this Host).
   * @param limits - bounds.
   */
  constructor(readonly dir: string, private readonly limits: SpoolLimits) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // `mode` applies only to a directory mkdir creates; tighten one left by an earlier run too.
    chmodSync(dir, 0o700)
    const names = readdirSync(dir).filter(name => SEGMENT_NAME.test(name)).sort(bySegmentOrder)
    for (const name of names) {
      const match = SEGMENT_NAME.exec(name)
      /* v8 ignore next -- filtered above */
      if (match === null) continue
      const lines = this.readLines(name)
      if (lines.length === 0) {
        rmSync(join(dir, name), { force: true })
        continue
      }
      this.segments.push({ file: name, createdAtMs: Number(match[1]), records: lines.length })
      this.seq = Math.max(this.seq, Number(match[2]))
    }
    // Temp files of an interrupted write are never adopted.
    for (const name of readdirSync(dir)) if (name.endsWith('.tmp')) rmSync(join(dir, name), { force: true })
  }

  /** Records waiting across all segments. */
  get size(): number {
    return this.segments.reduce((sum, segment) => sum + segment.records, 0)
  }

  /** The oldest segment, or `undefined` when the spool is empty. */
  oldest(): Segment | undefined {
    return this.segments[0]
  }

  /**
   * Merge the oldest segments into one while they fit a request, so a backlog of small per-tick segments drains at
   * full batch size. The merged segment is written before the merged-in ones are deleted, so a crash in between can
   * only resend records (idempotent on hc's side), never lose one.
   */
  compactHead(): void {
    while (this.segments.length > 1) {
      // oxlint-disable-next-line typescript/no-non-null-assertion -- length checked
      const [first, second] = [this.segments[0]!, this.segments[1]!]
      if (first.split === true || second.split === true) return
      if (first.records + second.records > this.limits.segmentRecords) return
      const lines = [...this.lines(first), ...this.lines(second)]
      this.atomicWrite(first.file, lines)
      first.records = lines.length
      this.segments.splice(1, 1)
      rmSync(join(this.dir, second.file), { force: true })
    }
  }

  /**
   * Append records as new segments.
   * @param records - JSON-serializable records.
   * @param nowMs - wall clock, ms.
   */
  append(records: readonly unknown[], nowMs: number): void {
    for (let start = 0; start < records.length; start += this.limits.segmentRecords) {
      const chunk = records.slice(start, start + this.limits.segmentRecords)
      this.writeSegment(chunk.map(record => JSON.stringify(record)), nowMs)
    }
  }

  /**
   * Read a segment's records as raw JSON lines.
   * @param segment - a segment from {@link oldest}.
   * @returns its lines; empty if the file disappeared.
   */
  lines(segment: Segment): string[] {
    return this.readLines(segment.file)
  }

  /**
   * Replace a segment's contents; deleting it when nothing remains.
   * @param segment - the segment.
   * @param lines - the lines to keep, in order.
   */
  replace(segment: Segment, lines: readonly string[]): void {
    const index = this.segments.indexOf(segment)
    if (index < 0) return
    if (lines.length === 0) {
      this.segments.splice(index, 1)
      rmSync(join(this.dir, segment.file), { force: true })
      return
    }
    this.atomicWrite(segment.file, lines)
    segment.records = lines.length
  }

  /**
   * Split a segment in two, in place, keeping order (for a request the server found too large).
   * @param segment - a segment with at least two records.
   */
  split(segment: Segment): void {
    const index = this.segments.indexOf(segment)
    const lines = this.lines(segment)
    if (index < 0 || lines.length < 2) return
    const half = Math.ceil(lines.length / 2)
    const second = this.nextName(segment.createdAtMs)
    this.atomicWrite(second, lines.slice(half))
    this.atomicWrite(segment.file, lines.slice(0, half))
    segment.records = half
    segment.split = true
    this.segments.splice(index + 1, 0, { file: second, createdAtMs: segment.createdAtMs, records: lines.length - half, split: true })
  }

  /**
   * Enforce the bounds, deleting oldest segments first.
   * @param nowMs - wall clock, ms.
   * @returns how many records were dropped.
   */
  enforce(nowMs: number): number {
    let dropped = 0
    let total = this.size
    while (this.segments.length > 0) {
      // oxlint-disable-next-line typescript/no-non-null-assertion -- length checked
      const oldest = this.segments[0]!
      if (total <= this.limits.maxRecords && nowMs - oldest.createdAtMs <= this.limits.maxAgeMs) break
      this.segments.shift()
      rmSync(join(this.dir, oldest.file), { force: true })
      total -= oldest.records
      dropped += oldest.records
    }
    return dropped
  }

  private writeSegment(lines: readonly string[], nowMs: number): void {
    const file = this.nextName(nowMs)
    this.atomicWrite(file, lines)
    this.segments.push({ file, createdAtMs: nowMs, records: lines.length })
  }

  private nextName(nowMs: number): string {
    this.seq += 1
    return `${String(Math.max(0, Math.floor(nowMs))).padStart(15, '0')}-${this.seq}.jsonl`
  }

  private atomicWrite(file: string, lines: readonly string[]): void {
    const path = join(this.dir, file)
    const temp = `${path}.${process.pid}.tmp`
    writeFileSync(temp, `${lines.join('\n')}\n`, { mode: 0o600 })
    renameSync(temp, path)
  }

  private readLines(file: string): string[] {
    try {
      return readFileSync(join(this.dir, file), 'utf8').split('\n').filter(line => line.length > 0)
    } catch {
      return []
    }
  }
}
