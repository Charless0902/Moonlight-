// Local storage: takes (with their audio) live in IndexedDB on this device.

const DB_NAME = 'moonlight-practice';
const VERSION = 1;
let dbp = null;

function db() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('takes')) d.createObjectStore('takes', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('audio')) d.createObjectStore('audio');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbp;
}

function tx(store, mode, fn) {
  return db().then((d) => new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const s = t.objectStore(store);
    let result;
    Promise.resolve(fn(s)).then((r) => { result = r; });
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

const req2p = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

export async function saveTake(take, audio) {
  await tx('takes', 'readwrite', (s) => s.put(take));
  if (audio && audio.blob) {
    // iOS Safari stores Blobs in IndexedDB fine since 14; store bytes to be safe
    const buf = await audio.blob.arrayBuffer();
    await tx('audio', 'readwrite', (s) => s.put({ buf, mime: audio.mime }, take.id));
  }
}

export async function listTakes() {
  const all = await tx('takes', 'readonly', (s) => req2p(s.getAll()));
  return (all || []).sort((a, b) => b.date - a.date);
}

export async function getTake(id) {
  return tx('takes', 'readonly', (s) => req2p(s.get(id)));
}

export async function getAudio(id) {
  const rec = await tx('audio', 'readonly', (s) => req2p(s.get(id)));
  if (!rec) return null;
  return new Blob([rec.buf], { type: rec.mime || 'audio/mp4' });
}

export async function deleteTake(id) {
  await tx('takes', 'readwrite', (s) => s.delete(id));
  await tx('audio', 'readwrite', (s) => s.delete(id));
}

export async function clearAll() {
  await tx('takes', 'readwrite', (s) => s.clear());
  await tx('audio', 'readwrite', (s) => s.clear());
}

// small settings live in localStorage (per device)
const SETTINGS_KEY = 'moonlight-settings';
export const defaultSettings = {
  record: true,
  autoLocate: true,
  sensitivity: 1,
  wakeLock: true,
  noteNames: true,  // note names written on the falling notes
  speed: 70,        // % of the edition's tempo (quarter note = 54/min)
  wait: true,       // notes wait at the line until played
  lookahead: 3.2,   // seconds of music visible above the line
  theme: 'auto',    // auto (light by day, dark in the evening) | light | dark
};

export function loadSettings() {
  try {
    return { ...defaultSettings, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
  } catch {
    return { ...defaultSettings };
  }
}

export function saveSettings(s) {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch { /* private mode */ }
}
