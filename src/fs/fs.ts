import {serverUrl, sendHttpRequest} from '../http/http';

export enum FSType {
  Local,
  SDCard
}

export class FSFile {
  name: string
  path: string
  size: number
  isDir: boolean

  constructor(name: string, path: string, size: number, isDir: boolean) {
    this.name = name;
    this.path = path;
    this.size = size;
    this.isDir = isDir;
  }
}

export class FSResponse {
  files: FSFile[]
  total: number
  used: number

  constructor(files: FSFile[], total: number, used: number) {
    this.files = files;
    this.total = total;
    this.used = used;
  }
}

export type FSResponseFn = (response: FSResponse) => void

export class FS {
  public readonly name: string
  public readonly type: FSType
  private readonly baseUrl: string
  private currentPath: string
  private uploadingFile = "";

  constructor(type: FSType) {
    this.type = type;
    this.currentPath = "/";
    this.name = type == FSType.Local ? "FluidNC" : "SD Card"
    this.baseUrl = type == FSType.Local ? "/files" : "/upload"
  }

  cd(path: string): Promise<FSResponse> {
    this.currentPath = path
    console.log("Current path: " + this.currentPath)
    return this.loadFiles()
  }

  cdParent(): Promise<FSResponse> {
    let pos = this.currentPath.lastIndexOf("/", this.currentPath.length - 2)
    return this.cd(this.currentPath.slice(0, pos + 1))
  }

  cdChild(dir: FSFile): Promise<FSResponse> {
    return this.cd(this.currentPath + dir.name + "/")
  }

  loadFiles(): Promise<FSResponse> {
    return this.sendFileCommand('list', 'all');
  }

  renameFile(file: FSFile, newFileName: string): Promise<FSResponse> {
    return this.sendFileCommand('rename', file.name, newFileName);
  }

  deleteFile(file: FSFile): Promise<FSResponse> {
    let cmd = file.isDir ? "deletedir" : "delete";
    return this.sendFileCommand(cmd, file.name);
  }

  createDir(fileName: string): Promise<FSResponse> {
    return this.sendFileCommand("createdir", fileName.trim())
  }

  uploadFile(files: FileList): Promise<FSResponse> {
    let form = new FormData();
    form.append('path', this.currentPath);
    for (let i = 0; i < files.length; i++) {
      let file = files.item(i);
      if (file != null) {
        form.append(this.currentPath + files[i].name + "S", String(file.size));  // append file size first to check updload is complete
        form.append('myfile[]', files[i], this.currentPath + files[i].name);
      }
    }
    this.uploadingFile = files.length == 1 ? files[0].name : "";
    return fetch(serverUrl(this.baseUrl), {method: 'POST', body: form})
        .then(response => {
          if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
          }
          this.uploadingFile = ""
          return response.text()
        })
        .then(text => text.replace("\"status\":\"Ok\"", "\"status\":\"Upload done\""))
        .then(text => parseResponse(text))
        .catch(reason => {
          this.uploadingFile = ""
          throw new Error(reason)
        });
  }

  uploadTextFile(name: string, content: string, dir = this.currentPath): Promise<string> {
    const cleanDir = dir.endsWith('/') ? dir : dir + '/';
    const cleanName = name.replace(/^\/+/, '');
    const blob = new Blob([content], {type: 'text/plain'});
    const file = new File([blob], cleanName, {type: 'text/plain'});
    const form = new FormData();
    form.append('path', cleanDir);
    form.append(cleanDir + cleanName + 'S', String(file.size));
    form.append('myfile[]', file, cleanDir + cleanName);
    this.uploadingFile = cleanName;
    return fetch(serverUrl(this.baseUrl), {method: 'POST', body: form})
        .then(response => {
          this.uploadingFile = '';
          if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
          }
          return cleanDir + cleanName;
        })
        .catch(reason => {
          this.uploadingFile = '';
          throw reason instanceof Error ? reason : new Error(String(reason));
        });
  }

  sendFileCommand(action: string, fileName: string, newFileName: string = ""): Promise<FSResponse> {
    let url = `${this.baseUrl}?action=${encodeURIComponent(action)}&filename=${encodeURIComponent(fileName)}&path=${encodeURIComponent(this.currentPath)}`;
    if (action == "rename") {
      url += `&newname=${encodeURIComponent(newFileName)}`
    }
    return sendHttpRequest(url).then(value => Promise.resolve(parseResponse(value)))
  }

  getUploadingFile() {
    return this.uploadingFile;
  }

  getCurrentPath() {
    return this.currentPath
  }
}

class JsFile {
  name: string = ""
  size: number = -1
}

