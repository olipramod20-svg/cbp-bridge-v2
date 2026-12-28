import { useMemo, useState } from 'react';
import type { ChangePlan } from '../lib/fileManager';
import {
  formatUnifiedDiff,
  summarizeChangePlanDiffs,
} from '../lib/fileManager/diffPreview';
import { copyTextToClipboard } from '../lib/clipboard';

export interface DiffPreviewPanelProps {
  plan: ChangePlan;
}

export function DiffPreviewPanel({ plan }: DiffPreviewPanelProps) {
  const summary = useMemo(() => summarizeChangePlanDiffs(plan), [plan]);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [copiedPath, setCopiedPath] = useState<string | null>(null);

  function toggleFile(path: string) {
    setExpanded((prev) => ({ ...prev, [path]: !prev[path] }));
  }

  async function handleCopyDiff(path: string, diffText: string) {
    const ok = await copyTextToClipboard(diffText);
    if (ok) {
      setCopiedPath(path);
      window.setTimeout(() => setCopiedPath(null), 1800);
    }
  }

  return (
    <section className="cbp-v2-diff-card" aria-label="Line Diff Preview">
      <div className="cbp-v2-diff-header">
        <div>
          <h3 className="cbp-v2-diff-title">v2 Line Diff Preview</h3>
          <p className="cbp-v2-diff-subtitle">
            {summary.totalFiles} file{summary.totalFiles === 1 ? '' : 's'} ·{' '}
            <span className="cbp-v2-stat-add">+{summary.totalAddedLines}</span>{' '}
            <span className="cbp-v2-stat-rem">-{summary.totalRemovedLines}</span>{' '}
            <span className="cbp-v2-stat-net">
              (net {summary.netLineDelta >= 0 ? '+' : ''}
              {summary.netLineDelta} lines)
            </span>
          </p>
        </div>
        {summary.criticalShrinkCount > 0 ? (
          <span className="cbp-v2-pill cbp-v2-pill--critical">
            {summary.criticalShrinkCount} CRITICAL SHRINK
          </span>
        ) : summary.shrinkWarningCount > 0 ? (
          <span className="cbp-v2-pill cbp-v2-pill--warn">
            {summary.shrinkWarningCount} Shrink Warn
          </span>
        ) : (
          <span className="cbp-v2-pill cbp-v2-pill--safe">Safe Growth</span>
        )}
      </div>

      {summary.criticalShrinkCount > 0 ? (
        <div className="cbp-v2-shrink-banner cbp-v2-shrink-banner--critical" role="alert">
          <strong>Shrink Protection Triggered:</strong> One or more{' '}
          <code>REPLACE</code> operations remove 50%+ of an existing file. Switch
          to <code>PATCH</code> unless you intentionally rewrote the entire file.
        </div>
      ) : null}

      <div className="cbp-v2-file-list">
        {summary.files.map((file) => {
          const isOpen = !!expanded[file.path] || file.shrinkWarning.severity !== 'NONE';
          const unified = formatUnifiedDiff(file);

          return (
            <div
              key={file.path}
              className={`cbp-v2-file-item ${
                file.shrinkWarning.severity === 'CRITICAL'
                  ? 'cbp-v2-file-item--critical'
                  : file.shrinkWarning.severity === 'WARN'
                  ? 'cbp-v2-file-item--warn'
                  : ''
              }`}
            >
              <button
                type="button"
                className="cbp-v2-file-toggle"
                onClick={() => toggleFile(file.path)}
              >
                <span className="cbp-v2-op-badge" data-op={file.operation}>
                  {file.operation}
                </span>
                <span className="cbp-v2-file-path">{file.path}</span>
                <span className="cbp-v2-file-counts">
                  <span className="cbp-v2-stat-add">+{file.addedLines}</span>{' '}
                  <span className="cbp-v2-stat-rem">-{file.removedLines}</span>
                </span>
              </button>

              {file.shrinkWarning.severity !== 'NONE' && file.shrinkWarning.message ? (
                <div
                  className={`cbp-v2-inline-warn cbp-v2-inline-warn--${file.shrinkWarning.severity.toLowerCase()}`}
                >
                  {file.shrinkWarning.message}
                </div>
              ) : null}

              {isOpen ? (
                <div className="cbp-v2-hunk-wrap">
                  <div className="cbp-v2-hunk-actions">
                    <span className="cbp-v2-meta">
                      {file.previousLineCount} → {file.nextLineCount} lines
                    </span>
                    <button
                      type="button"
                      className="cbp-v2-copy-btn"
                      onClick={() => handleCopyDiff(file.path, unified)}
                    >
                      {copiedPath === file.path ? 'Copied!' : 'Copy Diff'}
                    </button>
                  </div>
                  {file.hunks.length === 0 ? (
                    <div className="cbp-v2-empty-diff">No textual line changes.</div>
                  ) : (
                    <div className="cbp-v2-diff-scroll">
                      {file.hunks.map((hunk, hi) => (
                        <div key={hi} className="cbp-v2-hunk">
                          <div className="cbp-v2-hunk-head">
                            @@ -{hunk.oldStart},{hunk.oldCount} +{hunk.newStart},
                            {hunk.newCount} @@
                          </div>
                          {hunk.lines.map((line, li) => (
                            <div
                              key={li}
                              className={`cbp-v2-line cbp-v2-line--${line.kind}`}
                            >
                              <span className="cbp-v2-ln">
                                {line.oldLine ?? ''}
                              </span>
                              <span className="cbp-v2-ln">
                                {line.newLine ?? ''}
                              </span>
                              <span className="cbp-v2-sym">
                                {line.kind === 'add'
                                  ? '+'
                                  : line.kind === 'remove'
                                  ? '-'
                                  : ' '}
                              </span>
                              <span className="cbp-v2-code">{line.text}</span>
                            </div>
                          ))}
                        </div>
                      ))}
                      {file.truncated ? (
                        <div className="cbp-v2-empty-diff">
                          Diff preview truncated for smooth mobile scrolling.
                        </div>
                      ) : null}
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}
