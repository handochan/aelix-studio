/**
 * A bridge to the Host for tests: every event has one channel, every call is recorded. `ipcBridge` is `bridge.at('')`,
 * and `wsEmitter` is `bridge.at`, so that both ways to hear an event reach the same listeners.
 */
export function createRecordedBridge() {
  type Handler = (event: unknown) => void;
  const handlers = new Map<string, Set<Handler>>();
  const replies = new Map<string, (request: never) => unknown>();
  const calls: { path: string; request: unknown }[] = [];
  const at = (path: string): never =>
    new Proxy(
      {},
      {
        get(_target, key) {
          if (typeof key !== 'string' || key === 'then') return undefined;
          if (key === 'on') {
            return (handler: Handler) => {
              handlers.set(path, (handlers.get(path) ?? new Set()).add(handler));
              return () => handlers.get(path)?.delete(handler);
            };
          }
          if (key === 'invoke') {
            return async (request: never) => {
              calls.push({ path, request });
              return replies.get(path)?.(request);
            };
          }
          return at(path ? `${path}.${key}` : key);
        },
      }
    ) as never;
  return {
    at,
    replies,
    emit: (path: string, event: unknown = {}) => {
      for (const handler of handlers.get(path) ?? []) handler(event);
    },
    /** The requests that were sent to `path` so far. */
    asked: (path: string) => calls.filter((call) => call.path === path).map(({ request }) => request),
    reset: () => {
      replies.clear();
      calls.length = 0;
    },
  };
}
