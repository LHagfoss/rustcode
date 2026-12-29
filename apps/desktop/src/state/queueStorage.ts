const QUEUE_DATABASE = "rustcode-queue";
const STORE = "contents";

let opening: Promise<IDBDatabase | undefined> | undefined;

export function queueStorage(): Promise<IDBDatabase | undefined> {
  opening ??= openKeyStorage(QUEUE_DATABASE);
  return opening;
}

export function openKeyStorage(name: string): Promise<IDBDatabase | undefined> {
  if (typeof indexedDB === "undefined") return Promise.resolve(undefined);
  return new Promise<IDBDatabase | undefined>((resolve) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onerror = () => resolve(undefined);
    request.onblocked = () => resolve(undefined);
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
  }).catch(() => undefined);
}

export function listStorageKeys(database: IDBDatabase): Promise<IDBValidKey[]> {
  return new Promise((resolve, reject) => {
    const request = database.transaction(STORE).objectStore(STORE).getAllKeys();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function readQueueStorage(database: IDBDatabase, key: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = database.transaction(STORE).objectStore(STORE).get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function updateQueueStorage(
  database: IDBDatabase,
  key: string,
  update: (previous: unknown) => unknown,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const transaction = database.transaction(STORE, "readwrite");
    const store = transaction.objectStore(STORE);
    const request = store.get(key);
    transaction.oncomplete = () => resolve(true);
    transaction.onabort = () => resolve(false);
    request.onsuccess = () => {
      try {
        store.put(update(request.result), key);
      } catch {
        transaction.abort();
      }
    };
  }).catch(() => false);
}
