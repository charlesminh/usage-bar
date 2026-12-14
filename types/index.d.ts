export type Window = { kind: string; percentUsed: number; resetsAt?: string }
export type Meta = { contextPct?: number; usd?: number }

/**
 * The plan's limit windows as last known. `asOf` is when they were read (ms since
 * the epoch), null when unknown; `isLive` is true once this session has read them
 * itself rather than taken them from what another session left in the store;
 * `hasReplied` is true once a turn has completed in this session.
 */
export type Limits = { windows: Window[]; asOf: number | null; isLive: boolean; hasReplied: boolean }

/** What `$.store` keeps under `limits`, shared by every session of this install. */
export type StoredLimits = { windows: Window[]; asOf: number }

declare module 'claude-code' {
  interface PluginState {
    'usage-bar': { limits: Limits; meta: Meta }
  }
}
