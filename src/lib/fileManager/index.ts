export {
  createInMemoryWorkspace,
  prepareChangePlan,
  approveChangePlan,
  cancelChangePlan,
} from './planner';
export { planFileOperation } from './operations';
export {
  DEFAULT_PROTECTED_CONFIG_PATHS,
  isProtectedConfigPath,
  validateWorkspaceSafety,
} from './safety';
export { computeSha256Hex, formatShortHash } from './hash';
export type {
  ChangePlanLifecycleState,
  PlannedOperationStatus,
  FileOperationConflictCode,
  FileOperationConflict,
  WorkspaceFileSnapshot,
  ProjectWorkspace,
  PlannedFileOperation,
  ChangePlan,
  CreateChangePlanOptions,
} from './types';
export {
  computeFileDiffPreview,
  detectFileShrink,
  formatUnifiedDiff,
  summarizeChangePlanDiffs,
  countLines,
} from './diffPreview';
export type {
  DiffLineKind,
  DiffLine,
  DiffHunk,
  ShrinkSeverity,
  ShrinkWarning,
  FileDiffPreview,
  PlanDiffSummary,
  ComputeDiffOptions,
} from './diffPreview';
export {
  CBP_INSERT_MARKER,
  parseMultiPatchContent,
  applySequentialPatches,
  appendAtMarkerOrEnd,
} from './multiPatch';
export type { PatchSegment, MultiPatchResult } from './multiPatch';
