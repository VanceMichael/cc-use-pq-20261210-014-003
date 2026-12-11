import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';

export type ReadKind = 'header' | 'directory' | 'metadata' | 'index' | 'notes' | 'original' | 'other';

export interface ReadRange {
  kind: ReadKind | string;
  offset: number;
  length: number;
}

export interface ReadUsage {
  readCalls: number;
  bytesRead: number;
  originalBytesRead: number;
  indexBytesRead: number;
  metadataBytesRead: number;
  directoryBytesRead: number;
  ranges: ReadRange[];
}

export class ReadMeter implements ReadUsage {
  readCalls = 0;
  bytesRead = 0;
  originalBytesRead = 0;
  indexBytesRead = 0;
  metadataBytesRead = 0;
  directoryBytesRead = 0;
  ranges: ReadRange[] = [];

  add(kind: ReadKind | string, bytes: number, offset?: number) {
    if (!Number.isInteger(bytes) || bytes < 0) throw new RangeError('读取计数无效');
    this.readCalls += 1;
    this.bytesRead += bytes;
    if (kind === 'original') this.originalBytesRead += bytes;
    else if (kind === 'index') this.indexBytesRead += bytes;
    else if (kind === 'metadata' || kind === 'notes') this.metadataBytesRead += bytes;
    else if (kind === 'directory' || kind === 'header') this.directoryBytesRead += bytes;
    if (offset !== undefined) this.ranges.push({ kind, offset, length: bytes });
  }

  toJSON(): ReadUsage {
    return {
      readCalls: this.readCalls,
      bytesRead: this.bytesRead,
      originalBytesRead: this.originalBytesRead,
      indexBytesRead: this.indexBytesRead,
      metadataBytesRead: this.metadataBytesRead,
      directoryBytesRead: this.directoryBytesRead,
      ranges: this.ranges.slice(-256),
    };
  }
}

export interface RandomReader {
  readonly size: number;
  read(length: number, position: number, kind?: ReadKind | string): Promise<Buffer>;
  close(): Promise<void>;
}

export class FileRandomReader implements RandomReader {
  private constructor(private readonly handle: FileHandle, readonly size: number, private readonly meter: ReadMeter) {}

  static async open(path: string, meter = new ReadMeter()) {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new RangeError('窗口复核包不是普通文件');
      return new FileRandomReader(handle, stat.size, meter);
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async read(length: number, position: number, kind: ReadKind | string = 'other'): Promise<Buffer> {
    if (!Number.isInteger(length) || length < 0 || position < 0
        || position + length > this.size) {
      throw new RangeError(`窗口复核读取越界：${position}+${length} / ${this.size}`);
    }
    const output = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const result = await this.handle.read(output, offset, length - offset, position + offset);
      if (!result.bytesRead) throw new RangeError('窗口复核文件意外结束');
      offset += result.bytesRead;
      this.meter.add(kind, result.bytesRead, position + offset - result.bytesRead);
    }
    return output;
  }

  async close() {
    await this.handle.close();
  }
}

export class BufferRandomReader implements RandomReader {
  constructor(private readonly data: Buffer, private readonly meter: ReadMeter = new ReadMeter()) {
    if (!Buffer.isBuffer(data)) throw new RangeError('窗口复核内存包无效');
  }

  get size() {
    return this.data.length;
  }

  async read(length: number, position: number, kind: ReadKind | string = 'other'): Promise<Buffer> {
    if (!Number.isInteger(length) || length < 0 || position < 0 || position + length > this.data.length) {
      throw new RangeError(`窗口复核读取越界：${position}+${length} / ${this.data.length}`);
    }
    const chunk = this.data.subarray(position, position + length);
    this.meter.add(kind, chunk.length, position);
    return Buffer.from(chunk);
  }

  async close() {}
}
