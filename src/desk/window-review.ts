import { overlaps, type Assembly, type Placement, type Rejection } from './assembly.js';
import { LAYERS, type Layer } from './intake.js';
import { surveySurface, type SurveySurface } from './surface.js';
import type { ReviewGroup } from './reinspection.js';
import type { Outcome } from './trials.js';

export interface WindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowRequest extends WindowRect {
  id?: string;
}

export type NodeState =
  | 'ready'
  | 'pending'
  | 'held'
  | 'removed'
  | 'damaged'
  | 'missing'
  | 'invalid';

export type BlockerCode =
  | 'support-missing'
  | 'support-disjoint'
  | 'support-removed'
  | 'support-damaged'
  | 'source-missing'
  | 'inspection-held'
  | 'inspection-pending'
  | 'review-unavailable'
  | 'cycle'
  | 'unknown-visible-piece';

export interface SourceHealth {
  status: 'verified' | 'damaged' | 'missing';
  fingerprint: string;
  serial?: string | undefined;
  layer?: Layer | undefined;
  bytes?: number | undefined;
  actualFingerprint?: string | undefined;
  error?: string | undefined;
}

export interface RemovalRef {
  layer: Layer;
  piece: number;
  reason?: string | undefined;
  at?: string | undefined;
}

export interface InspectionLike {
  canDisplay?: boolean | undefined;
  digest?: string | undefined;
  rows?: ReviewGroup[] | undefined;
}

export interface SupportNode {
  layer: Layer;
  id: number;
  role: 'visible' | 'support';
  state: NodeState;
  inWindow: boolean;
  intersectsWindow: boolean;
  windowClip: WindowRect | null;
  geometry: WindowRect;
  under: number;
  origin: string;
  sourceFingerprint?: string | undefined;
  inspection?: {
    status: ReviewGroup['status'];
    inspectionId: string | null;
    problems: string[];
  } | null | undefined;
  removal?: RemovalRef | null | undefined;
  source?: SourceHealth | null | undefined;
  reasons: string[];
}

export interface SupportBlocker {
  code: BlockerCode;
  layer: Layer;
  piece: number;
  message: string;
  owner?: { layer: Layer; id: number } | undefined;
  sourceFingerprint?: string | undefined;
  affected: Array<{ layer: Layer; id: number; depth: number }>;
}

export interface SupportChain {
  root: { layer: Layer; id: number; origin: string };
  nodes: SupportNode[];
  valid: boolean;
  blockerCodes: BlockerCode[];
}

export interface AffectedUpper {
  layer: Layer;
  id: number;
  reasons: BlockerCode[];
  blockers: Array<{ layer: Layer; id: number; code: BlockerCode }>;
}

export interface WindowSupport {
  decision: 'display' | 'pending' | 'blocked';
  canDisplay: boolean;
  basis: 'approved-plan' | 'trial-confirmed' | 'inspected' | 'unverified';
  chains: SupportChain[];
  nodes: SupportNode[];
  blockers: SupportBlocker[];
  affectedUpper: AffectedUpper[];
  removed: RemovalRef[];
}

export interface WindowEvidenceSource {
  layer: Layer;
  id: number;
  origin: string;
  fingerprint: string;
  state: NodeState;
  inWindow: boolean;
  serial?: string | undefined;
  error?: string | undefined;
}

export interface WindowEvidence {
  edition: number;
  basis: WindowSupport['basis'];
  conclusion: { confirmed: boolean; fingerprint: string } | null;
  inspectionDigest: string | null;
  sources: WindowEvidenceSource[];
}

export interface WindowReview {
  id: string | null;
  edition: number;
  window: WindowRect;
  coverage: SurveySurface;
  support: WindowSupport;
  evidence: WindowEvidence;
}

export interface WindowBatchSummary {
  windows: number;
  display: number;
  pending: number;
  blocked: number;
  affectedUpper: number;
  blockers: number;
}

export interface WindowBatch {
  edition: number;
  windows: WindowReview[];
  summary: WindowBatchSummary;
}

