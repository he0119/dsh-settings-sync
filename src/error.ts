/** An operation failure whose message is safe to return to the browser. */
export class SyncError extends Error {}

/** 本机没有这个条目：目标设备没装对应插件，下载时跳过它，其它条目照常写。 */
export class MissingEntryError extends SyncError {}
