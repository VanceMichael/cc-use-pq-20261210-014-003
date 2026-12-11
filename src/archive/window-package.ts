import { createHash } from 'node:crypto';
import { SHEET_HEADER_BYTES, SHEET_RECORD_BYTES } from '../sheet.js';
import { reopenReceipt } from './kit-receipt.js';
import type { Assembly, Placement, Board } from '../desk/assembly.js';
import type { Layer } from '../desk/intake.js';
import { resolveInspections, type InspectionNote, type ReviewGroup } from '../desk/reinspection.js';
import type { Outcome, Tryout } from '../desk/trials.js';
import type { Envelope } from '../desk/intake.js';

export const WINDOW_PACKAGE_MAGIC = Buffer.from('WND1');
export const WINDOW_PACKAGE_VERSION = 1;
export const MAX_WINDOW_PACKAGE = 128 * 1024 * 1024;
const HASH = 32;

export interface WindowPackageItem {
  station: string;
  receipt: Buffer;
  notes?: InspectionNote[];
  label?: string;
}

export interface WindowPackageSourceRecord {
  key: string;
  kind: 'original' | 'receipt' | 'notes';
  serial?: string;
  claimedLayer?: Layer;
  claimedEdition?: number;
  fingerprint: string;
  bytes: number;
  offset: number;
  sheetDigest?: string | undefined;
}

export interface WindowPackagePieceRecord extends Placement {
  sourceKey: string;
  recordIndex: number;
  recordFingerprint: string;
}

export interface WindowPackageInspection {
  digest: string;
  canDisplay: boolean;
  rows: ReviewGroup[];
  summary: ReturnType<typeof resolveInspections>['summary'];
}

export interface WindowPackageCase {
  id: string;
  label: string;
  station: string;
  edition: number;
  participant: string;
  board: Board;
  receiptFingerprint: string;
  conclusion: { confirmed: boolean; fingerprint: string; actionCount: number };
  inspection?: WindowPackageInspection;
  sources: WindowPackageSourceRecord[];
  pieces: WindowPackagePieceRecord[];
}

export interface WindowPackageManifest {
  magic: 'WND1';
  version: number;
  payloadStart: number;
  payloadLength: number;
  cases: WindowPackageCase[];
}

function sha256(data: Buffer | string) {
  return createHash('sha256').update(data).digest();
}

function validateStation(station: string) {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(station)) {
    throw new RangeError('窗口交接接收点无效');
  }
  return station;
}

interface BuiltPayload {
  payload: Buffer;
  records: WindowPackageSourceRecord[];
  cursor: number;
}

function appendBlob(payloadParts: Buffer[], built: BuiltPayload, record: Omit<WindowPackageSourceRecord, 'offset' | 'bytes'>, data: Buffer) {
  const offset = built.cursor;
  payloadParts.push(data);
  built.cursor += data.length;
  const full: WindowPackageSourceRecord = { ...record, bytes: data.length, offset };
  built.records.push(full);
  return full;
}

/**
 * Build a cold-query-friendly window package. All trial originals and the
 * sealed receipt are retained in one payload, while the manifest carries the
 * piece/support index needed to locate the small closure without scanning the
 * unrelated tenfold material.
 */
