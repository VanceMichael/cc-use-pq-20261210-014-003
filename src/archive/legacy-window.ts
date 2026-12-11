import { createHash } from 'node:crypto';
import { openSheet, type Sheet } from '../sheet.js';
import { acceptDeliveries, type Envelope, type Layer } from '../desk/intake.js';
import { assemblyPlan, type Board, type Assembly } from '../desk/assembly.js';
import { verifyTryout, type Tryout, type Outcome } from '../desk/trials.js';
import type { InspectionNote } from '../desk/reinspection.js';
import { MAX_METADATA } from './kit-receipt.js';
import type { RandomReader } from './random-access.js';
import type { SourceHealth, WindowRequest, WindowReviewOptions } from '../desk/window-review.js';

const HASH = 32;
const RECEIPT_MAGIC = Buffer.from('KRC1');
const SHOW_MAGIC = Buffer.from('KDX1');

export interface ReceiptMetaDocument {
  board: Board;
  participant: string;
  actions: Tryout[];
  determination: string;
}

export interface ReceiptEnvelopeRecord {
  serial: string;
  claimedLayer: Layer;
  claimedEdition: number;
  length: number;
  digest: string;
  offset: number;
}

export interface ParsedReceipt {
  base: number;
  length: number;
  metaLength: number;
  meta: ReceiptMetaDocument;
  envelopes: ReceiptEnvelopeRecord[];
  outerDigest: string;
}

export interface ShowRowDirectory {
  station: string;
  receiptLength: number;
  notesLength: number;
  receiptDigest: string;
  notesDigest: string;
  receiptOffset: number;
  notesOffset: number;
}

export interface LegacySourceEvidence {
  key: string;
  serial: string;
  layer: Layer;
  edition: number;
  fingerprint: string;
  bytes: number;
  status: SourceHealth['status'];
  actualFingerprint?: string;
  error?: string;
  sheet?: Sheet;
}

export interface PreparedLegacyCase {
  intake: ReturnType<typeof acceptDeliveries>;
  plan: Assembly;
  outcome: Outcome;
  participant: string;
  board: Board;
  conclusionVerified: boolean;
  conclusionFingerprint: string;
  sourceHealth: Map<string, SourceHealth>;
  sources: LegacySourceEvidence[];
  envelopes: Envelope[];
}

function sha256(data: Buffer) {
  return createHash('sha256').update(data).digest();
}

function decodeLabel(buffer: Buffer) {
  return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
}

export async function parseReceiptAt(
  reader: RandomReader,
  base = 0,
  receiptLength?: number,
): Promise<ParsedReceipt> {
  const length = receiptLength ?? reader.size - base;
  if (length < 12 + HASH || base < 0 || base + length > reader.size) {
    throw new RangeError('交接凭据范围无效');
  }
  const header = await reader.read(8, base, 'directory');
  if (!header.subarray(0, 4).equals(RECEIPT_MAGIC)) {
    throw new RangeError('凭据类型不受支持');
  }
  const metaLength = header.readUInt32LE(4);
  if (!Number.isInteger(metaLength) || metaLength < 1 || metaLength > MAX_METADATA
      || 8 + metaLength + 2 + HASH > length) {
    throw new RangeError('凭据内核验说明范围无效');
  }
  const metaRaw = await reader.read(metaLength, base + 8, 'metadata');
  const meta = JSON.parse(decodeLabel(metaRaw)) as ReceiptMetaDocument;
  if (!meta.board || typeof meta.participant !== 'string' || !Array.isArray(meta.actions)
      || typeof meta.determination !== 'string') {
    throw new RangeError('凭据核验说明缺少试贴结论');
  }

  let position = base + 8 + metaLength;
  const countBuffer = await reader.read(2, position, 'directory');
  const count = countBuffer.readUInt16LE(0);
  position += 2;
  if (count < 1 || count > 96) throw new RangeError('包内层来件数量无效');

  const envelopes: ReceiptEnvelopeRecord[] = [];
  for (let i = 0; i < count; i++) {
    const prefix = await reader.read(40, position, 'directory');
    const labelLength = prefix[0]!;
    const layerIndex = prefix[1]!;
    const claimedEdition = prefix.readUInt16LE(2);
    const size = prefix.readUInt32LE(4);
    const digest = prefix.subarray(8, 40).toString('hex');
    if (labelLength > 32 || layerIndex > 2 || !size || !claimedEdition) {
      throw new RangeError('包内层来件目录无效');
    }
    const label = decodeLabel(await reader.read(labelLength, position + 40, 'directory'));
    const offset = position + 40 + labelLength;
    const rawEnd = offset + size;
    if (rawEnd > base + length - HASH) throw new RangeError('包内层原件超出凭据范围');
    envelopes.push({
      serial: label,
      claimedLayer: (['A', 'B', 'C'] as const)[layerIndex]!,
      claimedEdition,
      length: size,
      digest,
      offset,
    });
    position = rawEnd;
  }

  const bodyEnd = base + length - HASH;
  if (position !== bodyEnd) throw new RangeError('凭据包含未登记的材料或目录长度不符');
  const outerDigest = (await reader.read(HASH, bodyEnd, 'directory')).toString('hex');
  return { base, length, metaLength, meta, envelopes, outerDigest };
}

