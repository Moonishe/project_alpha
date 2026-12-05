import { createAyuFilterWorker } from "./ayuFilterBrowser";

const WORKER_START_MS = 2000;
const MATCH_RULE_MS = 50;
const PROBE_RULE_MS = 120;

export type RuleDiagnostic =
  | { line: number; kind: "syntax"; details: string }
  | { line: number; kind: "probe-timeout" | "match-timeout" | "worker-error" };

export type AyuFilterRequest =
  | { type: "compile"; rules: string; ignoreCase: boolean; skippedLines: number[] }
  | { type: "probe"; firstLine: number }
  | { type: "match"; firstLine: number; text: string };

export type AyuFilterResponse =
  | { type: "compiled"; invalid: RuleDiagnostic[] }
  | { type: "progress"; line: number }
  | { type: "done"; pattern: string | null };

type RequestOutcome = Exclude<AyuFilterResponse, { type: "progress" }> | {
  type: "stopped";
  line?: number;
  workerError?: boolean;
};

export class AyuFilter {
  private worker: Worker | undefined;
  private cancelRequest: (() => void) | undefined;
  private rules = "";
  private ignoreCase = true;
  private generation = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private skipped = new Map<number, RuleDiagnostic>();
  private invalid: RuleDiagnostic[] = [];
  private validation: Promise<boolean> | undefined;

  constructor(private readonly onDiagnostics: (issues: RuleDiagnostic[]) => void) {}

  get isWorkerAlive(): boolean {
    return this.worker !== undefined;
  }

  configure(rules: string, ignoreCase: boolean): void {
    if (this.rules === rules && this.ignoreCase === ignoreCase) return;
    this.stop();
    this.rules = rules;
    this.ignoreCase = ignoreCase;
    this.invalid = [];
    this.skipped.clear();
    this.validation = undefined;
    this.publishDiagnostics();
  }

  stop(): void {
    ++this.generation;
    this.queue = Promise.resolve();
    this.closeWorker();
  }

  validate(): Promise<boolean> {
    if (!this.rules.trim()) return Promise.resolve(true);
    if (this.validation) return this.validation;
    const pending = this.enqueue(async (generation) => (await this.run(generation))?.type === "done");
    this.validation = pending;
    void pending.then((ok) => {
      if (!ok && this.validation === pending) this.validation = undefined;
    });
    return pending;
  }

  match(text: string): Promise<string | null> {
    if (!text || !this.rules.trim()) return Promise.resolve(null);
    return this.enqueue(async (generation) => {
      const result = await this.run(generation, text);
      return result?.type === "done" ? result.pattern : null;
    });
  }

  private enqueue<T>(operation: (generation: number) => Promise<T>): Promise<T> {
    const generation = this.generation;
    const work = this.queue.then(() => operation(generation));
    this.queue = work.catch(() => {});
    return work;
  }

  private publishDiagnostics(): void {
    const all = [...this.invalid, ...this.skipped.values()];
    this.onDiagnostics(all.sort((a, b) => a.line - b.line));
  }

  private closeWorker(): void {
    this.cancelRequest?.();
    this.worker?.terminate();
    this.worker = undefined;
  }

  private async run(generation: number, text?: string): Promise<RequestOutcome | undefined> {
    let firstLine = 1;
    while (generation === this.generation) {
      if (!this.worker) {
        try {
          this.worker = createAyuFilterWorker();
        } catch {
          return;
        }
        const result = await this.request({
          type: "compile",
          rules: this.rules,
          ignoreCase: this.ignoreCase,
          skippedLines: [...this.skipped.keys()],
        }, WORKER_START_MS);
        if (generation !== this.generation) return;
        if (result.type !== "compiled") {
          this.closeWorker();
          return;
        }
        this.invalid = result.invalid;
        this.publishDiagnostics();
      }

      const probing = text === undefined;
      const result = probing
        ? await this.request({ type: "probe", firstLine }, PROBE_RULE_MS)
        : await this.request({ type: "match", firstLine, text }, MATCH_RULE_MS);
      if (generation !== this.generation) return;
      if (result.type !== "stopped") return result;

      this.closeWorker();
      if (result.line === undefined) return;
      // Replace the blocked worker and resume with the next rule. The skipped
      // rule stays out of subsequent matches until the rules or flags change.
      const kind = result.workerError ? "worker-error" : probing ? "probe-timeout" : "match-timeout";
      this.skipped.set(result.line, { line: result.line, kind });
      this.publishDiagnostics();
      firstLine = result.line + 1;
    }
  }

  private request(request: AyuFilterRequest, timeout: number): Promise<RequestOutcome> {
    const worker = this.worker!;
    return new Promise((resolve) => {
      let line: number | undefined;
      // Give a ready worker a scheduling margin to acknowledge the first line.
      const expire = () => finish({ type: "stopped", line });
      let timer = setTimeout(expire, Math.max(timeout, WORKER_START_MS));
      const finish = (outcome: RequestOutcome) => {
        clearTimeout(timer);
        this.cancelRequest = undefined;
        worker.onmessage = null;
        worker.onerror = null;
        worker.onmessageerror = null;
        resolve(outcome);
      };
      this.cancelRequest = () => finish({ type: "stopped" });
      worker.onmessage = (event: MessageEvent<AyuFilterResponse>) => {
        const message = event.data;
        if (message.type === "progress") {
          line = message.line;
          clearTimeout(timer);
          timer = setTimeout(expire, timeout);
        } else {
          finish(message);
        }
      };
      worker.onerror = (event) => {
        event.preventDefault();
        finish({ type: "stopped", line, workerError: true });
      };
      worker.onmessageerror = () => finish({ type: "stopped" });
      try {
        worker.postMessage(request);
      } catch {
        finish({ type: "stopped" });
      }
    });
  }
}
