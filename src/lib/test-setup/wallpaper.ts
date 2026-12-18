/** Small asynchronous IndexedDB stand-in shared by wallpaper persistence tests. */
export function wallpaperIndexedDbMock() {
  const values = new Map<IDBValidKey, unknown>();
  const writes: unknown[] = [];
  const reads: IDBValidKey[] = [];
  const controls = {
    values,
    writes,
    reads,
    beforeWrite: undefined as ((value: unknown) => Promise<void>) | undefined,
    beforeRead: undefined as ((key: IDBValidKey) => Promise<void>) | undefined,
  };
  let created = false;
  const db = {
    objectStoreNames: { contains: () => created },
    createObjectStore: () => { created = true; },
    close() {},
    transaction() {
      const tx: Record<string, unknown> = {};
      const write = (value: unknown, key: IDBValidKey, remove: boolean) => {
        writes.push(value);
        const pending = controls.beforeWrite?.(value);
        queueMicrotask(() => {
          void Promise.resolve(pending).then(() => {
            if (remove) values.delete(key); else values.set(key, value);
            (tx.oncomplete as (() => void) | undefined)?.();
          }, (error: unknown) => {
            tx.error = error;
            (tx.onerror as (() => void) | undefined)?.();
          });
        });
        return {};
      };
      const store = {
        put: (value: unknown, key: IDBValidKey) => write(value, key, false),
        delete: (key: IDBValidKey) => write(undefined, key, true),
        get(key: IDBValidKey) {
          const request: Record<string, unknown> = {};
          reads.push(key);
          const pending = controls.beforeRead?.(key);
          queueMicrotask(() => {
            void Promise.resolve(pending).then(() => {
              request.result = values.get(key);
              (request.onsuccess as (() => void) | undefined)?.();
              (tx.oncomplete as (() => void) | undefined)?.();
            }, (error: unknown) => {
              request.error = error;
              tx.error = error;
              (request.onerror as (() => void) | undefined)?.();
              (tx.onerror as (() => void) | undefined)?.();
            });
          });
          return request;
        },
      };
      tx.objectStore = () => store;
      return tx;
    },
  };
  return {
    ...controls,
    get beforeWrite() { return controls.beforeWrite; },
    set beforeWrite(callback: typeof controls.beforeWrite) { controls.beforeWrite = callback; },
    get beforeRead() { return controls.beforeRead; },
    set beforeRead(callback: typeof controls.beforeRead) { controls.beforeRead = callback; },
    indexedDB: {
      open() {
        const request: Record<string, unknown> = { result: db };
        queueMicrotask(() => {
          if (!created) (request.onupgradeneeded as (() => void) | undefined)?.();
          (request.onsuccess as (() => void) | undefined)?.();
        });
        return request;
      },
    },
  };
}
