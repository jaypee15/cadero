// packages/mobile/src/state/machineStorage.ts
// Paired machines outlive the tab (pair once per machine). Keys stay on the
// device: IndexedDB is per-origin and never synced to the relay.

export interface StoredMachine {
  roomId: string;
  relayUrl: string;
  key: string;
  label: string;
  addedAt: number;
}

export interface MachineStorage {
  load(): Promise<StoredMachine[]>;
  save(list: StoredMachine[]): Promise<void>;
}

const DB_NAME = "cadero";
const STORE = "machines";
const LIST_KEY = "list";

function isStoredMachine(value: unknown): value is StoredMachine {
  const m = value as Partial<StoredMachine> | null;
  return (
    !!m &&
    typeof m.roomId === "string" &&
    /^mach_[0-9a-f]{16}$/.test(m.roomId) &&
    typeof m.relayUrl === "string" &&
    typeof m.key === "string" &&
    /^[A-Za-z0-9_-]{43}$/.test(m.key) &&
    typeof m.label === "string" &&
    typeof m.addedAt === "number"
  );
}

function openDb(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function run<T>(db: IDBDatabase, mode: IDBTransactionMode, op: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const request = op(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(request.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export function createIndexedDbMachineStorage(
  factory: IDBFactory | undefined = typeof indexedDB === "undefined" ? undefined : indexedDB,
): MachineStorage {
  return {
    async load() {
      if (!factory) return [];
      try {
        const db = await openDb(factory);
        try {
          const raw = await run<unknown>(db, "readonly", (s) => s.get(LIST_KEY));
          return Array.isArray(raw) ? raw.filter(isStoredMachine) : [];
        } finally {
          db.close();
        }
      } catch {
        return []; // storage blocked (private mode): pairings stay memory-only
      }
    },
    async save(list) {
      if (!factory) return;
      try {
        const db = await openDb(factory);
        try {
          await run(db, "readwrite", (s) => s.put(list.filter(isStoredMachine), LIST_KEY));
        } finally {
          db.close();
        }
      } catch {
        /* storage blocked: the pairing lasts for this tab only */
      }
    },
  };
}

export function createMemoryMachineStorage(initial: StoredMachine[] = []): MachineStorage {
  let list = [...initial];
  return {
    async load() {
      return [...list];
    },
    async save(next) {
      list = next.filter(isStoredMachine);
    },
  };
}
