// Bound read requests only. Never apply a response deadline to a mutation.
export async function withReadDeadline(operation, milliseconds, label) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error(label)), milliseconds); }),
    ]);
  } finally { clearTimeout(timer); }
}

// One read in flight, one trailing request at most. All waiters see the
// newest requested snapshot. Failure releases the gate for the next retry.
export function createReadCoordinator(read) {
  let active, pending = false;
  return {
    request() {
      pending = true;
      if (!active) {
        active = Promise.resolve().then(async () => {
          try {
            while (pending) {
              pending = false;
              await read();
            }
          } finally { active = undefined; pending = false; }
        });
      }
      return active;
    },
    idle() { return active ?? Promise.resolve(); },
    cancelPending() { pending = false; },
  };
}
