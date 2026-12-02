export function createAyuFilterWorker(): Worker {
  return new Worker(new URL("./ayuFilter.worker.ts", import.meta.url), { type: "module" });
}
