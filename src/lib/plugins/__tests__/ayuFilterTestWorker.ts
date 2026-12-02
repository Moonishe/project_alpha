import { Worker as NodeWorker } from "node:worker_threads";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export function createTestWorker(): Worker {
  const workerModule = pathToFileURL(resolve("src/lib/plugins/ayuFilter.worker.ts")).href;
  const thread = new NodeWorker(`
    const { parentPort } = require("node:worker_threads");
    import(${JSON.stringify(workerModule)}).then(({ createAyuFilterHandler }) => {
      parentPort.on("message", createAyuFilterHandler((message) => parentPort.postMessage(message)));
    });
  `, { eval: true });
  const worker = {
    onmessage: null as Worker["onmessage"],
    onmessageerror: null as Worker["onmessageerror"],
    onerror: null as Worker["onerror"],
    postMessage(message: unknown) { thread.postMessage(message); },
    terminate() { void thread.terminate(); },
  } as Worker;
  thread.on("message", (data: unknown) => worker.onmessage?.call(worker, { data } as MessageEvent));
  thread.on("error", () => worker.onerror?.call(worker, { preventDefault() {} } as ErrorEvent));
  return worker;
}
