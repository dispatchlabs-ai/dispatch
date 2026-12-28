import type { ExecutionEnv } from "@earendil-works/pi-durable/env";

/** An environment whose every file and shell operation fails with `reason`. It can still be cleaned up. */
export function refusingEnvironment(env: ExecutionEnv, reason: string): ExecutionEnv {
  return new Proxy(env, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      return key === "cleanup" ? value.bind(target) : () => Promise.reject(new Error(reason));
    },
  });
}
