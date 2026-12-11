import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assemblyPlan } from '../src/desk/assembly.js';
import { acceptDeliveries } from '../src/desk/intake.js';
import { reviewWindow } from '../src/desk/window-review.js';
import { issueReceipt } from '../src/archive/kit-receipt.js';
import { exportShow } from '../src/archive/show-copy.js';
import { buildWindowPackage, parseWindowPackageManifest } from '../src/archive/window-package.js';
import { reviewWindowPackageBuffer, reviewWindowPackageFile, type WindowPackageResponse } from '../src/archive/window-query.js';
import { dispatch } from '../src/main.js';
import { board, logFor, materials } from './material.js';
import type { InspectionNote } from '../src/desk/reinspection.js';

const window = { x: 18, y: 9, width: 3, height: 2 };

function notebook(actions: ReturnType<typeof logFor>): InspectionNote[] {
  return actions.flatMap(row => row.kind === 'review' ? [{
    id: 'check-' + row.index,
    piece: row.piece,
    layer: row.layer,
    lotFingerprint: row.fingerprint,
    inspector: 'staff-2',
    observation: 'accept' as const,
    comment: '',
    checkedIndex: row.index,
  }] : []);
}

test('小窗复核同时给出可见覆盖和可离开窗口的完整支撑链', () => {
  const inputs = materials();
  const plan = assemblyPlan(acceptDeliveries(inputs, board.edition), board);
  const review = reviewWindow(plan, window);

  assert.equal(review.coverage.visible[0]?.layer, 'C');
  assert.equal(review.coverage.visible[0]?.id, 21);
  assert.equal(review.coverage.visible[0]?.area, 6);
  assert.deepEqual(review.support.chains[0]?.nodes.map(node => [node.layer, node.id, node.inWindow]), [
    ['C', 21, true],
    ['B', 11, true],
    ['A', 1, false],
  ]);
  assert.equal(review.support.canDisplay, true);
  assert.equal(review.support.decision, 'display');
  assert.equal(review.support.basis, 'approved-plan');
});

test('已撤下的窗外下层不能继续支撑窗内上层', () => {
  const plan = assemblyPlan(acceptDeliveries(materials(), board.edition), board);
  const result = reviewWindow(plan, window, {
    removed: [{ layer: 'A', piece: 1, reason: '展台撤下' }],
  });

  assert.equal(result.support.decision, 'blocked');
  assert.equal(result.support.canDisplay, false);
  assert.ok(result.support.blockers.some(b => b.code === 'support-removed' && b.layer === 'A' && b.piece === 1));
  assert.deepEqual(result.support.affectedUpper.map(row => [row.layer, row.id]), [
    ['C', 21], ['B', 11],
  ]);
});

test('损坏的支撑记录只阻断依赖它的窗位，其他窗位继续可查', async () => {
  const inputs = materials();
  const actions = logFor(inputs);
  const notes = notebook(actions);
  const receipt = issueReceipt(board, inputs, 'tester', actions);
  const pkg = buildWindowPackage([{ station: 'north', receipt, notes }]);
  const manifest = parseWindowPackageManifest(pkg);
  const caseRecord = manifest.cases[0]!;
  const damagedPiece = caseRecord.pieces.find(p => p.layer === 'A' && p.id === 1)!;
  const source = caseRecord.sources.find(s => s.key === damagedPiece.sourceKey)!;
  const offset = manifest.payloadStart + source.offset
    + 11 + damagedPiece.recordIndex * 14 + 2;
  const corrupted = Buffer.from(pkg);
  corrupted[offset] = (corrupted[offset] ?? 0) ^ 1;

  const result = await reviewWindowPackageBuffer(corrupted, {
    windows: [window, { id: 'base-a2', x: 20, y: 2, width: 2, height: 3 }],
  });
  const first = result.windows.find(w => w.id === 'window-1')!;
  const second = result.windows.find(w => w.id === 'base-a2')!;

  assert.equal(first.support.decision, 'blocked');
  assert.deepEqual(first.support.affectedUpper.map(row => [row.layer, row.id]), [
    ['C', 21], ['B', 11],
  ]);
  assert.equal(second.support.canDisplay, true);
  assert.equal(result.summary.blocked, 1);
  assert.equal(result.faults.length, 1);
  assert.equal(result.faults[0]?.piece, 1);
});

test('索引包冷启动只读取相关部件记录和层头尾，资源不随无关材料增长', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'window-test-'));
  try {
    const inputs = materials();
    const actions = logFor(inputs);
    const notes = notebook(actions);
    const receipt = issueReceipt(board, inputs, 'tester', actions);
    const pkg = buildWindowPackage([{ station: 'north', receipt, notes }]);
    const pkgPath = join(directory, 'window.wkr');
    const windowsPath = join(directory, 'windows.json');
    await writeFile(pkgPath, pkg);
    await writeFile(windowsPath, JSON.stringify([window]));

    const direct = await reviewWindowPackageFile(pkgPath, [window]);
    assert.equal(direct.format, 'WND1');
    assert.equal(direct.windows[0]?.support.canDisplay, true);
    // Three 14-byte piece records + one 11-byte header and 32-byte digest per layer.
    assert.equal(direct.resources.originalBytesRead, 3 * 14 + 3 * (11 + 32));
    assert.equal(direct.evidence[0]?.inspection?.canDisplay, true);
    assert.equal(direct.evidence[0]?.sources.length, 3);

    const dispatched = await dispatch('window-review', [pkgPath, windowsPath]) as WindowPackageResponse;
    assert.equal(dispatched.format, 'WND1');
    assert.equal(dispatched.resources.originalBytesRead, direct.resources.originalBytesRead);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('旧展台交接包可按新小窗接口复算，保留当年结论和原件证据', async () => {
  const inputs = materials();
  const actions = logFor(inputs);
  const notes = notebook(actions);
  const receipt = issueReceipt(board, inputs, 'tester', actions);
  const handoff = exportShow([{ station: 'school', receipt, notes }]);
  const result = await reviewWindowPackageBuffer(handoff, [window]);

  assert.equal(result.format, 'KDX1');
  assert.equal(result.windows.length, 1);
  assert.equal(result.windows[0]?.support.canDisplay, true);
  assert.equal(result.evidence[0]?.conclusion.verified, true);
  assert.equal(result.evidence[0]?.inspection?.canDisplay, true);
  assert.ok(result.evidence[0]?.sources.some(source => source.serial === 'base'));
  assert.ok(result.evidence[0]?.sources.some(source => source.fingerprint.length === 64));
});
