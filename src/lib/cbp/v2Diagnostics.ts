import type { CbpValidationError } from './types';

export interface DiagnosticReportOptions {
  title?: string;
  repository?: string;
  bundleId?: string;
  bridgeVersion?: string;
  errors: ReadonlyArray<CbpValidationError | string>;
}

/**
 * Formats a concise, 1-tap copyable diagnostic report optimized for Android
 * and desktop debugging without leaking tokens or secrets.
 */
export function formatDiagnosticReport(opts: DiagnosticReportOptions): string {
  const lines: string[] = [
    `[${opts.title ?? 'CBP Bridge v2 Diagnostic'}]`,
    `Bridge: ${opts.bridgeVersion ?? '2.0.0'}`,
    `Time: ${new Date().toISOString()}`,
  ];
  if (opts.repository) lines.push(`Repo: ${opts.repository}`);
  if (opts.bundleId) lines.push(`Bundle: ${opts.bundleId}`);
  lines.push(`Issues (${opts.errors.length}):`);

  opts.errors.forEach((err, idx) => {
    if (typeof err === 'string') {
      lines.push(`  ${idx + 1}. ${err}`);
    } else {
      const loc = err.line ? ` (line ${err.line})` : '';
      lines.push(`  ${idx + 1}. [${err.code}]${loc} ${err.message}`);
    }
  });

  return lines.join('\n');
}