export async function parseShowDirectory(reader: RandomReader): Promise<ShowRowDirectory[]> {
  if (reader.size < 5 + HASH) throw new RangeError('展台交接件长度不符');
  const head = await reader.read(5, 0, 'header');
  if (!head.subarray(0, 4).equals(SHOW_MAGIC)) throw new RangeError('交接件格式不明');
  const count = head[4]!;
  if (!count || count > 16) throw new RangeError('展台交接件条数无效');
  const rows: ShowRowDirectory[] = [];
  let position = 5;
  for (let i = 0; i < count; i++) {
    const nameLength = (await reader.read(1, position, 'directory'))[0]!;
    if (nameLength < 1 || nameLength > 32) throw new RangeError('包内展台标记超出范围');
    const station = decodeLabel(await reader.read(nameLength, position + 1, 'directory'));
    const tail = await reader.read(72, position + 1 + nameLength, 'directory');
    const receiptLength = tail.readUInt32LE(0);
    const notesLength = tail.readUInt32LE(4);
    const receiptDigest = tail.subarray(8, 40).toString('hex');
    const notesDigest = tail.subarray(40, 72).toString('hex');
    if (!receiptLength || !notesLength || receiptLength > reader.size || notesLength > 230_000) {
      throw new RangeError('交接件内记录长度无效');
    }
    const receiptOffset = position + 1 + nameLength + 72;
    const notesOffset = receiptOffset + receiptLength;
    if (notesOffset + notesLength + HASH > reader.size) throw new RangeError('交接件内容截断');
    rows.push({ station, receiptLength, notesLength, receiptDigest, notesDigest, receiptOffset, notesOffset });
    position = notesOffset + notesLength;
  }
  if (position !== reader.size - HASH) throw new RangeError('交接件尾部有未登记资料');
  return rows;
}

export async function readShowNotes(reader: RandomReader, row: ShowRowDirectory): Promise<{ notes: InspectionNote[]; digest: string }> {
  const raw = await reader.read(row.notesLength, row.notesOffset, 'notes');
  if (!sha256(raw).equals(Buffer.from(row.notesDigest, 'hex'))) {
    throw new RangeError('交接件复检说明摘要不符');
  }
  const document = JSON.parse(raw.toString('utf-8')) as { notes?: InspectionNote[]; digest?: string };
  if (!Array.isArray(document.notes) || typeof document.digest !== 'string') {
    throw new RangeError('交接件复检说明结构无效');
  }
  return { notes: document.notes, digest: document.digest };
}

export async function prepareLegacyCase(
  reader: RandomReader,
  parsed: ParsedReceipt,
): Promise<PreparedLegacyCase> {
  const wanted = new Set(parsed.meta.actions.map(action => action.fingerprint).filter(Boolean));
  const chosen = new Map<string, ReceiptEnvelopeRecord>();
  for (const record of parsed.envelopes) {
    if (wanted.has(record.digest) && !chosen.has(record.digest)) chosen.set(record.digest, record);
  }

  const envelopes: Envelope[] = [];
  const sources: LegacySourceEvidence[] = [];
  const sourceHealth = new Map<string, SourceHealth>();

  for (const record of chosen.values()) {
    const key = `${record.claimedLayer}/${record.serial}/${record.digest.slice(0, 12)}`;
    let raw: Buffer | undefined;
    let readError: unknown;
    try {
      raw = await reader.read(record.length, record.offset, 'original');
    } catch (error) {
      readError = error;
    }

    if (!raw) {
      const error = readError instanceof Error ? readError.message : '原件读取失败';
      sources.push({
        key, serial: record.serial, layer: record.claimedLayer, edition: record.claimedEdition,
        fingerprint: record.digest, bytes: record.length, status: 'missing', error,
      });
      sourceHealth.set(record.digest, {
        status: 'missing', fingerprint: record.digest, serial: record.serial,
        layer: record.claimedLayer, bytes: record.length, error,
      });
      continue;
    }

    const actualFingerprint = sha256(raw).toString('hex');
    const envelopeDigestOk = actualFingerprint === record.digest;
    let sheet: Sheet | undefined;
    let sheetError: string | undefined;
    try {
      sheet = openSheet(raw);
    } catch (error) {
      sheetError = error instanceof Error ? error.message : String(error);
    }
    const verified = envelopeDigestOk && !sheetError;
    const error = verified ? undefined : [
      !envelopeDigestOk ? '包内原件摘要不符' : null,
      sheetError,
    ].filter(Boolean).join('；');

    envelopes.push({
      serial: record.serial,
      claimedLayer: record.claimedLayer,
      claimedEdition: record.claimedEdition,
      raw,
    });
    const evidence: LegacySourceEvidence = {
      key,
      serial: record.serial,
      layer: record.claimedLayer,
      edition: record.claimedEdition,
      fingerprint: record.digest,
      bytes: raw.length,
      status: verified ? 'verified' : 'damaged',
      ...(actualFingerprint === record.digest ? {} : { actualFingerprint }),
      ...(error ? { error } : {}),
      ...(sheet ? { sheet } : {}),
    };
    sources.push(evidence);
    sourceHealth.set(record.digest, {
      status: verified ? 'verified' : 'damaged',
      fingerprint: record.digest,
      serial: record.serial,
      layer: record.claimedLayer,
      bytes: raw.length,
      ...(actualFingerprint === record.digest ? {} : { actualFingerprint }),
      ...(error ? { error } : {}),
    });
  }

  const intake = acceptDeliveries(envelopes, parsed.meta.board.edition);
  const plan = assemblyPlan(intake, parsed.meta.board);
  const outcome = verifyTryout(plan, parsed.meta.participant, parsed.meta.actions);
  const conclusionVerified = outcome.confirmed && outcome.fingerprint === parsed.meta.determination;

  return {
    intake,
    plan,
    outcome,
    participant: parsed.meta.participant,
    board: parsed.meta.board,
    conclusionVerified,
    conclusionFingerprint: parsed.meta.determination,
    sourceHealth,
    sources,
    envelopes,
  };
}

export type { WindowReviewOptions };
