/**
 * lib/resumableUpload.ts
 *
 * Resumable-upload support for UploadModal.
 *
 * Two pieces live here so the modal stays readable:
 *  1. Per-part retry (exponential backoff, retryable errors only).
 *  2. localStorage persistence of an in-progress upload session, plus the
 *     client for GET /api/documents/:id/upload-status.
 *
 * Backend contract (braudle-backend, branch `feature/resumable-uploads`,
 * verified live at commit 245dc2d8 — GET /:id/upload-status exists there):
 *   GET /api/documents/:id/upload-status  (JWT, ownership checked)
 *     -> { uploadId,            // == multipartUploadId, null when none
 *          fileKey,
 *          uploadedParts: [{ partNumber, etag, size, lastModified }],
 *          uploadedPartNumbers: number[],
 *          missingPartNumbers: number[],   // only when totalParts is known
 *          totalParts, totalPartsKnown,
 *          uploadState, processingStatus,
 *          hasActiveSession, sessionExpired, resumable }
 *     -> 404 when the document does not exist / is not yours.
 *     "No session" is a 200 with hasActiveSession false (e.g. R2 dropped
 *     the session: sessionExpired true) — the caller starts a fresh upload.
 *   The frontend also sends `totalParts` at multipart initiate time so the
 *   server can compute missingPartNumbers; the client falls back to its own
 *   count when the server does not know it.
 *   POST /documents/multipart/presign-parts is re-callable for missing
 *   parts only, and complete / confirm-upload are idempotent, so resuming
 *   can safely re-run them.
 *
 * Session fingerprint: a stored session only resumes for the exact same
 * file — filename + size + lastModified must all match. Anything else
 * starts a fresh upload; the stored session is never applied to a
 * different file.
 */

import { api } from '@/lib/api';

/** localStorage key holding the list of interrupted upload sessions. */
export const RESUMABLE_UPLOAD_STORAGE_KEY = 'braudle:resumable-uploads:v1';

export interface CompletedPart {
  partNumber: number;
  etag: string;
}

export interface ResumableUploadSession {
  /** 'multipart' for files >= 5MB, 'single' for the direct-PUT path. */
  kind: 'multipart' | 'single';
  documentId: string;
  /** Multipart only; null on the single-PUT path. */
  uploadId: string | null;
  /** Multipart only; null on the single-PUT path. */
  fileKey: string | null;
  filename: string;
  fileSize: number;
  /** File.lastModified — part of the resume fingerprint. */
  lastModified: number;
  contentType: string;
  title: string;
  subject: string;
  /** SHA-256 hex, once computed. Needed for confirm-upload on resume. */
  fileHash: string | null;
  /** Multipart only; null until the file is split (or the server reports it). */
  totalParts: number | null;
  /** Parts R2 has confirmed (ETag from the PUT response), in any order. */
  completedParts: CompletedPart[];
  updatedAt: number;
}

/** Retries after the first attempt — delays are 1s, 2s, 4s (+ jitter). */
export const PART_RETRY_ATTEMPTS = 3;
export const PART_RETRY_DELAYS_MS = [1000, 2000, 4000];

/**
 * Retryable = the request never got a definitive answer from the server:
 * a network-level failure (no HTTP status), a timeout, or a 5xx.
 * A 4xx means the request itself was rejected — retrying it cannot help,
 * so it is never retried. A deliberate AbortError is never retried either.
 *
 * Note: lib/api.ts throws errors with `.status` for HTTP failures and
 * `.isNetworkError` (no status) for connection failures, so both shapes
 * are covered here. XHR part uploads attach the same fields.
 */
export function isRetryableUploadError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: number; isNetworkError?: boolean; name?: string };
  if (e.name === 'AbortError') return false;
  if (e.isNetworkError) return true;
  if (typeof e.status === 'number') {
    return e.status >= 500;
  }
  // No HTTP status at all: fetch/XHR network failure (offline, DNS, reset).
  return true;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Runs `fn`, retrying retryable failures up to `maxRetries` times with
 * exponential backoff (1s, 2s, 4s) plus up to 25% jitter so parallel parts
 * don't retry in lock-step. Non-retryable errors throw immediately.
 */
export async function withPartRetry<T>(
  fn: () => Promise<T>,
  maxRetries: number = PART_RETRY_ATTEMPTS,
): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (!isRetryableUploadError(err) || attempt >= maxRetries) throw err;
      const base =
        PART_RETRY_DELAYS_MS[Math.min(attempt, PART_RETRY_DELAYS_MS.length - 1)];
      await sleep(base + Math.random() * 0.25 * base);
      attempt += 1;
    }
  }
}

/** Thrown when an upload stops mid-flight but its session is kept for resume. */
export class UploadInterruptedError extends Error {
  session: ResumableUploadSession;
  failedPartNumbers: number[];
  constructor(
    session: ResumableUploadSession,
    failedPartNumbers: number[],
    message: string,
  ) {
    super(message);
    this.name = 'UploadInterruptedError';
    this.session = session;
    this.failedPartNumbers = failedPartNumbers;
  }
}

