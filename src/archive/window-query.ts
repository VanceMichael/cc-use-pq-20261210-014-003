import { createHash } from 'node:crypto';
import { SHEET_HEADER_BYTES, SHEET_RECORD_BYTES } from '../sheet.js';
import {
  reviewWindows,
  type AffectedUpper,
  type InspectionLike,
  type RemovalRef,
  type WindowBatchSummary,
  type WindowRequest,
  type WindowReview,
  type WindowRect,
} from '../desk/window-review.js';
import { resolveInspections, type InspectionNote, type ReviewGroup } from '../desk/reinspection.js';
import {
  buildWindowPackage,
  packagePlan,
  type WindowPackageCase,
  type WindowPackageManifest,
  type WindowPackageSourceRecord,
} from './window-package.js';
import {
  BufferRandomReader,
  FileRandomReader,
  ReadMeter,
  type RandomReader,
  type ReadUsage,
} from './random-access.js';
import {
  parseReceiptAt,
  parseShowDirectory,
  prepareLegacyCase,
  readShowNotes,
  type LegacySourceEvidence,
  type PreparedLegacyCase,
} from './legacy-window.js';

export interface NormalizedWindowQuery {
  windows: WindowRequest[];
  station?: string;
  edition?: number;
  removed: RemovalRef[];
}

export type EnrichedWindow = WindowReview & {
  caseId: string;
  station: string | null;
  label?: string;
};

export interface WindowCaseEvidence {
  caseId: string;
  station: string | null;
  label: string;
  edition: number;
  participant: string;
  format: 'WND1' | 'KRC1' | 'KDX1';
  receiptFingerprint?: string;
  notesDigest?: string;
  conclusion: {
    verified: boolean;
    confirmed: boolean;
    fingerprint: string;
    actionCount?: number | undefined;
  };
  inspection?: {
    digest?: string | undefined;
    canDisplay?: boolean | undefined;
    rows?: ReviewGroup[] | undefined;
    error?: string | undefined;
  } | undefined;
  sources: Array<LegacySourceEvidence | WindowPackageSourceEvidence>;
  faults: PackageFault[];
}

export interface WindowPackageSourceEvidence {
  key: string;
  kind: WindowPackageSourceRecord['kind'];
  serial?: string | undefined;
  layer?: import('../desk/intake.js').Layer | undefined;
  edition?: number | undefined;
  fingerprint: string;
  bytes: number;
  status: 'verified' | 'damaged' | 'missing';
  sourceFingerprint?: string | undefined;
  recordIndex?: number | undefined;
  recordOffset?: number | undefined;
  recordHex?: string | undefined;
  actualFingerprint?: string | undefined;
  error?: string | undefined;
}

export interface PackageFault {
  caseId: string;
  code: 'source-damaged' | 'source-missing' | 'inspection-invalid' | 'case-unreadable';
  message: string;
  sourceKey?: string | undefined;
  layer?: import('../desk/intake.js').Layer | undefined;
  piece?: number | undefined;
}

export interface WindowPackageResponse {
  ok: true;
  format: 'WND1' | 'KRC1' | 'KDX1';
  packagePath: string | null;
  query: NormalizedWindowQuery;
  windows: EnrichedWindow[];
  summary: WindowBatchSummary;
  cases: Array<{
    caseId: string;
    station: string | null;
    label: string;
    edition: number;
    windowCount: number;
    display: number;
    blocked: number;
  }>;
  evidence: WindowCaseEvidence[];
  faults: PackageFault[];
  resources: ReadUsage;
  usage: ReadUsage;
}

function sha256(data: Buffer) {
  return createHash('sha256').update(data).digest('hex');
}

const HASH_BYTES = 32;

