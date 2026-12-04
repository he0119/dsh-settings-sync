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
}

export function requireFileVersion(previous: Pick<RemoteSnapshot, 'etag'> | null): asserts previous is { etag: string } | null {
  if (previous !== null && !STRONG_ETAG.test(previous.etag ?? '')) {
    throw new SyncError('服务器没有返回可用于防覆盖的文件版本标记（强 ETag）。请检查 WebDAV 服务配置。')
  }
}

/**
 * 把用户填写的地点当成一个文件夹：只会在这里面存 `dsh-settings.bin`。
 * 没写结尾斜杠的按文件夹处理，这样填 `…/dsh` 和 `…/dsh/` 是同一个地方；不认单独的同步文件地址。
 */
export function snapshotUrl(value: string) {
  let url
  try { url = new URL(value) } catch {
    throw new SyncError('请在插件的「同步配置」面板填写并保存 WebDAV 地址。')
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new SyncError('请输入 HTTPS 地址。地址中不能带用户名、密码、查询参数或片段。')
  }
  url.pathname = url.pathname.endsWith('/') ? `${url.pathname}dsh-settings.bin` : `${url.pathname}/dsh-settings.bin`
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

export function webdav(url: string | URL, { username, password, signal, fetcher = fetch }: WebDavOptions) {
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
      const condition: Record<string, string> = previous === null ? { 'if-none-match': '*' } : { 'if-match': previous.etag }
      const response = await request('PUT', { ...condition, 'content-type': 'application/octet-stream' }, bytes)
      await response.body?.cancel().catch(() => {})
      if ([200, 201, 204].includes(response.status)) return
      if (response.status === 412 || response.status === 409) {
        throw new SyncError('远端文件已变化，或所在目录不存在。请检查目录，再重新预览。')
      }
      throw new SyncError(`写入 WebDAV 失败（HTTP ${response.status}）。`)
    },
  }
}
