import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packSheet } from '../src/sheet.js';
import { acceptDeliveries } from '../src/desk/intake.js';
import { assemblyPlan, type Board } from '../src/desk/assembly.js';
import { issueReceipt } from '../src/archive/kit-receipt.js';
import { buildWindowPackage, parseWindowPackageManifest } from '../src/archive/window-package.js';
import { reviewWindowPackageBuffer, reviewWindowPackageFile } from '../src/archive/window-query.js';
import type { InspectionNote } from '../src/desk/reinspection.js';
import type { Tryout } from '../src/desk/trials.js';
import { SHEET_HEADER_BYTES, SHEET_RECORD_BYTES } from '../src/sheet.js';

const mainJs = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'main.js');
const node = process.execPath;

const WINDOWS = [
  { id: 'window-1', x: 120, y: 120, width: 24, height: 24 },
  { id: 'window-2', x: 420, y: 180, width: 32, height: 20 },
  { id: 'window-3', x: 760, y: 520, width: 28, height: 28 },
  { id: 'window-4', x: 1180, y: 860, width: 20, height: 36 },
] as const;

type Mode = 'uniform' | 'dense';

interface KitOptions {
  edition: number;
  mode: Mode;
  scale: number;
  replaceFirstOutside?: boolean;
}

interface Kit {
  board: Board;
  receipt: Buffer;
  notes: InspectionNote[];
}

function makeKit({ edition, mode, scale, replaceFirstOutside = false }: KitOptions): Kit {
  const heroA = WINDOWS.map((window, index) => {
    const n = index + 1;
    let piece = {
      id: 100 + n,
      x: window.x + window.width + 20,
      y: window.y + window.height + 20,
      width: 48,
      height: 48,
      under: 0,
    };
    if (replaceFirstOutside && n === 1) {
      piece = { ...piece, x: 150, y: 150, width: 40, height: 40 };
    }
    return piece;
  });
  const heroB = WINDOWS.map((window, index) => ({
    id: 200 + index + 1,
    x: window.x - 40,
    y: window.y - 40,
    width: 120,
    height: 120,
    under: 100 + index + 1,
  }));
  const heroC = WINDOWS.map((window, index) => ({
    id: 300 + index + 1,
    x: window.x - 20,
    y: window.y - 20,
    width: 64,
    height: 64,
    under: 200 + index + 1,
  }));

  const heroCount = WINDOWS.length;
  const fillerCount = (heroCount + 8) * scale - heroCount;
  const fillerA = [];
  const fillerB = [];
  const fillerC = [];
  for (let i = 0; i < fillerCount; i++) {
    const column = i % 12;
    const row = Math.floor(i / 12);
    if (mode === 'uniform') {
      const ax = 20 + column * 100;
      const ay = 990 + row * 100;
      const a = { id: 1001 + i, x: ax, y: ay, width: 70, height: 70, under: 0 };
      const b = { id: 2001 + i, x: ax - 5, y: ay - 5, width: 80, height: 80, under: a.id };
      const c = { id: 3001 + i, x: ax + 4, y: ay + 4, width: 62, height: 62, under: b.id };
      fillerA.push(a); fillerB.push(b); fillerC.push(c);
    } else {
      const ax = 16 + column * 96;
      const ay = 990 + row * 92;
      const a = { id: 1001 + i, x: ax, y: ay, width: 84, height: 84, under: 0 };
      const b = { id: 2001 + i, x: ax - 3, y: ay - 3, width: 90, height: 90, under: a.id };
      const c = { id: 3001 + i, x: ax + 2, y: ay + 2, width: 80, height: 80, under: b.id };
      fillerA.push(a); fillerB.push(b); fillerC.push(c);
    }
  }

  const allA = [...heroA, ...fillerA].sort((a, b) => a.id - b.id);
  const allB = [...heroB, ...fillerB].sort((a, b) => a.id - b.id);
  const allC = [...heroC, ...fillerC].sort((a, b) => a.id - b.id);
  const board: Board = {
    edition,
    width: 2048,
    height: 2048,
    required: {
      A: allA.map(p => p.id),
      B: allB.map(p => p.id),
      C: allC.map(p => p.id),
    },
  };
  const inputs = [
    { serial: 'kit-a', claimedLayer: 'A' as const, claimedEdition: edition, raw: packSheet({ edition, layer: 'A', pieces: allA }) },
    { serial: 'kit-b', claimedLayer: 'B' as const, claimedEdition: edition, raw: packSheet({ edition, layer: 'B', pieces: allB }) },
    { serial: 'kit-c', claimedLayer: 'C' as const, claimedEdition: edition, raw: packSheet({ edition, layer: 'C', pieces: allC }) },
  ];

  const plan = assemblyPlan(acceptDeliveries(inputs, edition), board);
  assert.equal(plan.approved, true, `生成的${mode}套件必须可拼装：${JSON.stringify(plan.rejected)}`);
  const actions: Tryout[] = [];
  for (const piece of plan.placements) {
    const common = { participant: 'trial-staff', layer: piece.layer, piece: piece.id, fingerprint: piece.origin };
    actions.push({ ...common, kind: 'place', index: actions.length + 1 });
    actions.push({ ...common, kind: 'review', index: actions.length + 1 });
  }
  const receipt = issueReceipt(board, inputs, 'trial-staff', actions);
  const notes: InspectionNote[] = actions
    .filter(action => action.kind === 'review')
    .map(action => ({
      id: `independent-${action.index}`,
      piece: action.piece,
      layer: action.layer,
      lotFingerprint: action.fingerprint,
      inspector: 'independent-staff',
      observation: 'accept',
      comment: '',
      checkedIndex: action.index,
    }));
  return { board, receipt, notes };
}