function readWindowRequest(value: unknown, index: number): WindowRequest {
  if (Array.isArray(value) && value.length === 4) {
    const [x, y, width, height] = value.map(Number);
    return { id: `window-${index + 1}`, x: x!, y: y!, width: width!, height: height! };
  }
  if (!value || typeof value !== 'object') throw new RangeError(`第 ${index + 1} 个窗位无效`);
  const row = value as Record<string, unknown>;
  const rect = row.window && typeof row.window === 'object' ? row.window as Record<string, unknown> : row;
  const x = Number(rect.x), y = Number(rect.y), width = Number(rect.width), height = Number(rect.height);
  if (![x, y, width, height].every(Number.isFinite)) {
    throw new RangeError(`第 ${index + 1} 个窗位坐标不是有限数字`);
  }
  return {
    ...(typeof row.id === 'string' && row.id ? { id: row.id } : { id: `window-${index + 1}` }),
    x, y, width, height,
  };
}

function readRemoval(value: unknown): RemovalRef {
  if (!value || typeof value !== 'object') throw new RangeError('撤下记录无效');
  const row = value as Record<string, unknown>;
  const layer = row.layer as RemovalRef['layer'];
  const piece = Number(row.piece);
  if (!['A', 'B', 'C'].includes(layer) || !Number.isInteger(piece) || piece < 1 || piece > 65535) {
    throw new RangeError('撤下记录的层次或部件号无效');
  }
  return {
    layer,
    piece,
    ...(typeof row.reason === 'string' ? { reason: row.reason } : {}),
    ...(typeof row.at === 'string' ? { at: row.at } : {}),
  };
}

export function normalizeWindowQuery(input: unknown, stationOverride?: string): NormalizedWindowQuery {
  let rawWindows: unknown;
  let object: Record<string, unknown> | undefined;
  if (Array.isArray(input)) {
    rawWindows = input;
  } else if (input && typeof input === 'object') {
    object = input as Record<string, unknown>;
    if (Array.isArray(object.windows)) rawWindows = object.windows;
    else if (Array.isArray(object.regions)) rawWindows = object.regions;
    else if (['x', 'y', 'width', 'height'].every(k => k in object!)) rawWindows = [object];
    else throw new RangeError('窗位清单必须是数组或包含 windows/regions 数组的对象');
  } else {
    throw new RangeError('窗位清单无效');
  }
  const windows = (rawWindows as unknown[]).map(readWindowRequest);
  if (windows.length < 1 || windows.length > 256) throw new RangeError('小窗复核区域必须在 1 到 256 项之间');
  const stationValue = object?.station ?? object?.stationId;
  const station = stationOverride ?? (typeof stationValue === 'string' ? stationValue : undefined);
  const editionValue = object?.edition ?? object?.editionNumber;
  const edition = editionValue === undefined ? undefined : Number(editionValue);
  if (edition !== undefined && (!Number.isInteger(edition) || edition < 1 || edition > 65535)) {
    throw new RangeError('窗位查询中的版号无效');
  }
  const removedValue = object?.removed ?? object?.withdrawals ?? object?.withdrawn ?? object?.revoked;
  const removed = Array.isArray(removedValue) ? removedValue.map(readRemoval) : [];
  return { windows, ...(station ? { station } : {}), ...(edition ? { edition } : {}), removed };
}

function emptySummary(): WindowBatchSummary {
  return { windows: 0, display: 0, pending: 0, blocked: 0, affectedUpper: 0, blockers: 0 };
}

function addSummary(total: WindowBatchSummary, part: WindowBatchSummary) {
  total.windows += part.windows;
  total.display += part.display;
  total.pending += part.pending;
  total.blocked += part.blocked;
  total.affectedUpper += part.affectedUpper;
  total.blockers += part.blockers;
}

function enrich(batchWindows: WindowReview[], caseId: string, station: string | null, label?: string): EnrichedWindow[] {
  return batchWindows.map(window => ({ ...window, caseId, station, ...(label ? { label } : {}) }));
}

function sourceEvidenceFromLegacy(sources: LegacySourceEvidence[]): WindowPackageSourceEvidence[] {
  return sources.map(source => ({
    key: source.key,
    kind: 'original' as const,
    ...(source.serial ? { serial: source.serial } : {}),
    ...(source.layer ? { layer: source.layer } : {}),
    ...(source.edition ? { edition: source.edition } : {}),
    fingerprint: source.fingerprint,
    bytes: source.bytes,
    status: source.status,
    ...(source.actualFingerprint ? { actualFingerprint: source.actualFingerprint } : {}),
    ...(source.error ? { error: source.error } : {}),
  }));
}

