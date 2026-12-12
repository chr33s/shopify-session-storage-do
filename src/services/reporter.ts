// Logging and reports. Every line goes through Effect's logger, which JsonLogger writes as the package's JSON line on
// stderr (Workers Logs picks it up); a report is that line plus the app's `report` hook. Contexts carry non-secret
// fields only.

import { Context, Effect, Layer, Logger, References } from 'effect'

import { strip } from '../core/record.js'
import { ShopSessionError } from '../types.js'
import type { ReportContext } from '../types.js'

export const LOG_SOURCE = '@chr33s/shopify-session-storage-do'

/** The log line for a caller outside Effect (the shell's edge): `{ source, message, ...context }` on stderr. */
export function logLine(message: string, context: ReportContext): void {
  // The design's log line: written whether or not the app reports (DESIGN.md §6.8).
  // oxlint-disable-next-line no-console
  console.error(JSON.stringify({ source: LOG_SOURCE, message, ...context }))
}

/** Writes every Effect log as the package's JSON line, with the log's annotations as its context. */
export const jsonLogger = Logger.make(({ message, fiber }) => {
  const parts: ReadonlyArray<unknown> = Array.isArray(message) ? message : [message]
  const message_ = parts.map(String).join(' ')
  // oxlint-disable-next-line no-console
  console.error(
    JSON.stringify({ source: LOG_SOURCE, message: message_, ...fiber.getRef(References.CurrentLogAnnotations) }),
  )
})

/** jsonLogger as the only logger. */
export const JsonLogger: Layer.Layer<never> = Logger.layer([jsonLogger])

/** A report decided where nothing can be awaited (a critical section), published right after it. */
export type Report = {
  /** `emit` logs and reports; `log` only logs; `once` emits once per instance per `op|kind|code`. */
  readonly level: 'emit' | 'log' | 'once'
  readonly message: string
  readonly context: ReportContext
}

/** Logs a line with its context as annotations. */
const logged = (message: string, context: ReportContext): Effect.Effect<void> =>
  Effect.logInfo(message).pipe(Effect.annotateLogs(strip({ ...context })))

export class Reporter extends Context.Service<
  Reporter,
  {
    /** Log and report. */
    emit(message: string, context: ReportContext): Effect.Effect<void>
    /** Log only. */
    log(message: string, context: ReportContext): Effect.Effect<void>
    /** Emit once per instance per `op|kind|code`, nothing after. */
    reportOnce(op: string, kind: string, code: string, message: string): Effect.Effect<void>
    /** Reports collected in a critical section, in order. */
    publish(reports: ReadonlyArray<Report>): Effect.Effect<void>
  }
>()('@chr33s/shopify-session-storage-do/Reporter') {
  /** Per instance: `reportOnce` remembers what this instance already reported. */
  static layer(shop: string, report: (error: ShopSessionError) => void): Layer.Layer<Reporter> {
    return Layer.sync(Reporter, () => {
      const reported = new Set<string>()
      const emit = (message: string, context: ReportContext) =>
        logged(message, context).pipe(
          Effect.andThen(
            Effect.sync(() => {
              try {
                report(new ShopSessionError(message, context))
              } catch {
                // A failing reporter must not break session handling.
              }
            }),
          ),
        )
      const once = (message: string, context: ReportContext) =>
        Effect.suspend(() => {
          const key = `${context.op}|${context.kind}|${context.code}`
          if (reported.has(key)) {
            return Effect.void
          }
          reported.add(key)
          return emit(message, context)
        })
      const publishOne = ({ level, message, context }: Report): Effect.Effect<void> => {
        switch (level) {
          case 'emit':
            return emit(message, context)
          case 'log':
            return logged(message, context)
          case 'once':
            return once(message, context)
        }
      }
      return Reporter.of({
        emit,
        log: logged,
        reportOnce: (op, kind, code, message) => once(message, { shop, op, kind, code }),
        publish: (reports) => Effect.forEach(reports, publishOne, { discard: true }),
      })
    })
  }
}
