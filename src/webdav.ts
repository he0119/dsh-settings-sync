import { SyncError } from './error.ts'
import { MAX_SNAPSHOT_BYTES } from './snapshot.ts'

const STRONG_ETAG = /^"[\x21\x23-\x7e]*"$/

export interface RemoteSnapshot {
  bytes: Buffer
  etag: string | null
}

export interface SnapshotTransport {
  read(): Promise<RemoteSnapshot | null>
  write(bytes: Buffer<ArrayBuffer>, previous: RemoteSnapshot | null): Promise<void>
}

interface WebDavRequest extends RequestInit {
  headers: Record<string, string>
}

interface WebDavOptions {
  username?: string
  password?: string
  signal?: AbortSignal
  fetcher?: (url: string | URL, options: WebDavRequest) => Promise<Response>
  /** 插件自己那一层目录（以 / 结尾）。第一次写快照遇到 409 时按它逐层建出来。 */
  directory?: URL
}

export function requireFileVersion(previous: Pick<RemoteSnapshot, 'etag'> | null): asserts previous is { etag: string } | null {
  if (previous !== null && !STRONG_ETAG.test(previous.etag ?? '')) {
    throw new SyncError('服务器没有返回可用于防覆盖的文件版本标记（强 ETag）。请检查 WebDAV 服务配置。')
  }
}

/** 远端快照固定放在这一层目录里，用户填的地址当作它的上级。 */
export const SYNC_DIRECTORY = 'dsh-settings-sync'
/** 快照文件名。 */
export const SNAPSHOT_FILE = 'dsh-settings.bin'

/** 用户填写的地点是上级目录，没写结尾斜杠也当成文件夹：`…/dav` 与 `…/dav/` 是同一个地方。 */
function folderUrl(value: string) {
  let url
  try { url = new URL(value) } catch {
    throw new SyncError('请在插件的「同步配置」面板填写并保存 WebDAV 地址。')
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new SyncError('请输入 HTTPS 地址。地址中不能带用户名、密码、查询参数或片段。')
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url
}

/** 插件自己那一层目录的地址；上传前不存在就建出来。 */
export function syncDirectoryUrl(value: string) {
  const url = folderUrl(value)
  url.pathname += `${SYNC_DIRECTORY}/`
  return url
}

/** 快照文件的地址。 */
export function snapshotUrl(value: string) {
  const url = syncDirectoryUrl(value)
  url.pathname += SNAPSHOT_FILE
  return url
}

async function readBounded(response: Response) {
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks = []
  let bytes = 0
  try {
    if (Number(response.headers.get('content-length')) > MAX_SNAPSHOT_BYTES) {
      throw new SyncError('远端快照超过 256 KiB。')
    }
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_SNAPSHOT_BYTES) throw new SyncError('远端快照超过 256 KiB。')
      chunks.push(value)
    }
    return Buffer.concat(chunks, bytes)
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/** 目录建好之后重试的那一次，状态码照样要检查。 */
function checkedPut(status: number) {
  if ([200, 201, 204].includes(status)) return
  if (status === 412) throw new SyncError('远端文件已变化。请重新预览。')
  throw new SyncError(`写入 WebDAV 失败（HTTP ${status}）。`)
}

export function webdav(url: string | URL, { username, password, signal, fetcher = fetch, directory }: WebDavOptions) {
  const auth = username ? 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64') : undefined
  async function request(method: string, headers: Record<string, string> = {}, body?: Buffer<ArrayBuffer>) {
    try {
      return await fetcher(url, {
        method, body, signal,
        redirect: 'error', cache: 'no-store',
        headers: auth ? { ...headers, authorization: auth } : headers,
      })
    } catch {
      throw new SyncError('无法连接 WebDAV。请检查文件地址、证书、服务器是否重定向，以及网络连接。')
    }
  }
  /** 逐层建出插件自己那一层目录；已经存在（405）不算错，其它状态如实报错。 */
  async function ensureCollection(): Promise<boolean> {
    if (directory === undefined) return false
    const segments = directory.pathname.split('/').filter(part => part !== '')
    for (let index = 1; index <= segments.length; index++) {
      const target = new URL(directory.href)
      target.pathname = `/${segments.slice(0, index).join('/')}/`
      const response = await fetcher(target, {
        method: 'MKCOL',
        signal, redirect: 'error', cache: 'no-store',
        headers: auth ? { authorization: auth } : {},
      })
      await response.body?.cancel().catch(() => {})
      // 201 = 这次建好了；405 = 服务器说已经有了。
      if (response.status === 201 || response.status === 405 || response.status === 200 || response.status === 204) continue
      if (response.status === 401 || response.status === 403) {
        throw new SyncError('服务器不允许在这个位置建同步文件夹。请检查 WebDAV 账号权限。')
      }
      throw new SyncError(`建同步文件夹失败（HTTP ${response.status}）。`)
    }
    return true
  }

  return {
    async read() {
      const response = await request('GET')
      if (response.status === 200) {
        return { bytes: await readBounded(response), etag: response.headers.get('etag') }
      }
      await response.body?.cancel()
      if (response.status === 404) return null
      throw new SyncError(`读取 WebDAV 失败（HTTP ${response.status}）。`)
    },
    async write(bytes: Buffer<ArrayBuffer>, previous: Pick<RemoteSnapshot, 'etag'> | null) {
      requireFileVersion(previous)
      const put = async () => {
        const condition: Record<string, string> = previous === null ? { 'if-none-match': '*' } : { 'if-match': previous.etag }
        const response = await request('PUT', { ...condition, 'content-type': 'application/octet-stream' }, bytes)
        await response.body?.cancel().catch(() => {})
        return response.status
      }
      const status = await put()
      if ([200, 201, 204].includes(status)) return
      if (status === 412) {
        throw new SyncError('远端文件已变化。请重新预览。')
      }
      // 409 = 目录还不存在。插件自己那一层第一次写入前建出来，再重试一次。
      if (status === 409 && await ensureCollection()) return put().then(retried => checkedPut(retried))
      throw new SyncError(`写入 WebDAV 失败（HTTP ${status}）。`)
    },
  }
}