function packageBuffer(kits: Array<{ station: string; kit: Kit }>) {
  return buildWindowPackage(kits.map(({ station, kit }) => ({ station, receipt: kit.receipt, notes: kit.notes })));
}

function assertHeroReview(result: Awaited<ReturnType<typeof reviewWindowPackageFile>>, caseId: string, expectedEdition: number) {
  assert.equal(result.format, 'WND1');
  const windows = result.windows.filter(w => w.caseId === caseId);
  assert.equal(windows.length, WINDOWS.length);
  for (let i = 0; i < WINDOWS.length; i++) {
    const window = windows[i]!;
    const spec = WINDOWS[i]!;
    assert.deepEqual(window.window, { x: spec.x, y: spec.y, width: spec.width, height: spec.height });
    assert.equal(window.edition, expectedEdition);
    assert.equal(window.coverage.visible[0]?.layer, 'C');
    assert.equal(window.coverage.visible[0]?.id, 300 + i + 1);
    assert.equal(window.coverage.bare, 0);
    assert.equal(window.support.canDisplay, true, JSON.stringify(window.support.blockers));
    assert.deepEqual(window.support.chains[0]?.nodes.map(node => [node.layer, node.id]), [
      ['C', 300 + i + 1], ['B', 200 + i + 1], ['A', 100 + i + 1],
    ]);
    const bottom = window.support.chains[0]!.nodes.at(-1)!;
    assert.equal(bottom.inWindow, false, '窗外底件也必须进入支撑依据');
    assert.equal(bottom.intersectsWindow, false);
  }
  assert.equal(result.faults.filter(f => f.caseId === caseId).length, 0);
}