export function buildWindowPackage(items: readonly WindowPackageItem[]): Buffer {
  if (!Array.isArray(items) || items.length < 1 || items.length > 16) {
    throw new RangeError('窗口复核交接件必须包含 1 到 16 个接收点记录');
  }
  const payloadParts: Buffer[] = [];
  const built: BuiltPayload = { payload: Buffer.alloc(0), records: [], cursor: 0 };
  const cases: WindowPackageCase[] = [];
  const usedCaseKeys = new Set<string>();

  items.forEach((item, index) => {
    const station = validateStation(item.station);
    const caseId = `case-${index + 1}`;

    const opened = reopenReceipt(item.receipt);
    const caseKey = `${station}/${opened.plan.edition}`;
    if (usedCaseKeys.has(caseKey)) throw new RangeError('同一窗口交接件中的接收点版号不能重复');
    usedCaseKeys.add(caseKey);
    let inspection: WindowPackageInspection | undefined;
    if (item.notes) {
      const view = resolveInspections(opened.intake, opened.plan, opened.outcome, item.notes);
      if (!view.canDisplay) {
        throw new RangeError(`所选窗口交接记录未达到展示资格：${station}`);
      }
      inspection = { digest: view.digest, canDisplay: view.canDisplay, rows: view.rows, summary: view.summary };
    }

    const caseSources: WindowPackageSourceRecord[] = [];
    const receiptRecord = appendBlob(payloadParts, built, {
      key: `${caseId}/receipt`, kind: 'receipt', fingerprint: opened.receipt,
    }, item.receipt);
    caseSources.push(receiptRecord);

    let notesRecord: WindowPackageSourceRecord | undefined;
    if (item.notes) {
      const notesDocument = Buffer.from(JSON.stringify({ notes: item.notes, digest: inspection?.digest }));
      notesRecord = appendBlob(payloadParts, built, {
        key: `${caseId}/notes`, kind: 'notes', fingerprint: sha256(notesDocument).toString('hex'),
      }, notesDocument);
      caseSources.push(notesRecord);
    }

    const sourceRecordByEnvelope = new Map<string, WindowPackageSourceRecord>();
    const sourceRawByRecordKey = new Map<string, Buffer>();
    for (const [sourceIndex, source] of opened.sources.entries()) {
      const sourceFingerprint = createHash('sha256').update(source.raw).digest('hex');
      const sheetDigest = source.raw.subarray(source.raw.length - HASH).toString('hex');
      const record = appendBlob(payloadParts, built, {
        key: `${caseId}/original-${sourceIndex + 1}`,
        kind: 'original',
        serial: source.serial,
        claimedLayer: source.claimedLayer,
        claimedEdition: source.claimedEdition,
        fingerprint: sourceFingerprint,
        sheetDigest,
      }, source.raw);
      caseSources.push(record);
      sourceRecordByEnvelope.set(`${source.claimedLayer}/${source.serial}`, record);
      sourceRawByRecordKey.set(record.key, source.raw);
    }

    const pieces: WindowPackagePieceRecord[] = opened.plan.placements.map(piece => {
      const admitted = opened.intake.selected[piece.layer];
      const sourceRecord = admitted
        ? sourceRecordByEnvelope.get(`${piece.layer}/${admitted.serial}`)
        : undefined;
      const sourceRaw = sourceRecord ? sourceRawByRecordKey.get(sourceRecord.key) : undefined;
      if (!admitted || !sourceRecord || !sourceRaw) {
        throw new RangeError('窗口索引无法关联试贴原件：' + `${piece.layer}/${piece.id}`);
      }
      const recordIndex = admitted.sheet.pieces.findIndex(row => row.id === piece.id);
      if (recordIndex < 0) throw new RangeError('窗口索引缺少部件记录位置：' + `${piece.layer}/${piece.id}`);
      const recordStart = SHEET_HEADER_BYTES + recordIndex * SHEET_RECORD_BYTES;
      const recordBytes = sourceRaw.subarray(recordStart, recordStart + SHEET_RECORD_BYTES);
      if (recordBytes.length !== SHEET_RECORD_BYTES) {
        throw new RangeError('窗口索引中的部件记录长度不符');
      }
      return {
        ...piece,
        sourceKey: sourceRecord.key,
        recordIndex,
        recordFingerprint: createHash('sha256').update(recordBytes).digest('hex'),
      };
    });

    cases.push({
      id: caseId,
      label: item.label ?? station,
      station,
      edition: opened.plan.edition,
      participant: opened.participant,
      board: opened.board,
      receiptFingerprint: opened.receipt,
      conclusion: {
        confirmed: opened.outcome.confirmed,
        fingerprint: opened.outcome.fingerprint,
        actionCount: opened.outcome.accepted.length,
      },
      ...(inspection ? { inspection } : {}),
      sources: caseSources,
      pieces,
    });
  });

  const payload = Buffer.concat(payloadParts);
  let manifest: WindowPackageManifest = {
    magic: 'WND1',
    version: WINDOW_PACKAGE_VERSION,
    payloadStart: 0,
    payloadLength: payload.length,
    cases,
  };
  let manifestBuffer = Buffer.from(JSON.stringify(manifest));
  for (let attempt = 0; attempt < 8; attempt++) {
    const nextPayloadStart = 12 + manifestBuffer.length;
    if (manifest.payloadStart === nextPayloadStart) break;
    manifest = { ...manifest, payloadStart: nextPayloadStart };
    manifestBuffer = Buffer.from(JSON.stringify(manifest));
  }
  if (manifest.payloadStart !== 12 + manifestBuffer.length) {
    throw new RangeError('窗口复核包索引位置无法稳定编码');
  }
  const header = Buffer.alloc(12);
  WINDOW_PACKAGE_MAGIC.copy(header, 0);
  header.writeUInt16LE(WINDOW_PACKAGE_VERSION, 4);
  header.writeUInt32LE(manifestBuffer.length, 6);
  header.writeUInt16LE(0, 10);
  const body = Buffer.concat([header, manifestBuffer, payload]);
  if (body.length + HASH > MAX_WINDOW_PACKAGE) throw new RangeError('窗口复核交接件超过资源预算');
  return Buffer.concat([body, sha256(body)]);
}

export function parseWindowPackageManifest(raw: Buffer): WindowPackageManifest {
  if (raw.length < 12 + HASH || !raw.subarray(0, 4).equals(WINDOW_PACKAGE_MAGIC)) {
    throw new RangeError('窗口复核包格式标识不支持');
  }
  const version = raw.readUInt16LE(4);
  const manifestLength = raw.readUInt32LE(6);
  if (version !== WINDOW_PACKAGE_VERSION || manifestLength > MAX_WINDOW_PACKAGE) {
    throw new RangeError('窗口复核包版本或索引长度不受支持');
  }
  const manifest = JSON.parse(raw.subarray(12, 12 + manifestLength).toString('utf-8')) as WindowPackageManifest;
  if (manifest.magic !== 'WND1' || manifest.version !== WINDOW_PACKAGE_VERSION
      || manifest.payloadStart !== 12 + manifestLength
      || 12 + manifestLength + manifest.payloadLength + HASH !== raw.length) {
    throw new RangeError('窗口复核包索引与载荷范围不符');
  }
  return manifest;
}

export function packagePlan(caseRecord: WindowPackageCase): Assembly {
  return {
    edition: caseRecord.edition,
    approved: caseRecord.conclusion.confirmed && caseRecord.pieces.length > 0,
    placements: caseRecord.pieces.map(({ sourceKey: _sourceKey, ...piece }) => piece),
    rejected: [],
  };
}

export type { Outcome, Tryout, Envelope };
