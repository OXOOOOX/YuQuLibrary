export const MAX_IMPORT_BYTES = 1024 * 1024 * 1024;
export const MAX_DURATION_MS = 12 * 60 * 60 * 1000;
export const MAX_REVIEW_VIDEO_BYTES = 100 * 1024 * 1024;
export const DOWNLOAD_DEADLINE_MS = 30 * 60 * 1000;
// Never reclaim a superseded lease's files while its download might still be writing.
export const PARTIAL_CLEANUP_DELAY_SECONDS = DOWNLOAD_DEADLINE_MS / 1000 + 60;