async function reviewWnd(
  reader: RandomReader,
  meter: ReadMeter,
  query: NormalizedWindowQuery,
  path: string | null,
): Promise<WindowPackageResponse> {
  const header = await reader.read(12, 0, 'header');
  if (!header.subarray(0, 4).equals(Buffer.from('WND1'))) throw new RangeError('窗口复核包格式标识不匹配');
  const manifestLength = header.readUInt32LE(6);
  const manifestRaw = await reader.read(manifestLength, 12, 'index');
  const manifest = JSON.parse(manifestRaw.toString('utf-8')) as WindowPackageManifest;
  if (manifest.magic !== 'WND1' || manifest.version !== 1
      || manifest.payloadStart !== 12 + manifestLength
      || 12 + manifestLength + manifest.payloadLength !== reader.size - 32) {
    throw new RangeError('窗口复核包索引与载荷范围不符');
  }

  const windows: EnrichedWindow[] = [];
  const evidence: WindowCaseEvidence[] = [];
  const cases: WindowPackageResponse['cases'] = [];
  const faults: PackageFault[] = [];
  const summary = emptySummary();

  for (const caseRecord of manifest.cases) {
    if (query.station && caseRecord.station !== query.station) continue;
    if (query.edition && caseRecord.edition !== query.edition) continue;

    const plan = packagePlan(caseRecord);
    const inspection = caseRecord.inspection
      ? { digest: caseRecord.inspection.digest, canDisplay: caseRecord.inspection.canDisplay, rows: caseRecord.inspection.rows }
      : undefined;
    const preliminary = reviewWindows(plan, query.windows, { inspection, removed: query.removed });
    const pieceIndex = new Map(caseRecord.pieces.map(piece => [`${piece.layer}/${piece.id}`, piece]));
    const neededPieceKeys = new Set<string>();
    for (const windowResult of preliminary.windows) {
      for (const node of windowResult.support.nodes) {
        const pieceKey = `${node.layer}/${node.id}`;
        if (pieceIndex.has(pieceKey)) neededPieceKeys.add(pieceKey);
      }
    }

    const sourceById = new Map(caseRecord.sources.map(record => [record.key, record]));
    const health = new Map<string, import('../desk/window-review.js').SourceHealth>();
    const sourceEvidence: WindowPackageSourceEvidence[] = [];
    const caseFaults: PackageFault[] = [];
    const sourceHeaderChecked = new Set<string>();

    for (const pieceKey of neededPieceKeys) {
      const piece = pieceIndex.get(pieceKey)!;
      const source = sourceById.get(piece.sourceKey);
      if (!source || source.kind !== 'original') {
        health.set(pieceKey, { status: 'missing', fingerprint: piece.origin, error: '索引中没有对应原件记录' });
        sourceEvidence.push({
          key: `${piece.sourceKey}:${pieceKey}`, kind: 'original', fingerprint: piece.origin,
          bytes: 0, status: 'missing', error: '索引中没有对应原件记录',
        });
        caseFaults.push({ caseId: caseRecord.id, code: 'source-missing', message: `缺少支撑原件 ${pieceKey}` });
        continue;
      }

      const sourceStart = manifest.payloadStart + source.offset;
      const recordPositionInSheet = SHEET_HEADER_BYTES + piece.recordIndex * SHEET_RECORD_BYTES;
      const recordAbsolute = sourceStart + recordPositionInSheet;
      try {
        if (!sourceHeaderChecked.has(source.key)) {
          const header = await reader.read(SHEET_HEADER_BYTES, sourceStart, 'original');
          if (!header.subarray(0, 4).equals(Buffer.from('SKT1'))) {
            throw new RangeError('层原件文件头标识不符');
          }
          const trailer = await reader.read(HASH_BYTES, sourceStart + source.bytes - HASH_BYTES, 'original');
          if (source.sheetDigest && trailer.toString('hex') !== source.sheetDigest) {
            throw new RangeError('层原件尾部摘要不符');
          }
          sourceHeaderChecked.add(source.key);
        }

        const record = await reader.read(SHEET_RECORD_BYTES, recordAbsolute, 'original');
        const actualRecordFingerprint = sha256(record);
        const recordOk = actualRecordFingerprint === piece.recordFingerprint;
        const status = recordOk ? 'verified' : 'damaged';
        const error = recordOk ? undefined : '部件记录摘要与索引不一致';
        health.set(pieceKey, {
          status,
          fingerprint: piece.recordFingerprint,
          serial: source.serial,
          layer: piece.layer,
          bytes: record.length,
          ...(error ? { error } : {}),
        });
        sourceEvidence.push({
          key: `${source.key}:${pieceKey}`,
          kind: 'original',
          ...(source.serial ? { serial: source.serial } : {}),
          ...(source.claimedLayer ? { layer: source.claimedLayer } : {}),
          ...(source.claimedEdition ? { edition: source.claimedEdition } : {}),
          fingerprint: piece.recordFingerprint,
          sourceFingerprint: source.fingerprint,
          bytes: record.length,
          status,
          recordIndex: piece.recordIndex,
          recordOffset: recordPositionInSheet,
          recordHex: record.toString('hex'),
          ...(recordOk ? {} : { actualFingerprint: actualRecordFingerprint }),
          ...(error ? { error } : {}),
        });
        if (!recordOk) {
          caseFaults.push({
            caseId: caseRecord.id, code: 'source-damaged',
            message: `支撑原件部件 ${pieceKey} 的记录损坏`,
            sourceKey: source.key, layer: piece.layer, piece: piece.id,
          });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        health.set(pieceKey, {
          status: 'damaged', fingerprint: piece.recordFingerprint,
          serial: source.serial, layer: piece.layer, error: message,
        });
        sourceEvidence.push({
          key: `${source.key}:${pieceKey}`, kind: 'original',
          ...(source.serial ? { serial: source.serial } : {}),
          ...(source.claimedLayer ? { layer: source.claimedLayer } : {}),
          ...(source.claimedEdition ? { edition: source.claimedEdition } : {}),
          fingerprint: piece.recordFingerprint, sourceFingerprint: source.fingerprint,
          bytes: 0, status: 'damaged', recordIndex: piece.recordIndex,
          recordOffset: recordPositionInSheet, error: message,
        });
        caseFaults.push({
          caseId: caseRecord.id, code: 'source-damaged', message,
          sourceKey: source.key, layer: piece.layer, piece: piece.id,
        });
      }
    }

    const batch = reviewWindows(plan, query.windows, {
      inspection, removed: query.removed, sourceHealth: health,
    });
    windows.push(...enrich(batch.windows, caseRecord.id, caseRecord.station, caseRecord.label));
    addSummary(summary, batch.summary);
    faults.push(...caseFaults);
    evidence.push({
      caseId: caseRecord.id,
      station: caseRecord.station,
      label: caseRecord.label,
      edition: caseRecord.edition,
      participant: caseRecord.participant,
      format: 'WND1',
      receiptFingerprint: caseRecord.receiptFingerprint,
      conclusion: {
        verified: caseRecord.conclusion.confirmed,
        confirmed: caseRecord.conclusion.confirmed,
        fingerprint: caseRecord.conclusion.fingerprint,
        actionCount: caseRecord.conclusion.actionCount,
      },
      ...(caseRecord.inspection ? {
        inspection: {
          digest: caseRecord.inspection.digest,
          canDisplay: caseRecord.inspection.canDisplay,
          rows: caseRecord.inspection.rows,
        },
      } : {}),
      sources: sourceEvidence,
      faults: caseFaults,
    });
    cases.push({
      caseId: caseRecord.id, station: caseRecord.station, label: caseRecord.label,
      edition: caseRecord.edition, windowCount: batch.summary.windows,
      display: batch.summary.display, blocked: batch.summary.blocked,
    });
  }

  const usage = meter.toJSON();
  return {
    ok: true, format: 'WND1', packagePath: path, query, windows, summary, cases, evidence, faults,
    resources: usage, usage,
  };
}

function inspectionFromNotes(
  prepared: PreparedLegacyCase,
  notes: InspectionNote[] | undefined,
  expectedDigest?: string,
): { inspection: InspectionLike; error?: string } | undefined {
  if (!notes) return undefined;
  try {
    const view = resolveInspections(prepared.intake, prepared.plan, prepared.outcome, notes);
    const error = expectedDigest && view.digest !== expectedDigest
      ? '回读复检结论与交接件摘要不符'
      : undefined;
    return { inspection: { digest: view.digest, canDisplay: view.canDisplay, rows: view.rows }, ...(error ? { error } : {}) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { inspection: { canDisplay: false, rows: [] }, error: message };
  }
}

async function reviewKrc(
  reader: RandomReader,
  meter: ReadMeter,
  query: NormalizedWindowQuery,
  path: string | null,
  notes?: InspectionNote[],
): Promise<WindowPackageResponse> {
  const parsed = await parseReceiptAt(reader);
  if (query.edition && parsed.meta.board.edition !== query.edition) {
    throw new RangeError('窗位查询版号与凭据不一致');
  }
  const prepared = await prepareLegacyCase(reader, parsed);
  const inspected = inspectionFromNotes(prepared, notes);
  const batch = reviewWindows(prepared.plan, query.windows, {
    inspection: inspected?.inspection,
    outcome: prepared.outcome,
    removed: query.removed,
    sourceHealth: prepared.sourceHealth,
  });
  const caseId = 'receipt';
  const windows = enrich(batch.windows, caseId, null, 'current-receipt');
  const faults: PackageFault[] = prepared.sources.filter(s => s.status !== 'verified').map(source => ({
    caseId,
    code: source.status === 'damaged' ? 'source-damaged' : 'source-missing',
    message: source.error || `原件 ${source.serial} 不可用`,
    sourceKey: source.key,
    layer: source.layer,
  }));
  if (inspected?.error) faults.push({ caseId, code: 'inspection-invalid', message: inspected.error });
  const usage = meter.toJSON();
  return {
    ok: true, format: 'KRC1', packagePath: path, query, windows, summary: batch.summary,
    cases: [{ caseId, station: null, label: 'current-receipt', edition: prepared.plan.edition,
      windowCount: batch.summary.windows, display: batch.summary.display, blocked: batch.summary.blocked }],
    evidence: [{
      caseId, station: null, label: 'current-receipt', edition: prepared.plan.edition,
      participant: prepared.participant, format: 'KRC1',
      conclusion: {
        verified: prepared.conclusionVerified,
        confirmed: prepared.outcome.confirmed,
        fingerprint: prepared.conclusionFingerprint,
        actionCount: prepared.outcome.accepted.length,
      },
      ...(inspected?.inspection ? { inspection: inspected.inspection } : {}),
      sources: sourceEvidenceFromLegacy(prepared.sources),
      faults,
    }],
    faults, resources: usage, usage,
  };
}

async function reviewKdx(
  reader: RandomReader,
  meter: ReadMeter,
  query: NormalizedWindowQuery,
  path: string | null,
): Promise<WindowPackageResponse> {
  const rows = await parseShowDirectory(reader);
  const windows: EnrichedWindow[] = [];
  const evidence: WindowCaseEvidence[] = [];
  const cases: WindowPackageResponse['cases'] = [];
  const faults: PackageFault[] = [];
  const summary = emptySummary();

  for (const row of rows) {
    if (query.station && row.station !== query.station) continue;
    const parsed = await parseReceiptAt(reader, row.receiptOffset, row.receiptLength);
    if (query.edition && parsed.meta.board.edition !== query.edition) continue;
    const caseId = `station-${row.station}-${parsed.meta.board.edition}`;
    let notes: InspectionNote[] = [];
    let notesDigest: string | undefined;
    let notesError: string | undefined;
    try {
      const saved = await readShowNotes(reader, row);
      notes = saved.notes;
      notesDigest = saved.digest;
    } catch (error) {
      notesError = error instanceof Error ? error.message : String(error);
      faults.push({ caseId, code: 'inspection-invalid', message: notesError });
    }

    const prepared = await prepareLegacyCase(reader, parsed);
    const inspected = notesError ? undefined : inspectionFromNotes(prepared, notes, notesDigest);
    if (inspected?.error) faults.push({ caseId, code: 'inspection-invalid', message: inspected.error });

    const batch = reviewWindows(prepared.plan, query.windows, {
      inspection: inspected?.inspection,
      outcome: prepared.outcome,
      removed: query.removed,
      sourceHealth: prepared.sourceHealth,
    });
    windows.push(...enrich(batch.windows, caseId, row.station, row.station));
    addSummary(summary, batch.summary);

    const caseFaults: PackageFault[] = prepared.sources.filter(s => s.status !== 'verified').map(source => ({
      caseId,
      code: source.status === 'damaged' ? 'source-damaged' : 'source-missing',
      message: source.error || `原件 ${source.serial} 不可用`,
      sourceKey: source.key,
      layer: source.layer,
    }));
    if (inspected?.error) caseFaults.push({ caseId, code: 'inspection-invalid', message: inspected.error });
    faults.push(...caseFaults);
    evidence.push({
      caseId, station: row.station, label: row.station, edition: prepared.plan.edition,
      participant: prepared.participant, format: 'KDX1',
      receiptFingerprint: row.receiptDigest,
      ...(notesDigest ? { notesDigest } : {}),
      conclusion: {
        verified: prepared.conclusionVerified,
        confirmed: prepared.outcome.confirmed,
        fingerprint: prepared.conclusionFingerprint,
        actionCount: prepared.outcome.accepted.length,
      },
      ...(inspected?.inspection ? { inspection: inspected.inspection } : {}),
      sources: sourceEvidenceFromLegacy(prepared.sources),
      faults: caseFaults,
    });
    cases.push({
      caseId, station: row.station, label: row.station, edition: prepared.plan.edition,
      windowCount: batch.summary.windows, display: batch.summary.display, blocked: batch.summary.blocked,
    });
  }

  const usage = meter.toJSON();
  return {
    ok: true, format: 'KDX1', packagePath: path, query, windows, summary, cases, evidence, faults,
    resources: usage, usage,
  };
}

export async function reviewWindowPackageReader(
  reader: RandomReader,
  meter: ReadMeter,
  query: NormalizedWindowQuery,
  path: string | null = null,
  notes?: InspectionNote[],
): Promise<WindowPackageResponse> {
  const magic = (await reader.read(4, 0, 'header')).toString('latin1');
  if (magic === 'WND1') return reviewWnd(reader, meter, query, path);
  if (magic === 'KRC1') return reviewKrc(reader, meter, query, path, notes);
  if (magic === 'KDX1') return reviewKdx(reader, meter, query, path);
  throw new RangeError('不支持的窗口复核交接包格式');
}

export async function reviewWindowPackageFile(
  path: string,
  queryInput: unknown,
  notes?: InspectionNote[],
): Promise<WindowPackageResponse> {
  const query = normalizeWindowQuery(queryInput);
  const meter = new ReadMeter();
  const reader = await FileRandomReader.open(path, meter);
  try {
    return await reviewWindowPackageReader(reader, meter, query, path, notes);
  } finally {
    await reader.close();
  }
}

export async function reviewWindowPackageBuffer(
  raw: Buffer,
  queryInput: unknown,
  notes?: InspectionNote[],
): Promise<WindowPackageResponse> {
  const query = normalizeWindowQuery(queryInput);
  const meter = new ReadMeter();
  const reader = new BufferRandomReader(raw, meter);
  try {
    return await reviewWindowPackageReader(reader, meter, query, null, notes);
  } finally {
    await reader.close();
  }
}

export { buildWindowPackage };
export type { WindowRect, AffectedUpper };
export const windowReviewPackageFile = reviewWindowPackageFile;
export const reviewWindowArchive = reviewWindowPackageFile;
export const windowReviewPackageBuffer = reviewWindowPackageBuffer;