export interface WindowReviewOptions {
  id?: string | undefined;
  inspection?: InspectionLike | undefined;
  outcome?: Outcome | undefined;
  removed?: readonly RemovalRef[] | undefined;
  sourceHealth?: ReadonlyMap<string, SourceHealth> | Record<string, SourceHealth> | undefined;
}

const key = (layer: Layer, id: number) => `${layer}/${id}`;

function sourceHealthMap(
  sourceHealth: WindowReviewOptions['sourceHealth'],
): Map<string, SourceHealth> {
  if (!sourceHealth) return new Map();
  return sourceHealth instanceof Map ? new Map(sourceHealth) : new Map(Object.entries(sourceHealth));
}

function intersects(a: WindowRect, b: WindowRect) {
  return a.x < b.x + b.width && b.x < a.x + a.width
    && a.y < b.y + b.height && b.y < a.y + a.height;
}

function clipToWindow(piece: Placement, window: WindowRect): WindowRect | null {
  const x = Math.max(piece.x, window.x);
  const y = Math.max(piece.y, window.y);
  const right = Math.min(piece.x + piece.width, window.x + window.width);
  const bottom = Math.min(piece.y + piece.height, window.y + window.height);
  return x < right && y < bottom ? { x, y, width: right - x, height: bottom - y } : null;
}

function inspectionMap(inspection: InspectionLike | undefined) {
  return new Map((inspection?.rows ?? []).map(row => [key(row.layer, row.piece), row]));
}

function removalMap(removed: readonly RemovalRef[] | undefined) {
  return new Map((removed ?? []).map(row => [key(row.layer, row.piece), row]));
}

function nodeStateAndReasons(
  piece: Placement,
  role: SupportNode['role'],
  window: WindowRect,
  inspections: Map<string, ReviewGroup>,
  removals: Map<string, RemovalRef>,
  health: Map<string, SourceHealth>,
  outcome: Outcome | undefined,
) {
  const reasons: string[] = [];
  let state: NodeState = 'ready';
  const inspectionRow = inspections.get(key(piece.layer, piece.id));
  const removal = removals.get(key(piece.layer, piece.id)) ?? null;
  const source = health.get(piece.origin) ?? health.get(key(piece.layer, piece.id)) ?? null;

  if (removal) {
    state = 'removed';
    reasons.push(removal.reason || '该部件已从当前展示状态撤下');
  }
  if (source?.status === 'damaged') {
    state = 'damaged';
    reasons.push(source.error || '支撑原件摘要或格式校验失败');
  } else if (source?.status === 'missing') {
    state = 'missing';
    reasons.push('支撑原件缺失');
  }
  if (inspectionRow) {
    if (inspectionRow.status === 'held') {
      if (state === 'ready') state = 'held';
      reasons.push(...inspectionRow.problems);
    } else if (inspectionRow.status === 'unvisited') {
      if (state === 'ready') state = 'pending';
      reasons.push(...inspectionRow.problems);
    }
  } else if (outcome && !outcome.confirmed && state === 'ready') {
    state = 'pending';
    reasons.push('本轮试贴尚未全部确认');
  }

  const clip = clipToWindow(piece, window);
  const node: SupportNode = {
    layer: piece.layer,
    id: piece.id,
    role,
    state,
    inWindow: clip !== null,
    intersectsWindow: intersects(piece, window),
    windowClip: clip,
    geometry: { x: piece.x, y: piece.y, width: piece.width, height: piece.height },
    under: piece.under,
    origin: piece.origin,
    sourceFingerprint: piece.origin,
    inspection: inspectionRow
      ? {
          status: inspectionRow.status,
          inspectionId: inspectionRow.inspection,
          problems: [...inspectionRow.problems],
        }
      : null,
    removal,
    source,
    reasons,
  };
  return node;
}

function reverseChildren(plan: Assembly) {
  const children = new Map<string, Placement[]>();
  for (const piece of plan.placements) {
    if (piece.layer === 'A' || !piece.under) continue;
    const previousLayer = LAYERS[LAYERS.indexOf(piece.layer) - 1]!;
    const parentKey = key(previousLayer, piece.under);
    const list = children.get(parentKey) ?? [];
    list.push(piece);
    children.set(parentKey, list);
  }
  return children;
}

