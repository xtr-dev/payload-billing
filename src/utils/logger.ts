import type { Payload } from 'payload'

let pluginLogger: any = null

/**
 * Get or create the plugin logger instance: a child of Payload's logger.
 *
 * Its level is the one of Payload's logger (the `logger` option of the Payload config), so a host that set its logging to `warn`
 * gets no `info` lines from the plugin either. `PAYLOAD_BILLING_LOG_LEVEL` overrides that for
 * the plugin's lines alone, in both directions: `debug` to see more of the plugin than of the
 * rest, `error` to see less.
 */
export function getPluginLogger(payload: Payload) {
  if (!pluginLogger && payload.logger) {
    const override = process.env.PAYLOAD_BILLING_LOG_LEVEL

    // Without a level of its own a child logs at its parent's level.
    pluginLogger = override
      ? payload.logger.child({ plugin: '@xtr-dev/payload-billing' }, { level: override })
      : payload.logger.child({ plugin: '@xtr-dev/payload-billing' })

    // Debug, not info: the line reports the logger's own set-up, which every process that
    // loads the plugin would otherwise print once.
    pluginLogger.debug(`Logger initialized with level: ${String(pluginLogger.level)}`)
  }

  // Fallback to console if logger not available (shouldn't happen in normal operation)
  if (!pluginLogger) {
    return {
      debug: (...args: any[]) => console.log('[BILLING DEBUG]', ...args),
      info: (...args: any[]) => console.log('[BILLING INFO]', ...args),
      warn: (...args: any[]) => console.warn('[BILLING WARN]', ...args),
      error: (...args: any[]) => console.error('[BILLING ERROR]', ...args),
    }
  }

  return pluginLogger
}

/**
 * Create a context-specific logger for a particular operation
 */
export function createContextLogger(payload: Payload, context: string) {
  const logger = getPluginLogger(payload)

  return {
    debug: (message: string, ...args: any[]) => logger.debug(`[${context}] ${message}`, ...args),
    info: (message: string, ...args: any[]) => logger.info(`[${context}] ${message}`, ...args),
    warn: (message: string, ...args: any[]) => logger.warn(`[${context}] ${message}`, ...args),
    error: (message: string, ...args: any[]) => logger.error(`[${context}] ${message}`, ...args),
  }
}