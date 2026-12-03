// Backend bridge: Tauri (native files, project library on disk) or the
// browser fallback (IndexedDB library, file inputs and downloads) used by
// `npm run dev` and as a zero-install web build.

export interface ProjectMeta {
  id: string;
  title: string;
  created: number;
  updated: number;
  width: number;
  height: number;
  layers: number;
}

export interface FileFilter { name: string; extensions: string[] }
export interface PickedFile { name: string; bytes: ArrayBuffer }

export interface LibraryInfo { dir: string; defaultDir: string }

export interface Platform {
  native: boolean;
  listProjects(): Promise<ProjectMeta[]>;
  loadProject(id: string): Promise<any | null>;
  saveProject(id: string, json: string, meta: ProjectMeta): Promise<void>;
  readProjectFile(id: string, name: string): Promise<ArrayBuffer | null>;
  writeProjectFile(id: string, name: string, bytes: Uint8Array): Promise<void>;
  deleteProject(id: string): Promise<void>;
  revealProject(id: string): Promise<void>;
  openFile(filters: FileFilter[]): Promise<PickedFile | null>;
  /** Save dialog; returns where it went, or null if cancelled. */
  saveFile(defaultName: string, filters: FileFilter[], data: Blob): Promise<string | null>;
  /** Choose a folder for exports. Returns a label for the UI, or null. */
  pickExportFolder(): Promise<string | null>;
  hasExportFolder(): boolean;
  /** Writes into the chosen export folder (overwrites), or downloads. Returns where it went. */
  writeExport(name: string, data: Blob): Promise<string>;
  libraryInfo(): Promise<LibraryInfo>;
  setLibraryDir(path: string, migrate: boolean): Promise<ProjectMeta[]>;
  pickFolder(): Promise<string | null>;
  revealPath(path: string): Promise<void>;
  win: { minimize(): void; toggleMaximize(): void; close(): void; show(): void; startDragging(): void };
}

// ---------------------------------------------------------------- Tauri
async function tauriPlatform(): Promise<Platform> {
  const { invoke } = await import('@tauri-apps/api/core');
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  const w = getCurrentWindow();
  let exportDir: string | null = null;
  const sep = () => (exportDir && exportDir.includes('\\') ? '\\' : '/');
  const raw = (cmd: string, data: Blob | Uint8Array, headers: Record<string, string>) =>
    (data instanceof Blob ? data.arrayBuffer() : Promise.resolve(data)).then(b =>
      invoke(cmd, b instanceof Uint8Array ? b : new Uint8Array(b), { headers }));

  const api: Platform = {
    native: true,
    listProjects: () => invoke('list_projects'),
    async loadProject(id) {
      try { return JSON.parse(await invoke<string>('load_project', { id })); } catch { return null; }
    },
    saveProject: (id, json, meta) => invoke('save_project', { id, json, meta }),
    async readProjectFile(id, name) {
      try { return await invoke<ArrayBuffer>('read_project_file', { id, name }); } catch { return null; }
    },
    writeProjectFile: (id, name, bytes) => raw('write_project_file', bytes, { 'x-id': id, 'x-name': name }).then(() => {}),
    deleteProject: id => invoke('delete_project', { id }),
    revealProject: id => invoke('reveal_project', { id }),
    async openFile(filters) {
      const path = await invoke<string | null>('open_file_dialog', { filters });
      if (!path) return null;
      const bytes = await invoke<ArrayBuffer>('read_picked_file', { path });
      return { name: path.split(/[\\/]/).pop() || 'file', bytes };
    },
    async saveFile(defaultName, filters, data) {
      const path = await invoke<string | null>('save_file_dialog', { defaultName, filters });
      if (!path) return null;
      await raw('write_file', data, { 'x-path': encodeURIComponent(path) });
      return path;
    },
    async pickExportFolder() {
      const p = await invoke<string | null>('pick_export_folder');
      if (p) exportDir = p;
      return exportDir;
    },
    hasExportFolder: () => !!exportDir,
    async writeExport(name, data) {
      if (!exportDir) {
        const p = await api.saveFile(name, [], data);
        if (!p) throw new Error('cancelled');
        return p;
      }
      const path = exportDir + sep() + name;
      await raw('write_file', data, { 'x-path': encodeURIComponent(path) });
      return path;
    },
    libraryInfo: () => invoke('library_info'),
    setLibraryDir: (path, migrate) => invoke('set_library_dir', { path, migrate }),
    pickFolder: () => invoke('pick_folder'),
    revealPath: path => invoke('reveal_path', { path }),
    win: {
      minimize: () => void w.minimize(),
      toggleMaximize: () => void w.toggleMaximize(),
      close: () => void w.close(),
      show: () => { void w.show(); void w.setFocus(); },
      startDragging: () => void w.startDragging(),
    },
  };
  return api;
}