function descendantsOf(
  startKey: string,
  children: Map<string, Placement[]>,
): Array<{ layer: Layer; id: number; depth: number }> {
  const found: Array<{ layer: Layer; id: number; depth: number }> = [];
  const seen = new Set<string>();
  const queue: Array<{ nodeKey: string; layer: Layer; id: number; depth: number }> = [];
  const [startLayer, startIdText] = startKey.split('/');
  queue.push({ nodeKey: startKey, layer: startLayer as Layer, id: Number(startIdText), depth: 0 });
  while (queue.length) {
    const current = queue.shift()!;
    for (const child of children.get(current.nodeKey) ?? []) {
      const childKey = key(child.layer, child.id);
      if (seen.has(childKey)) continue;
      seen.add(childKey);
      found.push({ layer: child.layer, id: child.id, depth: current.depth + 1 });
      queue.push({ nodeKey: childKey, layer: child.layer, id: child.id, depth: current.depth + 1 });
    }
  }
  return found.sort((a, b) => LAYERS.indexOf(b.layer) - LAYERS.indexOf(a.layer) || b.depth - a.depth || a.id - b.id);
}

function rejectionBlockers(plan: Assembly, window: WindowRect): SupportBlocker[] {
  return plan.rejected
    .filter((row: Rejection) => row.reason === 'support-missing' || row.reason === 'support-disjoint'
      || row.reason === 'wrong-support' || row.reason === 'base-has-support')
    .map(row => {
      const code: BlockerCode = row.reason === 'support-disjoint' ? 'support-disjoint'
        : row.reason === 'wrong-support' || row.reason === 'base-has-support' ? 'support-missing'
          : 'support-missing';
      return {
        code,
        layer: row.layer,
        piece: row.id,
        message: `部件 ${row.layer}/${row.id} 的支撑校验未通过：${row.reason}${row.other ? `（关联 ${row.other}）` : ''}`,
        owner: row.other ? { layer: LAYERS[Math.max(0, LAYERS.indexOf(row.layer) - 1)]!, id: row.other } : undefined,
        affected: [{ layer: row.layer, id: row.id, depth: 0 }],
      };
    })
    .filter(blocker => blocker.affected.some(a => intersects(
      // Rejection does not carry geometry; keep global assembly defects out of a
      // narrow result unless the request explicitly covers the whole board.
      window,
      { x: 0, y: 0, width: 2048, height: 2048 },
    )));
}

/**
 * Review one small window. Coverage is the geometric top-surface answer; the
 * support graph is an independent evidence chain which may leave the window
 * through `under` references and replacement support pieces.
 */