async function main() {
  const directory = await mkdtemp(join(tmpdir(), 'window-acceptance-'));
  try {
    const windowsPath = join(directory, 'windows.json');
    await writeFile(windowsPath, JSON.stringify({ windows: WINDOWS }));
    const resourceRows: Array<{ mode: Mode; scale: number; originalBytesRead: number; packageBytes: number }> = [];

    for (const mode of ['uniform', 'dense'] as const) {
      const baseEdition = mode === 'uniform' ? 31 : 41;
      const tenEdition = mode === 'uniform' ? 32 : 42;
      const baseKit = makeKit({ edition: baseEdition, mode, scale: 1 });
      const tenKit = makeKit({ edition: tenEdition, mode, scale: 10 });
      const basePath = join(directory, `${mode}-base.wkr`);
      const tenPath = join(directory, `${mode}-tenx.wkr`);
      await writeFile(basePath, packageBuffer([{ station: 'north', kit: baseKit }]));
      await writeFile(tenPath, packageBuffer([{ station: 'north', kit: tenKit }]));

      const baseResult = await reviewWindowPackageFile(basePath, { windows: WINDOWS });
      const tenResult = await reviewWindowPackageFile(tenPath, { windows: WINDOWS });
      assertHeroReview(baseResult, 'case-1', baseEdition);
      assertHeroReview(tenResult, 'case-1', tenEdition);
      assert.equal(baseResult.resources.originalBytesRead, tenResult.resources.originalBytesRead);
      assert.ok(tenResult.resources.originalBytesRead < 1024);
      const baseSize = (await import('node:fs/promises')).stat(basePath).then(s => s.size);
      const tenSize = (await import('node:fs/promises')).stat(tenPath).then(s => s.size);
      resourceRows.push({ mode, scale: 1, originalBytesRead: baseResult.resources.originalBytesRead, packageBytes: await baseSize });
      resourceRows.push({ mode, scale: 10, originalBytesRead: tenResult.resources.originalBytesRead, packageBytes: await tenSize });

      const cliOutput = execFileSync(node, [mainJs, 'window-review', tenPath, windowsPath], {
        encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
      });
      const cliResult = JSON.parse(cliOutput) as Awaited<ReturnType<typeof reviewWindowPackageFile>>;
      assert.equal(cliResult.format, 'WND1');
      assert.equal(cliResult.resources.originalBytesRead, tenResult.resources.originalBytesRead);
      assert.equal(cliResult.summary.blocked, 0);
    }

    // Same window positions, two retained editions in one indexed handoff.
    const oldEditionKit = makeKit({ edition: 41, mode: 'dense', scale: 1 });
    const newEditionKit = makeKit({ edition: 43, mode: 'dense', scale: 1 });
    const twoEditionPath = join(directory, 'two-editions.wkr');
    await writeFile(twoEditionPath, packageBuffer([
      { station: 'gallery', kit: oldEditionKit },
      { station: 'gallery', kit: newEditionKit },
    ]));
    const twoEdition = await reviewWindowPackageFile(twoEditionPath, { windows: WINDOWS });
    assert.equal(twoEdition.windows.length, 8);
    assertHeroReview(twoEdition, 'case-1', 41);
    assertHeroReview(twoEdition, 'case-2', 43);

    // Replace only the outside-window A support for the first window.
    const beforeKit = makeKit({ edition: 61, mode: 'dense', scale: 1 });
    const afterKit = makeKit({ edition: 61, mode: 'dense', scale: 1, replaceFirstOutside: true });
    const beforePath = join(directory, 'replace-before.wkr');
    const afterPath = join(directory, 'replace-after.wkr');
    await writeFile(beforePath, packageBuffer([{ station: 'desk', kit: beforeKit }]));
    await writeFile(afterPath, packageBuffer([{ station: 'desk', kit: afterKit }]));
    const before = await reviewWindowPackageFile(beforePath, WINDOWS);
    const after = await reviewWindowPackageFile(afterPath, WINDOWS);
    const beforeW1 = before.windows.find(w => w.id === 'window-1')!;
    const afterW1 = after.windows.find(w => w.id === 'window-1')!;
    assert.deepEqual(beforeW1.coverage.visible.map(x => [x.layer, x.id, x.area]),
      afterW1.coverage.visible.map(x => [x.layer, x.id, x.area]));
    const beforeSupport = beforeW1.support.chains[0]!.nodes.at(-1)!;
    const afterSupport = afterW1.support.chains[0]!.nodes.at(-1)!;
    assert.equal(beforeSupport.id, 101);
    assert.equal(afterSupport.id, 101);
    assert.notEqual(beforeSupport.origin, afterSupport.origin);
    assert.notDeepEqual(beforeSupport.geometry, afterSupport.geometry);
    assert.equal(afterW1.support.canDisplay, true);

    // Corrupt one relevant outside support record in the same handoff package.
    const damageKit = makeKit({ edition: 71, mode: 'dense', scale: 10 });
    const damagePackage = packageBuffer([{ station: 'damage', kit: damageKit }]);
    const manifest = parseWindowPackageManifest(damagePackage);
    const damageCase = manifest.cases[0]!;
    const damagedPiece = damageCase.pieces.find(p => p.layer === 'A' && p.id === 101)!;
    const damageSource = damageCase.sources.find(s => s.key === damagedPiece.sourceKey)!;
    const damageOffset = manifest.payloadStart + damageSource.offset
      + SHEET_HEADER_BYTES + damagedPiece.recordIndex * SHEET_RECORD_BYTES + 2;
    const corrupted = Buffer.from(damagePackage);
    corrupted[damageOffset] = (corrupted[damageOffset] ?? 0) ^ 0x01;
    const damagedResult = await reviewWindowPackageBuffer(corrupted, WINDOWS);
    const damagedW1 = damagedResult.windows.find(w => w.id === 'window-1')!;
    const healthyW2 = damagedResult.windows.find(w => w.id === 'window-2')!;
    assert.equal(damagedW1.support.decision, 'blocked');
    assert.deepEqual(damagedW1.support.affectedUpper.map(x => [x.layer, x.id]), [['C', 301], ['B', 201]]);
    assert.ok(damagedW1.support.blockers.some(b => b.code === 'support-damaged' && b.piece === 101));
    assert.equal(healthyW2.support.canDisplay, true);
    assert.equal(damagedResult.summary.blocked, 1);
    assert.equal(damagedResult.faults.length, 1);

    // The ordinary sealed show handoff still opens with trial originals and conclusions.
    const showOld = makeKit({ edition: 81, mode: 'uniform', scale: 1 });
    const showNew = makeKit({ edition: 82, mode: 'uniform', scale: 1 });
    const oldReceiptPath = join(directory, 'show-old.krc');
    const newReceiptPath = join(directory, 'show-new.krc');
    const oldNotesPath = join(directory, 'show-old.notes.json');
    const newNotesPath = join(directory, 'show-new.notes.json');
    await writeFile(oldReceiptPath, showOld.receipt);
    await writeFile(newReceiptPath, showNew.receipt);
    await writeFile(oldNotesPath, JSON.stringify(showOld.notes));
    await writeFile(newNotesPath, JSON.stringify(showNew.notes));
    const showListPath = join(directory, 'show-list.json');
    const handoffPath = join(directory, 'handoff.kdx');
    await writeFile(showListPath, JSON.stringify([
      { station: 'school', receipt: oldReceiptPath, notes: oldNotesPath },
      { station: 'school', receipt: newReceiptPath, notes: newNotesPath },
    ]));
    execFileSync(node, [mainJs, 'send-show', showListPath, handoffPath], { encoding: 'utf8' });
    const handoffOutput = execFileSync(node, [mainJs, 'window-review', handoffPath, windowsPath], {
      encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
    });
    const handoffReview = JSON.parse(handoffOutput) as Awaited<ReturnType<typeof reviewWindowPackageFile>>;
    assert.equal(handoffReview.format, 'KDX1');
    assert.equal(handoffReview.windows.length, 8);
    assert.equal(handoffReview.evidence.length, 2);
    assert.ok(handoffReview.evidence.every(e => e.conclusion.verified && e.inspection?.canDisplay));
    assert.ok(handoffReview.evidence.some(e => e.sources.some(s => s.fingerprint.length === 64)));

    console.log(JSON.stringify({
      status: 'ok',
      windows: WINDOWS.length,
      resourceRows,
      damagedIsolation: { blockedWindow: 'window-1', otherWindows: WINDOWS.length - 1 },
      handoffCases: handoffReview.evidence.length,
    }, null, 2));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
