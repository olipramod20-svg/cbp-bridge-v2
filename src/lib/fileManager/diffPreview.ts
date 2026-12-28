import type { ChangePlan, PlannedFileOperation } from './types';

export type DiffLineKind = 'context' | 'add' | 'remove';

export interface DiffLine {
  kind: DiffLineKind;
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

export type ShrinkSeverity = 'NONE' | 'WARN' | 'CRITICAL';

export interface ShrinkWarning {
  severity: ShrinkSeverity;
  previousLines: number;
  nextLines: number;
  removedLines: number;
  dropPercent: number;
  message: string;
}

export interface FileDiffPreview {
  path: string;
  operation: PlannedFileOperation['operation'];
  status: PlannedFileOperation['status'];
  addedLines: number;
  removedLines: number;
  unchangedLines: number;
  previousLineCount: number;
  nextLineCount: number;
  netLineDelta: number;
  truncated: boolean;
  hunks: DiffHunk[];
  shrinkWarning: ShrinkWarning;
  warnings: string[];
}

export interface PlanDiffSummary {
  totalFiles: number;
  totalAddedLines: number;
  totalRemovedLines: number;
  netLineDelta: number;
  shrinkWarningCount: number;
  criticalShrinkCount: number;
  files: FileDiffPreview[];
}

export interface ComputeDiffOptions {
  /** Number of unchanged context lines around each change hunk. */
  contextLines?: number;
  /** Maximum lines to diff via LCS before switching to fast line-map fallback. */
  maxLcsLines?: number;
  /** Maximum visible diff lines retained per file preview (keeps Android smooth). */
  maxPreviewLines?: number;
}

const DEFAULT_CONTEXT = 3;
const DEFAULT_MAX_LCS_LINES = 600;
const DEFAULT_MAX_PREVIEW_LINES = 240;

export function splitNormalizedLines(content: string | undefined): string[] {
  if (!content) return [];
  return content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
}

export function countLines(content: string | undefined): number {
  if (!content) return 0;
  return splitNormalizedLines(content).length;
}

/**
 * Computes a warning whenever a REPLACE operation significantly shrinks an
 * existing file (prevents accidental loss of detailed code during quick fixes).
 */
export function detectFileShrink(
  previousContent: string | undefined,
  nextContent: string | undefined,
  operation: PlannedFileOperation['operation']
): ShrinkWarning {
  const prevLines = countLines(previousContent);
  const nextLines = countLines(nextContent);
  const removedLines = Math.max(0, prevLines - nextLines);

  if (operation === 'DELETE') {
    return {
      severity: prevLines >= 100 ? 'WARN' : 'NONE',
      previousLines: prevLines,
      nextLines: 0,
      removedLines: prevLines,
      dropPercent: prevLines > 0 ? 100 : 0,
      message:
        prevLines >= 100
          ? `DELETE will remove ${prevLines} lines from this file.`
          : '',
    };
  }

  if (operation !== 'REPLACE' || prevLines < 20 || nextLines >= prevLines) {
    return {
      severity: 'NONE',
      previousLines: prevLines,
      nextLines,
      removedLines: 0,
      dropPercent: 0,
      message: '',
    };
  }

  const dropPercent = Math.round(((prevLines - nextLines) / prevLines) * 100);
  if (dropPercent >= 50) {
    return {
      severity: 'CRITICAL',
      previousLines: prevLines,
      nextLines,
      removedLines,
      dropPercent,
      message: `CRITICAL SHRINK: REPLACE removes ${dropPercent}% (${prevLines} → ${nextLines} lines, -${removedLines}). Use PATCH instead unless you intended to rewrite this entire file.`,
    };
  }
  if (dropPercent >= 30) {
    return {
      severity: 'WARN',
      previousLines: prevLines,
      nextLines,
      removedLines,
      dropPercent,
      message: `Shrink warning: REPLACE removes ${dropPercent}% (${prevLines} → ${nextLines} lines, -${removedLines}). Double-check before approving.`,
    };
  }

  return {
    severity: 'NONE',
    previousLines: prevLines,
    nextLines,
    removedLines,
    dropPercent,
    message: '',
  };
}

/**
 * Standard dynamic-programming LCS line diff for small/medium files.
 */
function buildLcsOps(oldLines: string[], newLines: string[]): DiffLine[] {
  const m = oldLines.length;
  const n = newLines.length;

  // Trim shared prefix and suffix to keep matrix small and fast.
  let prefix = 0;
  while (prefix < m && prefix < n && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < m - prefix &&
    suffix < n - prefix &&
    oldLines[m - 1 - suffix] === newLines[n - 1 - suffix]
  ) {
    suffix++;
  }

  const result: DiffLine[] = [];
  for (let i = 0; i < prefix; i++) {
    result.push({
      kind: 'context',
      oldLine: i + 1,
      newLine: i + 1,
      text: oldLines[i] ?? '',
    });
  }

  const midOld = oldLines.slice(prefix, m - suffix);
  const midNew = newLines.slice(prefix, n - suffix);
  const mm = midOld.length;
  const nn = midNew.length;

  if (mm === 0) {
    for (let j = 0; j < nn; j++) {
      result.push({
        kind: 'add',
        oldLine: null,
        newLine: prefix + j + 1,
        text: midNew[j] ?? '',
      });
    }
  } else if (nn === 0) {
    for (let i = 0; i < mm; i++) {
      result.push({
        kind: 'remove',
        oldLine: prefix + i + 1,
        newLine: null,
        text: midOld[i] ?? '',
      });
    }
  } else {
    const dp: Int32Array[] = [];
    for (let i = 0; i <= mm; i++) {
      dp.push(new Int32Array(nn + 1));
    }
    for (let i = mm - 1; i >= 0; i--) {
      for (let j = nn - 1; j >= 0; j--) {
        if (midOld[i] === midNew[j]) {
          dp[i]![j] = dp[i + 1]![j + 1]! + 1;
        } else {
          dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < mm && j < nn) {
      if (midOld[i] === midNew[j]) {
        result.push({
          kind: 'context',
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
          text: midOld[i] ?? '',
        });
        i++;
        j++;
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        result.push({
          kind: 'remove',
          oldLine: prefix + i + 1,
          newLine: null,
          text: midOld[i] ?? '',
        });
        i++;
      } else {
        result.push({
          kind: 'add',
          oldLine: null,
          newLine: prefix + j + 1,
          text: midNew[j] ?? '',
        });
        j++;
      }
    }
    while (i < mm) {
      result.push({
        kind: 'remove',
        oldLine: prefix + i + 1,
        newLine: null,
        text: midOld[i] ?? '',
      });
      i++;
    }
    while (j < nn) {
      result.push({
        kind: 'add',
        oldLine: null,
        newLine: prefix + j + 1,
        text: midNew[j] ?? '',
      });
      j++;
    }
  }

  for (let s = 0; s < suffix; s++) {
    const oi = m - suffix + s;
    const ni = n - suffix + s;
    result.push({
      kind: 'context',
      oldLine: oi + 1,
      newLine: ni + 1,
      text: oldLines[oi] ?? '',
    });
  }

  return result;
}

/**
 * Fast fallback diff for very large files (1,000+ lines) so Android stays smooth.
 */
function buildFastDiffOps(oldLines: string[], newLines: string[]): DiffLine[] {
  const m = oldLines.length;
  const n = newLines.length;
  let prefix = 0;
  while (prefix < m && prefix < n && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < m - prefix &&
    suffix < n - prefix &&
    oldLines[m - 1 - suffix] === newLines[n - 1 - suffix]
  ) {
    suffix++;
  }

  const ops: DiffLine[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ kind: 'context', oldLine: i + 1, newLine: i + 1, text: oldLines[i] ?? '' });
  }
  for (let i = prefix; i < m - suffix; i++) {
    ops.push({ kind: 'remove', oldLine: i + 1, newLine: null, text: oldLines[i] ?? '' });
  }
  for (let j = prefix; j < n - suffix; j++) {
    ops.push({ kind: 'add', oldLine: null, newLine: j + 1, text: newLines[j] ?? '' });
  }
  for (let s = 0; s < suffix; s++) {
    const oi = m - suffix + s;
    const ni = n - suffix + s;
    ops.push({ kind: 'context', oldLine: oi + 1, newLine: ni + 1, text: oldLines[oi] ?? '' });
  }
  return ops;
}

function groupIntoHunks(
  allOps: DiffLine[],
  contextLines: number,
  maxPreviewLines: number
): { hunks: DiffHunk[]; truncated: boolean } {
  const changeIndices: number[] = [];
  for (let i = 0; i < allOps.length; i++) {
    if (allOps[i]!.kind !== 'context') changeIndices.push(i);
  }
  if (changeIndices.length === 0) return { hunks: [], truncated: false };

  const ranges: Array<[number, number]> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(allOps.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const hunks: DiffHunk[] = [];
  let emitted = 0;
  let truncated = false;

  for (const [start, end] of ranges) {
    if (emitted >= maxPreviewLines) {
      truncated = true;
      break;
    }
    const slice = allOps.slice(start, end + 1);
    const remaining = maxPreviewLines - emitted;
    const clipped = slice.length > remaining ? slice.slice(0, remaining) : slice;
    if (slice.length > remaining) truncated = true;

    const firstOld = clipped.find((l) => l.oldLine !== null)?.oldLine ?? 1;
    const firstNew = clipped.find((l) => l.newLine !== null)?.newLine ?? 1;
    const oldCount = clipped.filter((l) => l.kind !== 'add').length;
    const newCount = clipped.filter((l) => l.kind !== 'remove').length;

    hunks.push({
      oldStart: firstOld,
      oldCount,
      newStart: firstNew,
      newCount,
      lines: clipped,
    });
    emitted += clipped.length;
  }

  return { hunks, truncated };
}

export function computeFileDiffPreview(
  op: PlannedFileOperation,
  options: ComputeDiffOptions = {}
): FileDiffPreview {
  const contextLines = options.contextLines ?? DEFAULT_CONTEXT;
  const maxLcsLines = options.maxLcsLines ?? DEFAULT_MAX_LCS_LINES;
  const maxPreviewLines = options.maxPreviewLines ?? DEFAULT_MAX_PREVIEW_LINES;

  const oldContent = op.previousContent ?? '';
  const newContent =
    op.operation === 'DELETE'
      ? ''
      : op.preparedContent !== undefined
      ? op.preparedContent
      : oldContent;

  const oldLines = op.exists ? splitNormalizedLines(oldContent) : [];
  const newLines = op.operation === 'DELETE' ? [] : splitNormalizedLines(newContent);

  const useLcs =
    Math.abs(oldLines.length - newLines.length) <= maxLcsLines &&
    oldLines.length <= maxLcsLines * 2 &&
    newLines.length <= maxLcsLines * 2;

  const allOps = useLcs ? buildLcsOps(oldLines, newLines) : buildFastDiffOps(oldLines, newLines);

  let addedLines = 0;
  let removedLines = 0;
  let unchangedLines = 0;
  for (const line of allOps) {
    if (line.kind === 'add') addedLines++;
    else if (line.kind === 'remove') removedLines++;
    else unchangedLines++;
  }

  const { hunks, truncated } = groupIntoHunks(allOps, contextLines, maxPreviewLines);
  const shrinkWarning = detectFileShrink(oldContent, newContent, op.operation);

  return {
    path: op.path,
    operation: op.operation,
    status: op.status,
    addedLines,
    removedLines,
    unchangedLines,
    previousLineCount: oldLines.length,
    nextLineCount: newLines.length,
    netLineDelta: newLines.length - oldLines.length,
    truncated,
    hunks,
    shrinkWarning,
    warnings: [...op.warnings],
  };
}

export function summarizeChangePlanDiffs(
  plan: ChangePlan,
  options: ComputeDiffOptions = {}
): PlanDiffSummary {
  const files = plan.operations.map((op) => computeFileDiffPreview(op, options));
  let totalAddedLines = 0;
  let totalRemovedLines = 0;
  let shrinkWarningCount = 0;
  let criticalShrinkCount = 0;

  for (const f of files) {
    totalAddedLines += f.addedLines;
    totalRemovedLines += f.removedLines;
    if (f.shrinkWarning.severity === 'WARN') shrinkWarningCount++;
    if (f.shrinkWarning.severity === 'CRITICAL') {
      shrinkWarningCount++;
      criticalShrinkCount++;
    }
  }

  return {
    totalFiles: files.length,
    totalAddedLines,
    totalRemovedLines,
    netLineDelta: totalAddedLines - totalRemovedLines,
    shrinkWarningCount,
    criticalShrinkCount,
    files,
  };
}

export function formatUnifiedDiff(preview: FileDiffPreview): string {
  const lines: string[] = [
    `--- a/${preview.path}`,
    `+++ b/${preview.path}`,
  ];
  for (const hunk of preview.hunks) {
    lines.push(
      `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`
    );
    for (const line of hunk.lines) {
      const prefix = line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' ';
      lines.push(`${prefix}${line.text}`);
    }
  }
  if (preview.truncated) {
    lines.push('... (diff preview truncated for smooth mobile display)');
  }
  return lines.join('\n');
}