export function reviewWindow(plan: Assembly, window: WindowRect, options: WindowReviewOptions = {}): WindowReview {
  const coverage = surveySurface(plan, window);
  const inspections = inspectionMap(options.inspection);
  const removals = removalMap(options.removed);
  const health = sourceHealthMap(options.sourceHealth);
  const children = reverseChildren(plan);
  const allNodes = new Map<string, SupportNode>();
  const blockers: SupportBlocker[] = [];
  const chains: SupportChain[] = [];

  const addBlocker = (
    code: BlockerCode,
    layer: Layer,
    piece: number,
    message: string,
    owner?: { layer: Layer; id: number },
    sourceFingerprint?: string,
  ) => {
    const nodeKey = key(layer, piece);
    const affected = descendantsOf(nodeKey, children);
    if (!affected.some(a => a.layer === layer && a.id === piece)) {
      affected.unshift({ layer, id: piece, depth: 0 });
    }
    blockers.push({ code, layer, piece, message, owner, sourceFingerprint, affected });
  };

  for (const visible of coverage.visible) {
    const root = plan.placements.find(p => p.layer === visible.layer && p.id === visible.id);
    if (!root) {
      addBlocker('unknown-visible-piece', visible.layer, visible.id,
        `覆盖结果中的 ${visible.layer}/${visible.id} 不在当前拼装记录中`);
      continue;
    }
    const chainNodes: SupportNode[] = [];
    const codes = new Set<BlockerCode>();
    const visited = new Set<string>();
    let current: Placement | undefined = root;
    let role: SupportNode['role'] = 'visible';

    while (current) {
      const nodeKey = key(current.layer, current.id);
      if (visited.has(nodeKey)) {
        addBlocker('cycle', current.layer, current.id, `支撑链在 ${nodeKey} 形成环`);
        codes.add('cycle');
        break;
      }
      visited.add(nodeKey);

      const node = nodeStateAndReasons(current, role, window, inspections, removals, health, options.outcome);
      chainNodes.push(node);
      allNodes.set(nodeKey, node);
      role = 'support';

      if (node.state === 'removed') {
        codes.add('support-removed');
        addBlocker('support-removed', current.layer, current.id,
          `${nodeKey} 已撤下，不能继续支撑上方部件`, undefined, current.origin);
      } else if (node.state === 'damaged') {
        codes.add('support-damaged');
        addBlocker('support-damaged', current.layer, current.id,
          `${nodeKey} 的支撑原件损坏：${node.reasons.join('；')}`, undefined, current.origin);
      } else if (node.state === 'missing') {
        codes.add('source-missing');
        addBlocker('source-missing', current.layer, current.id,
          `${nodeKey} 的支撑原件未读取到`, undefined, current.origin);
      } else if (node.state === 'held') {
        codes.add('inspection-held');
        addBlocker('inspection-held', current.layer, current.id,
          `${nodeKey} 被独立复检扣留：${node.reasons.join('；')}`, undefined, current.origin);
      } else if (node.state === 'pending') {
        codes.add('inspection-pending');
        addBlocker('inspection-pending', current.layer, current.id,
          `${nodeKey} 尚缺有效独立复检或试贴结论`, undefined, current.origin);
      }

      if (current.layer === 'A' || current.under === 0) break;
      const parentLayer: Layer = LAYERS[LAYERS.indexOf(current.layer) - 1]!;
      const parent: Placement | undefined = plan.placements.find(p => p.layer === parentLayer && p.id === current!.under);
      const ownerRef: { layer: Layer; id: number } = { layer: parentLayer, id: current.under };
      if (!parent) {
        codes.add('support-missing');
        addBlocker('support-missing', parentLayer, current.under,
          `${key(current.layer, current.id)} 的下层支撑 ${key(parentLayer, current.under)} 不存在或未获准`,
          ownerRef);
        chainNodes.push({
          layer: parentLayer,
          id: current.under,
          role: 'support',
          state: 'missing',
          inWindow: false,
          intersectsWindow: false,
          windowClip: null,
          geometry: { x: 0, y: 0, width: 0, height: 0 },
          under: 0,
          origin: '',
          sourceFingerprint: undefined,
          inspection: null,
          removal: removals.get(key(parentLayer, current.under)) ?? null,
          source: null,
          reasons: ['支撑部件不在当前有效拼装中'],
        });
        break;
      }
      if (!overlaps(current, parent)) {
        codes.add('support-disjoint');
        addBlocker('support-disjoint', parent.layer, parent.id,
          `支撑 ${key(parent.layer, parent.id)} 与上层 ${key(current.layer, current.id)} 没有相交区域`,
          { layer: current.layer, id: current.id }, parent.origin);
      }
      current = parent;
    }

    chains.push({
      root: { layer: root.layer, id: root.id, origin: root.origin },
      nodes: chainNodes,
      valid: codes.size === 0,
      blockerCodes: [...codes],
    });
  }

  // Assembly-level defects are useful when a narrow request is answered from
  // a partially recoverable record; they are merged without duplicating chain
  // blockers already discovered through the visible roots.
  for (const blocker of rejectionBlockers(plan, window)) {
    const exists = blockers.some(b => b.code === blocker.code && b.layer === blocker.layer && b.piece === blocker.piece);
    if (!exists) blockers.push(blocker);
  }

  const uniqueBlockers = [...new Map(blockers.map(b => [`${b.code}/${b.layer}/${b.piece}`, b])).values()]
    .sort((a, b) => a.layer.localeCompare(b.layer, 'en') || a.piece - b.piece || a.code.localeCompare(b.code));

  const affectedMap = new Map<string, AffectedUpper>();
  for (const blocker of uniqueBlockers) {
    for (const item of blocker.affected) {
      const k = key(item.layer, item.id);
      const row = affectedMap.get(k) ?? { layer: item.layer, id: item.id, reasons: [], blockers: [] };
      if (!row.reasons.includes(blocker.code)) row.reasons.push(blocker.code);
      if (!row.blockers.some(b => b.layer === blocker.layer && b.id === blocker.piece && b.code === blocker.code)) {
        row.blockers.push({ layer: blocker.layer, id: blocker.piece, code: blocker.code });
      }
      affectedMap.set(k, row);
    }
  }
  const affectedUpper = [...affectedMap.values()]
    .filter(row => LAYERS.indexOf(row.layer) > 0 || row.reasons.some(code =>
      code === 'unknown-visible-piece' || code === 'inspection-held' || code === 'inspection-pending'))
    .sort((a, b) => LAYERS.indexOf(b.layer) - LAYERS.indexOf(a.layer) || a.id - b.id);

  const hasError = uniqueBlockers.some(b => b.code !== 'inspection-pending' && b.code !== 'review-unavailable');
  const hasPending = uniqueBlockers.some(b => b.code === 'inspection-pending' || b.code === 'review-unavailable')
    || [...allNodes.values()].some(n => n.state === 'pending');
  const decision: WindowSupport['decision'] = hasError ? 'blocked' : hasPending ? 'pending' : 'display';
  const basis: WindowSupport['basis'] = options.inspection
    ? 'inspected'
    : options.outcome?.confirmed
      ? 'trial-confirmed'
      : plan.approved ? 'approved-plan' : 'unverified';

  const nodes = [...allNodes.values()].sort(
    (a, b) => LAYERS.indexOf(a.layer) - LAYERS.indexOf(b.layer) || a.id - b.id,
  );
  const support: WindowSupport = {
    decision,
    canDisplay: decision === 'display',
    basis,
    chains,
    nodes,
    blockers: uniqueBlockers,
    affectedUpper,
    removed: [...removals.values()].sort((a, b) => a.layer.localeCompare(b.layer, 'en') || a.piece - b.piece),
  };
  const evidence: WindowEvidence = {
    edition: plan.edition,
    basis,
    conclusion: options.outcome
      ? { confirmed: options.outcome.confirmed, fingerprint: options.outcome.fingerprint }
      : null,
    inspectionDigest: options.inspection?.digest ?? null,
    sources: nodes.map(node => ({
      layer: node.layer,
      id: node.id,
      origin: node.origin,
      fingerprint: node.sourceFingerprint ?? node.origin,
      state: node.state,
      inWindow: node.inWindow,
      ...(node.source?.serial ? { serial: node.source.serial } : {}),
      ...(node.reasons.length ? { error: node.reasons.join('；') } : {}),
    })),
  };

  return {
    id: options.id ?? null,
    edition: plan.edition,
    window,
    coverage,
    support,
    evidence,
  };
}

export function reviewWindows(
  plan: Assembly,
  windows: readonly WindowRequest[],
  options: Omit<WindowReviewOptions, 'id'> = {},
): WindowBatch {
  if (!Array.isArray(windows) || windows.length < 1 || windows.length > 256) {
    throw new RangeError('小窗复核区域必须在 1 到 256 项之间');
  }
  const reviewed = windows.map((item, index) => {
    const { id, ...rect } = item;
    return reviewWindow(plan, rect, { ...options, id: id ?? `window-${index + 1}` });
  });
  const summary: WindowBatchSummary = {
    windows: reviewed.length,
    display: reviewed.filter(r => r.support.decision === 'display').length,
    pending: reviewed.filter(r => r.support.decision === 'pending').length,
    blocked: reviewed.filter(r => r.support.decision === 'blocked').length,
    affectedUpper: new Set(reviewed.flatMap(r => r.support.affectedUpper.map(x => `${x.layer}/${x.id}`))).size,
    blockers: reviewed.flatMap(r => r.support.blockers).length,
  };
  return { edition: plan.edition, windows: reviewed, summary };
}

export const windowReview = reviewWindow;
export const reviewWindowBatch = reviewWindows;
export const windowReviewBatch = reviewWindows;
