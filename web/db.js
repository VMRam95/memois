// Recordings live only on this device, in IndexedDB.
// Stores: recordings (metadata), audio (final Blob per recording), chunks ([id, seq] -> Blob while recording).
let dbPromise;

function open() {
  return (dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('memois', 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      d.createObjectStore('recordings', { keyPath: 'id' });
      d.createObjectStore('audio');
      d.createObjectStore('chunks');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
}

async function run(stores, mode, fn) {
  const d = await open();
  return new Promise((resolve, reject) => {
    const t = d.transaction(stores, mode);
    const req = fn(t);
    t.oncomplete = () => resolve(req?.result);
    t.onerror = t.onabort = () => reject(t.error);
  });
}

const chunkRange = (id) => IDBKeyRange.bound([id, 0], [id, Infinity]);

export const db = {
  all: () => run('recordings', 'readonly', (t) => t.objectStore('recordings').getAll()),
  get: (id) => run('recordings', 'readonly', (t) => t.objectStore('recordings').get(id)),
  put: (rec) => run('recordings', 'readwrite', (t) => t.objectStore('recordings').put(rec)),
  audio: (id) => run('audio', 'readonly', (t) => t.objectStore('audio').get(id)),
  putChunk: (id, seq, blob) => run('chunks', 'readwrite', (t) => t.objectStore('chunks').put(blob, [id, seq])),
  chunks: (id) => run('chunks', 'readonly', (t) => t.objectStore('chunks').getAll(chunkRange(id))),
  // Moves the chunks into one audio Blob atomically, so a crash never loses both.
  seal: (rec, blob) =>
    run(['recordings', 'audio', 'chunks'], 'readwrite', (t) => {
      t.objectStore('audio').put(blob, rec.id);
      t.objectStore('chunks').delete(chunkRange(rec.id));
      t.objectStore('recordings').put(rec);
    }),
  remove: (id) =>
    run(['recordings', 'audio', 'chunks'], 'readwrite', (t) => {
      t.objectStore('recordings').delete(id);
      t.objectStore('audio').delete(id);
      t.objectStore('chunks').delete(chunkRange(id));
    }),
};
