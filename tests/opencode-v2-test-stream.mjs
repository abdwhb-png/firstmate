// Model the native Promise plugin context. Resolve emit after its subscriber
// requests another event, even when the handler skips all observable effects.
export function eventStream() {
  let receive;
  let processed;
  const pending = [];
  return {
    subscribe({ signal }) {
      signal.addEventListener("abort", () => {
        receive?.({ done: true });
        processed?.();
      }, { once: true });
      return {
        [Symbol.asyncIterator]() { return this; },
        next() {
          processed?.();
          if (signal.aborted) return Promise.resolve({ done: true });
          return new Promise((resolve) => {
            receive = resolve;
            pending.shift()?.();
          });
        },
      };
    },
    emit(value) {
      return new Promise((resolve) => {
        const deliver = () => {
          const next = receive;
          receive = undefined;
          processed = resolve;
          next({ value, done: false });
        };
        if (receive) deliver();
        else pending.push(deliver);
      });
    },
  };
}
