import { describe, expect, it } from 'vitest';
import {
  computeFileDiffPreview,
  detectFileShrink,
  formatUnifiedDiff,
} from '../diffPreview';
import {
  appendAtMarkerOrEnd,
  applySequentialPatches,
  parseMultiPatchContent,
} from '../multiPatch';
import type { PlannedFileOperation } from '../types';

describe('CBP Bridge v2 — diffPreview', () => {
  it('flags CRITICAL shrink when REPLACE drops 50%+ of a file', () => {
    const big = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n');
    const small = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
    const warning = detectFileShrink(big, small, 'REPLACE');
    expect(warning.severity).toBe('CRITICAL');
    expect(warning.dropPercent).toBe(70);
  });

  it('does not flag shrink on PATCH growth', () => {
    const prev = 'const a = 1;\nconst b = 2;';
    const next = 'const a = 1;\nconst b = 2;\nconst c = 3;';
    const warning = detectFileShrink(prev, next, 'PATCH');
    expect(warning.severity).toBe('NONE');
  });

  it('computes accurate added/removed line counts and unified diff', () => {
    const op: PlannedFileOperation = {
      bundleId: 'b1',
      projectId: 'p1',
      path: 'js/world.js',
      operation: 'PATCH',
      exists: true,
      previousHash: 'aaa',
      newHash: 'bbb',
      expectedResult: 'Patch',
      status: 'READY',
      canPrepare: true,
      warnings: [],
      previousContent: 'a\nb\nc\nd',
      preparedContent: 'a\nB_FIXED\nc\nd\ne',
    };
    const preview = computeFileDiffPreview(op);
    expect(preview.addedLines).toBe(2);
    expect(preview.removedLines).toBe(1);
    expect(preview.netLineDelta).toBe(1);
    const unified = formatUnifiedDiff(preview);
    expect(unified).toContain('-b');
    expect(unified).toContain('+B_FIXED');
    expect(unified).toContain('+e');
  });
});

describe('CBP Bridge v2 — multiPatch & marker append', () => {
  it('applies multiple sequential patches atomically', () => {
    const src = 'const x = 1;\nconst y = 2;\nconst z = 3;\n';
    const raw = [
      '<<<CBP_MATCH_START>>>',
      'const x = 1;',
      '<<<CBP_MATCH_END>>>',
      '<<<CBP_REPLACE_START>>>',
      'const x = 10;',
      '<<<CBP_REPLACE_END>>>',
      '<<<CBP_MATCH_START>>>',
      'const z = 3;',
      '<<<CBP_MATCH_END>>>',
      '<<<CBP_REPLACE_START>>>',
      'const z = 30;',
      '<<<CBP_REPLACE_END>>>',
    ].join('\n');
    const segs = parseMultiPatchContent(raw);
    expect(segs).toHaveLength(2);
    const res = applySequentialPatches(src, segs, 'test.js');
    expect(res.ok).toBe(true);
    expect(res.appliedCount).toBe(2);
    expect(res.content).toContain('const x = 10;');
    expect(res.content).toContain('const z = 30;');
  });

  it('rolls back untouched content if second patch fails', () => {
    const src = 'const x = 1;\nconst y = 2;\n';
    const res = applySequentialPatches(
      src,
      [
        { match: 'const x = 1;', replace: 'const x = 99;' },
        { match: 'MISSING_LINE', replace: 'NOPE' },
      ],
      'test.js'
    );
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('PATCH_TARGET_NOT_FOUND');
    expect(res.content).toBe(src);
  });

  it('inserts code before /* __CBP_INSERT__ */ marker and keeps the marker', () => {
    const src = 'function init() {\n  /* __CBP_INSERT__ */\n}\n';
    const out = appendAtMarkerOrEnd(src, '  addBeard();');
    expect(out.usedMarker).toBe(true);
    expect(out.content).toContain('  addBeard();\n/* __CBP_INSERT__ */');
  });
});
