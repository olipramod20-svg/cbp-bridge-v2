export interface PatchSegment {
  match: string;
  replace: string;
}

export interface MultiPatchResult {
  ok: boolean;
  content: string;
  appliedCount: number;
  errorCode?: 'PATCH_TARGET_NOT_FOUND' | 'PATCH_TARGET_AMBIGUOUS' | 'INVALID_PATCH_FORMAT';
  errorMessage?: string;
  failedIndex?: number;
}

export const CBP_INSERT_MARKER = '/* __CBP_INSERT__ */';

function countOccurrences(source: string, target: string): number {
  if (!target) return 0;
  let count = 0;
  let offset = 0;
  while (offset <= source.length) {
    const idx = source.indexOf(target, offset);
    if (idx === -1) break;
    count++;
    offset = idx + Math.max(1, target.length);
  }
  return count;
}

/**
 * Parses one or more sequential <<<CBP_MATCH_START>>> ... <<<CBP_REPLACE_END>>>
 * blocks inside a single PATCH operation.
 */
export function parseMultiPatchContent(raw: string): PatchSegment[] {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const pattern =
    /<<<CBP_MATCH_START>>>\n?([\s\S]*?)\n?<<<CBP_MATCH_END>>>\s*<<<CBP_REPLACE_START>>>\n?([\s\S]*?)\n?<<<CBP_REPLACE_END>>>/g;
  const segments: PatchSegment[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(normalized)) !== null) {
    segments.push({
      match: match[1] ?? '',
      replace: match[2] ?? '',
    });
  }
  return segments;
}

/**
 * Applies multiple exact patches sequentially. Atomic: if patch #2 fails,
 * returns the original untouched content along with exact error metadata.
 */
export function applySequentialPatches(
  source: string,
  segments: ReadonlyArray<PatchSegment>,
  filePath: string
): MultiPatchResult {
  if (!segments.length) {
    return {
      ok: false,
      content: source,
      appliedCount: 0,
      errorCode: 'INVALID_PATCH_FORMAT',
      errorMessage: `No valid PATCH match/replace segments found for "${filePath}".`,
    };
  }

  let working = source;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (!seg.match) {
      return {
        ok: false,
        content: source,
        appliedCount: 0,
        failedIndex: i,
        errorCode: 'INVALID_PATCH_FORMAT',
        errorMessage: `PATCH segment #${i + 1} for "${filePath}" has an empty MATCH block.`,
      };
    }

    const hits = countOccurrences(working, seg.match);
    if (hits === 0) {
      return {
        ok: false,
        content: source,
        appliedCount: 0,
        failedIndex: i,
        errorCode: 'PATCH_TARGET_NOT_FOUND',
        errorMessage: `PATCH segment #${i + 1} target not found in "${filePath}". Make sure the MATCH block matches the existing file verbatim.`,
      };
    }
    if (hits > 1) {
      return {
        ok: false,
        content: source,
        appliedCount: 0,
        failedIndex: i,
        errorCode: 'PATCH_TARGET_AMBIGUOUS',
        errorMessage: `PATCH segment #${i + 1} matched ${hits} times in "${filePath}". Include 2–3 surrounding lines so the match is unique.`,
      };
    }

    const pos = working.indexOf(seg.match);
    working =
      working.slice(0, pos) +
      seg.replace +
      working.slice(pos + seg.match.length);
  }

  return {
    ok: true,
    content: working,
    appliedCount: segments.length,
  };
}

/**
 * Inserts new code cleanly before the hook marker (if present) while preserving
 * the marker for future APPEND pushes; otherwise appends at EOF with a newline.
 */
export function appendAtMarkerOrEnd(
  source: string,
  addition: string,
  marker: string = CBP_INSERT_MARKER
): { content: string; usedMarker: boolean } {
  const cleanAddition = addition.replace(/\r\n/g, '\n');
  const idx = source.indexOf(marker);
  if (idx !== -1) {
    const before = source.slice(0, idx);
    const after = source.slice(idx);
    const sep = before.endsWith('\n') || before.length === 0 ? '' : '\n';
    return {
      content: `${before}${sep}${cleanAddition}\n${after}`,
      usedMarker: true,
    };
  }
  const sep = source.endsWith('\n') || source.length === 0 ? '' : '\n';
  return {
    content: `${source}${sep}${cleanAddition}`,
    usedMarker: false,
  };
}