// ---------------------------------------------------------------- Browser
function idb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open('heightmap-painter', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('projects'); r.result.createObjectStore('files'); };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
function tx<T>(db: IDBDatabase, store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((res, rej) => {
    const req = fn(db.transaction(store, mode).objectStore(store));
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

function download(name: string, data: Blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(data);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

async function browserPlatform(): Promise<Platform> {
  const db = await idb();
  let dir: any = null;
  const win = window as any;
  const api: Platform = {
    native: false,
    async listProjects() {
      const all = await tx<any[]>(db, 'projects', 'readonly', s => s.getAll());
      return all.map(p => p.meta as ProjectMeta).sort((a, b) => b.updated - a.updated);
    },
    async loadProject(id) {
      const r = await tx<any>(db, 'projects', 'readonly', s => s.get(id));
      return r ? JSON.parse(r.json) : null;
    },
    async saveProject(id, json, meta) { await tx(db, 'projects', 'readwrite', s => s.put({ json, meta }, id)); },
    async readProjectFile(id, name) {
      const b = await tx<Blob | undefined>(db, 'files', 'readonly', s => s.get(`${id}/${name}`));
      return b ? b.arrayBuffer() : null;
    },
    async writeProjectFile(id, name, bytes) {
      await tx(db, 'files', 'readwrite', s => s.put(new Blob([bytes as BlobPart]), `${id}/${name}`));
    },
    async deleteProject(id) {
      await tx(db, 'projects', 'readwrite', s => s.delete(id));
      await tx(db, 'files', 'readwrite', s => s.delete(IDBKeyRange.bound(`${id}/`, `${id}/￿`)));
    },
    async revealProject() {},
    openFile(filters) {
      return new Promise(res => {
        const inp = document.createElement('input');
        inp.type = 'file';
        inp.accept = filters.flatMap(f => f.extensions.map(e => '.' + e)).join(',');
        inp.onchange = async () => {
          const f = inp.files?.[0];
          res(f ? { name: f.name, bytes: await f.arrayBuffer() } : null);
        };
        inp.addEventListener('cancel', () => res(null));
        inp.click();
      });
    },
    async saveFile(defaultName, filters, data) {
      if (typeof win.showSaveFilePicker === 'function') {
        try {
          const ext = defaultName.split('.').pop()!;
          const types = filters.length ? filters.map(f => ({ description: f.name, accept: { 'application/octet-stream': f.extensions.map(e => '.' + e) } })) : undefined;
          const h = await win.showSaveFilePicker({ suggestedName: defaultName, types, excludeAcceptAllOption: false, id: 'hp-save-' + ext });
          const wr = await h.createWritable();
          await wr.write(data);
          await wr.close();
          return h.name;
        } catch (e: any) {
          if (e?.name === 'AbortError') return null;
        }
      }
      download(defaultName, data);
      return 'Downloads/' + defaultName;
    },
    async pickExportFolder() {
      if (typeof win.showDirectoryPicker !== 'function') return null;
      try { dir = await win.showDirectoryPicker({ mode: 'readwrite', id: 'hp-export' }); } catch { /* cancelled */ }
      return dir?.name ?? null;
    },
    hasExportFolder: () => !!dir,
    async writeExport(name, data) {
      if (dir) {
        const fh = await dir.getFileHandle(name, { create: true }), wr = await fh.createWritable();
        await wr.write(data);
        await wr.close();
        return `${dir.name}/${name}`;
      }
      download(name, data);
      await new Promise(r => setTimeout(r, 250));
      return 'Downloads/' + name;
    },
    async libraryInfo() { return { dir: 'Browser storage (IndexedDB)', defaultDir: '' }; },
    async setLibraryDir() { return api.listProjects(); },
    async pickFolder() { return null; },
    async revealPath() {},
    win: { minimize() {}, toggleMaximize() {}, close() {}, show() {}, startDragging() {} },
  };
  return api;
}

export const isTauri = '__TAURI_INTERNALS__' in window;
export const platformPromise: Promise<Platform> = isTauri ? tauriPlatform() : browserPlatform();