/** Thrown when the server reports no resumable session for a document. */
export class NoActiveUploadSessionError extends Error {
  constructor(message = 'No active upload session for this document.') {
    super(message);
    this.name = 'NoActiveUploadSessionError';
  }
}

// ── localStorage persistence ────────────────────────────────────────────────

function readAllSessions(): ResumableUploadSession[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(RESUMABLE_UPLOAD_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ResumableUploadSession[]) : [];
  } catch {
    // Corrupt entry: behave as if there were no sessions rather than crash.
    return [];
  }
}

function writeAllSessions(sessions: ResumableUploadSession[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      RESUMABLE_UPLOAD_STORAGE_KEY,
      JSON.stringify(sessions),
    );
  } catch {
    // Storage full / unavailable (private mode): resume just won't survive
    // a reload. The in-memory session still works for same-session resume.
  }
}

/** Upserts a session by documentId (one stored session per document). */
export function saveResumableSession(session: ResumableUploadSession): void {
  const sessions = readAllSessions().filter(
    (s) => s.documentId !== session.documentId,
  );
  sessions.push({ ...session, updatedAt: Date.now() });
  writeAllSessions(sessions);
}

export function loadResumableSession(
  documentId: string,
): ResumableUploadSession | null {
  return readAllSessions().find((s) => s.documentId === documentId) ?? null;
}

export function loadResumableSessions(): ResumableUploadSession[] {
  return readAllSessions();
}

export function clearResumableSession(documentId: string): void {
  writeAllSessions(
    readAllSessions().filter((s) => s.documentId !== documentId),
  );
}

/** The resume fingerprint: filename + size + lastModified must all match. */
export function sessionMatchesFile(
  session: ResumableUploadSession,
  file: { name: string; size: number; lastModified: number },
): boolean {
  return (
    session.filename === file.name &&
    session.fileSize === file.size &&
    session.lastModified === file.lastModified
  );
}

/** Finds the stored session for this exact file, if one was interrupted. */
export function findSessionForFile(file: {
  name: string;
  size: number;
  lastModified: number;
}): ResumableUploadSession | null {
  return (
    readAllSessions().find((s) => sessionMatchesFile(s, file)) ?? null
  );
}

// ── GET /api/documents/:id/upload-status ────────────────────────────────────

export interface UploadStatusResponse {
  uploadId: string | null;
  fileKey: string | null;
  /** Parts R2 already has (part numbers + ETags). */
  parts: CompletedPart[];
  /** Server-computed missing part numbers, when the server knows totalParts. */
  missingPartNumbers: number[] | null;
  /** Total parts, when the server knows it. */
  totalParts: number | null;
  uploadState: string | null;
  processingStatus: string | null;
  hasActiveSession: boolean;
  /** True when R2 no longer has the multipart session (nothing to resume). */
  sessionExpired: boolean;
}

/**
 * Fetches the server-side state of an interrupted upload. Throws
 * NoActiveUploadSessionError when the server has no resumable session
 * (404, or an explicit "no session" body) — the caller should then start
 * a fresh upload. A response with uploadState 'completed' means the upload
 * already finished server-side; the caller should skip to the post-upload
 * flow instead of re-uploading parts.
 */
export async function fetchUploadStatus(
  documentId: string,
): Promise<UploadStatusResponse> {
  let res: any;
  try {
    res = await api.get<any>(`/documents/${documentId}/upload-status`, {
      cache: 'no-store',
    });
  } catch (err: any) {
    if (err?.status === 404) {
      throw new NoActiveUploadSessionError(
        'The server has no active upload session for this document.',
      );
    }
    throw err;
  }

  // Real backend field is `uploadedParts`; `parts` / `completedParts` are
  // kept as fallbacks for the earlier contract draft.
  const rawParts: unknown[] = Array.isArray(res?.uploadedParts)
    ? res.uploadedParts
    : Array.isArray(res?.parts)
      ? res.parts
      : Array.isArray(res?.completedParts)
        ? res.completedParts
        : [];
  const parts: CompletedPart[] = rawParts
    .filter(
      (p): p is { partNumber: number; etag?: unknown } =>
        !!p && typeof (p as any).partNumber === 'number',
    )
    .map((p) => ({ partNumber: p.partNumber, etag: String(p.etag ?? '') }));

  const uploadId: string | null = res?.uploadId ?? null;
  const uploadState: string | null = res?.uploadState ?? null;
  const hasActiveSession =
    res?.hasActiveSession ?? res?.active ?? uploadId !== null;

  if (!hasActiveSession && uploadState !== 'completed') {
    throw new NoActiveUploadSessionError(
      'The server reports no active upload session for this document.',
    );
  }

  return {
    uploadId,
    fileKey: res?.fileKey ?? null,
    parts,
    missingPartNumbers: Array.isArray(res?.missingPartNumbers)
      ? res.missingPartNumbers.filter((n: unknown) => typeof n === 'number')
      : null,
    totalParts:
      typeof res?.totalParts === 'number'
        ? res.totalParts
        : typeof res?.totalChunks === 'number'
          ? res.totalChunks
          : null,
    uploadState,
    processingStatus: res?.processingStatus ?? null,
    hasActiveSession: Boolean(hasActiveSession),
    sessionExpired: res?.sessionExpired === true,
  };
}
