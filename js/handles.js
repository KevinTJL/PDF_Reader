// 记住“保存到哪个文件”：FileSystemFileHandle 只能存进 IndexedDB（chrome.storage 存不了）

const DB = 'pdf-annotator';
const STORE = 'fileHandles';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(mode, fn) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const req = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(req && req.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

export const fileHandles = {
  async get(key) {
    try {
      return (await tx('readonly', (s) => s.get(key))) || null;
    } catch {
      return null;
    }
  },
  async set(key, handle) {
    try {
      await tx('readwrite', (s) => s.put(handle, key));
    } catch (e) {
      console.warn('[PDF 注释器] 无法记住保存位置', e);
    }
  },
  async delete(key) {
    try {
      await tx('readwrite', (s) => s.delete(key));
    } catch {}
  },
};

export const fsAccessSupported = typeof window !== 'undefined' && 'showSaveFilePicker' in window;

/** 确保对文件有读写权限（需要在用户点击/按键之后调用） */
export async function ensureWritable(handle) {
  const opts = { mode: 'readwrite' };
  if ((await handle.queryPermission(opts)) === 'granted') return true;
  return (await handle.requestPermission(opts)) === 'granted';
}