export function parseResponse(responseText: string): FSResponse {
  let response = JSON.parse(responseText);
  let files: FSFile[] = []
  for (let i = 0; i < response.files.length; i++) {
    let file = response.files[i] as JsFile;
    if (!fileHidden(file.name)) {
      let path = String(response.path) + "/" + file.name;
      if (!path.startsWith("/")) {
        path = "/" + path;
      }
      files.push(new FSFile(file.name, path, Number(file.size), Number(file.size) == -1))
    }
  }
  files.sort(function (f1: FSFile, f2: FSFile): number {
    return f1.size != f2.size ?
        f2.size - f1.size :
        f1.name.toLowerCase().localeCompare(f2.name.toLowerCase());
  });
  return new FSResponse(files, parseSize(response.total), parseSize(response.used))
}

function fileHidden(fileName: string) {
  return fileName.startsWith(".") || fileName == "System Volume Information";
}

function parseSize(size: string) {
  const [val, unit] = size.split(" ")
  switch (unit) {
    case "GB":
      return Number(val) * 1024 * 1024 * 1024;
    case "MB":
      return Number(val) * 1024 * 1024;
    case "KB":
      return Number(val) * 1024;
    default:
      return Number(val)
  }
}

export function encodePath(path: string): string {
  return path.split('/').map(s => encodeURIComponent(s)).join('/');
}

export function toSizeString(size: number) {
  if (size >= 1024 * 1024 * 1024) {
    return (size / (1024 * 1024 * 1024)).toFixed(1) + "G"
  }
  if (size >= 1024 * 1024) {
    return (size / (1024 * 1024)).toFixed(1) + "M"
  }
  if (size >= 1024) {
    return (size / 1024).toFixed(1) + "K"
  }
  return size.toFixed(0)
}


/** Splits an SD path into its folder (with trailing `/`) and file name. */
function splitSdPath(path: string): { dir: string, name: string } {
  const p = path.startsWith('/') ? path : `/${path}`;
  const slash = p.lastIndexOf('/');
  return {dir: p.slice(0, slash + 1), name: p.slice(slash + 1)};
}

/** Throws when an ESP3D file-manager reply reports an error in its `status` field. */
function checkFileStatus(text: string, what: string) {
  let status = '';
  try {
    status = String(JSON.parse(text)?.status ?? '');
  } catch {
    return;  // not JSON (e.g. `dontlist`): HTTP status already checked
  }
  if (/^cannot\b|error|fail/i.test(status)) {
    throw new Error(`${what}: ${status}`);
  }
}

/** Reads an SD card file (`GET /SD<path>`, [C1]); undefined when it does not exist. */
export async function readSdFile(path: string, signal?: AbortSignal): Promise<Uint8Array | undefined> {
  const res = await fetch(serverUrl(`/SD${encodePath(path)}`), {signal, cache: 'no-store'});
  if (res.status == 404) return undefined;
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText ?? ''}`.trim());
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Replaces (or creates) an SD card file through the [R76] upload ([R141]): uploads `<name>.tmp`
 * next to it (`<stem>.touchnc.tmp` for a plan file), deletes the original, then renames the upload
 * over it, so an interrupted upload never truncates the original.
 */
export async function replaceSdFile(path: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
  const {dir, name} = splitSdPath(path);
  const tmpName = `${name}.tmp`;
  await uploadSdFile(dir + tmpName, bytes, signal);
  if (signal?.aborted) throw new Error('aborted');
  // A missing original (first save) only makes the delete report an error;
  // any other delete failure makes the rename fail, which is reported.
  await sdFileCommand(dir, 'delete', name);
  checkFileStatus(await sdFileCommand(dir, 'rename', tmpName, name), 'rename failed');
}

/** Single binary multipart upload ([R76]); the caller must guard against overwrites. */
export async function uploadSdFile(path: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
  const {dir, name} = splitSdPath(path);
  const file = new File([bytes as BlobPart], name, {type: 'application/octet-stream'});
  const form = new FormData();
  form.append('path', dir);
  form.append(dir + name + 'S', String(file.size));
  form.append('myfile[]', file, dir + name);
  const up = await fetch(serverUrl('/upload'), {method: 'POST', body: form, signal});
  if (!up.ok) throw new Error(`upload failed: HTTP ${up.status}`);
  checkFileStatus(await up.text(), 'upload failed');
}

/** Uncached ESP3D file command. Status handling depends on the operation ([C1]). */
export async function sdFileCommand(dir: string, action: 'list' | 'delete' | 'rename', filename: string, newName?: string) {
  const extra = newName ? `&newname=${encodeURIComponent(newName)}` : '';
  const url = `/upload?action=${action}&filename=${encodeURIComponent(filename)}&path=${encodeURIComponent(dir)}${extra}`;
  const res = await fetch(serverUrl(url), {cache: 'no-store'});
  if (!res.ok) throw new Error(`${action} failed: HTTP ${res.status}`);
  return res.text();
}
