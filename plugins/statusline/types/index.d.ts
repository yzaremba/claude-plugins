/** Input tokens of the main conversation's requests in session `id`, and those read from the cache. */
export type Hits = { id: string; read: number; input: number }

declare module 'claude-code' {
  interface PluginState {
    statusline: { hits: Hits | null }
  }
}
