import { runtimeSummary, type Runtime, type SidebarSnapshot } from "@dispatch/backend";
import type { ClientUser } from "@dispatch/runner";

type Listener = (value: SidebarSnapshot | null) => void;
type Bucket = {
  user?: ClientUser;
  listeners: Set<Listener>;
  timer?: ReturnType<typeof setTimeout>;
  pending?: Promise<void>;
  cached?: SidebarSnapshot;
  previous: string;
};

const bucketKey = (user?: ClientUser) => user === undefined ? "__single__" : typeof user === "string" ? user : JSON.stringify(user);

/** One coalesced native observation per authenticated principal (no cross-user broadcast). */
export function observeSidebar(runtime: Runtime) {
  const buckets = new Map<string, Bucket>();

  const tick = (bucket: Bucket) => {
    if (bucket.pending) return bucket.pending;
    clearTimeout(bucket.timer);
    bucket.pending = (async () => {
      try {
        const value = await runtimeSummary(runtime, bucket.user);
        const encoded = JSON.stringify(value);
        bucket.cached = value;
        if (encoded !== bucket.previous) {
          bucket.previous = encoded;
          for (const listener of bucket.listeners) listener(value);
        }
      } catch {
        bucket.cached = undefined;
        bucket.previous = "";
        for (const listener of bucket.listeners) listener(null);
      }
    })().finally(() => {
      bucket.pending = undefined;
      if (bucket.listeners.size) bucket.timer = setTimeout(() => void tick(bucket), 2000);
    });
    return bucket.pending;
  };

  return {
    refresh(user?: ClientUser) {
      if (user !== undefined) {
        const bucket = buckets.get(bucketKey(user));
        if (bucket) return tick(bucket);
        return Promise.resolve();
      }
      return Promise.all([...buckets.values()].map(bucket => tick(bucket))).then(() => undefined);
    },
    subscribe(listener: Listener, user?: ClientUser) {
      const key = bucketKey(user);
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { user, listeners: new Set(), previous: "" };
        buckets.set(key, bucket);
      }
      bucket.listeners.add(listener);
      if (bucket.cached && bucket.listeners.size > 1) listener(bucket.cached);
      else if (bucket.cached) { bucket.cached = undefined; bucket.previous = ""; }
      void tick(bucket);
      return () => {
        bucket!.listeners.delete(listener);
        if (!bucket!.listeners.size) {
          clearTimeout(bucket!.timer);
          buckets.delete(key);
        }
      };
    },
  };
}
