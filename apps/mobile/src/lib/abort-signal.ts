/**
 * React Native's AbortSignal (the abort-controller package) has no `throwIfAborted`, which shared
 * code such as provider key checks calls after a request succeeds. Without it, a key the provider
 * accepted failed as "Couldn't verify this key. Check your connection".
 */
export function installThrowIfAborted(
  signalClass: { prototype: object } | undefined = globalThis.AbortSignal,
) {
  const proto = signalClass?.prototype as
    | { throwIfAborted?: unknown }
    | undefined;
  if (!proto || typeof proto.throwIfAborted === "function") return;
  Object.defineProperty(proto, "throwIfAborted", {
    configurable: true,
    writable: true,
    value: function throwIfAborted(this: AbortSignal) {
      if (!this.aborted) return;
      throw (
        this.reason ??
        new DOMException("This operation was aborted", "AbortError")
      );
    },
  });
}

installThrowIfAborted();
