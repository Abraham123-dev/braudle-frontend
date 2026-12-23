'use client';

import React, { useState, useRef, useEffect } from 'react';
import { api, fetchWithRefresh } from '@/lib/api';
import { X, Upload, FileText, AlertCircle, Compass, RotateCcw, Trash2 } from 'lucide-react';
import {
  clearResumableSession,
  fetchUploadStatus,
  findSessionForFile,
  saveResumableSession,
  sessionMatchesFile,
  withPartRetry,
  NoActiveUploadSessionError,
  UploadInterruptedError,
  type ResumableUploadSession,
} from '@/lib/resumableUpload';
import { useStore } from '@/lib/store';
import Logo from '@/components/Logo';

interface UploadModalProps {
  isOpen: boolean;
  onClose: () => void;
  onUploadSuccess: (sessionId: string) => void;
}

const INGESTION_STAGE_LABELS: Record<string, string> = {
  file_received:        'Got your document! Starting the analysis...',
  extracting_content:   'Reading through your document...',
  identifying_concepts: 'Picking out the key ideas and concepts...',
  building_learning_map:'Building your personal study map...',
  preparing_tutor:      'Almost ready! Your AI tutor is warming up...',
  ready:                'Done! Opening your workspace...',
  failed:               "Something went wrong. Let's try that again.",
};

const INGESTION_PROGRESS_MAP: Record<string, number> = {
  file_received: 56,
  extracting_content: 65,
  identifying_concepts: 78,
  building_learning_map: 88,
  preparing_tutor: 95,
};

// Within each stage, these targets define how far the bar ticks forward
// during heartbeat pulses so it never appears frozen during long AI waits.
const INGESTION_STAGE_CEILINGS: Record<string, number> = {
  file_received: 64,
  extracting_content: 77,
  identifying_concepts: 87,
  building_learning_map: 94,
  preparing_tutor: 98,
};

export default function UploadModal({ isOpen, onClose, onUploadSuccess }: UploadModalProps) {
  const user = useStore((state) => state.user);
  const userPlan = user?.plan || 'free';

  const getUploadLimit = () => {
    if (userPlan === 'pro') return 50 * 1024 * 1024; // 50MB
    if (userPlan === 'plus') return 25 * 1024 * 1024; // 25MB
    return 11 * 1024 * 1024; // 11MB for Free (approx 10MB)
  };

  const getLimitLabel = () => {
    if (userPlan === 'pro') return '50MB';
    if (userPlan === 'plus') return '25MB';
    return '10MB';
  };

  const limitLabel = getLimitLabel();

  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [subject, setSubject] = useState('');
  const [isDragOver, setIsDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  
  // Real-time backend ingestion analysis phase states
  const [analyzing, setAnalyzing] = useState(false);
  const [analysisStage, setAnalysisStage] = useState('');
  const [analysisProgress, setAnalysisProgress] = useState(0);
  
  // Unified linear progress UX
  const [unifiedProgress, setUnifiedProgress] = useState(0);
  const [unifiedStageLabel, setUnifiedStageLabel] = useState('');

  const [error, setError] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Resumable-upload state: an interrupted upload keeps its session (never
  // auto-aborted) and offers Resume; `resumableSession` is the stored
  // session matching the currently selected file, if any.
  const [interrupted, setInterrupted] = useState<{
    session: ResumableUploadSession;
    failedPartNumbers: number[];
    message: string;
  } | null>(null);
  const [resuming, setResuming] = useState(false);
  const [resumableSession, setResumableSession] = useState<ResumableUploadSession | null>(null);
  const activeSessionRef = useRef<ResumableUploadSession | null>(null);

  // Reset form when modal closes or opens
  useEffect(() => {
    if (!isOpen) {
      resetForm();
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      const selectedFile = e.target.files[0];
      const isPdf = selectedFile.type === 'application/pdf';
      const isImage = selectedFile.type.startsWith('image/');
      if (!isPdf && !isImage) {
        setError('Only PDF documents and image files (PNG, JPG, WEBP) are supported.');
        return;
      }
      const maxLimit = getUploadLimit();
      if (isPdf && selectedFile.size > maxLimit) {
        setError(`PDF files must be under ${limitLabel} for your ${userPlan.toUpperCase()} plan.`);
        return;
      }
      setFile(selectedFile);
      if (!title) {
        // Strip extension from default title
        setTitle(selectedFile.name.replace(/\.[^/.]+$/, ''));
      }
      // Same file as an interrupted upload? Offer Resume instead of restart.
      setResumableSession(findSessionForFile(selectedFile));
      setError('');
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(true);
  };

  const handleDragLeave = () => {
    setIsDragOver(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      const selectedFile = e.dataTransfer.files[0];
      const isPdf = selectedFile.type === 'application/pdf';
      const isImage = selectedFile.type.startsWith('image/');
      if (!isPdf && !isImage) {
        setError('Only PDF documents and image files (PNG, JPG, WEBP) are supported.');
        return;
      }
      const maxLimit = getUploadLimit();
      if (isPdf && selectedFile.size > maxLimit) {
        setError(`PDF files must be under ${limitLabel} for your ${userPlan.toUpperCase()} plan.`);
        return;
      }
      setFile(selectedFile);
      if (!title) {
        setTitle(selectedFile.name.replace(/\.[^/.]+$/, ''));
      }
      // Same file as an interrupted upload? Offer Resume instead of restart.
      setResumableSession(findSessionForFile(selectedFile));
      setError('');
    }
  };

  const triggerFileSelect = () => {
    if (uploading || analyzing) return;
    fileInputRef.current?.click();
  };

  const pollIngestionStatus = (docId: string): Promise<void> => {
    return new Promise((resolve, reject) => {
      const apiBaseUrl = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:5000/api';
      let settled = false;
      let currentStage = '';
      let attempts = 0;
      let restPollTimer: ReturnType<typeof setInterval> | null = null;

      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (restPollTimer) clearInterval(restPollTimer);
        eventSource.close();
        fn();
      };

      // ── SSE stream: real-time push from Redis Pub/Sub ───────────────────────
      const eventSource = new EventSource(`${apiBaseUrl}/documents/${docId}/progress`, {
        withCredentials: true,
      });

      eventSource.onmessage = (event) => {
        if (event.data === '[DONE]') {
        // The REST status endpoint is authoritative for readiness. SSE may close
        // before the worker has persisted the final document status.
        eventSource.close();
        return;
      }

        try {
          const parsed = JSON.parse(event.data);
          if (parsed.error) { settle(() => reject(new Error(parsed.error))); return; }

          const status = parsed.status;
          const stage = parsed.stage;

          if (status === 'failed') {
            settle(() => reject(new Error('Document analysis failed. Please verify the content and try again.')));
          } else if (stage) {
            // Stage update: jump to stage floor
            if (stage !== currentStage) {
              currentStage = stage;
              setUnifiedStageLabel(INGESTION_STAGE_LABELS[stage] || 'Working on your document...');
              setUnifiedProgress(prev => Math.max(prev, INGESTION_PROGRESS_MAP[stage] ?? 55));
            } else if (parsed.heartbeat) {
              // Heartbeat within same stage: tick the bar forward by 1% toward the ceiling
              // so the user sees movement during long AI waits instead of a frozen bar.
              const ceiling = INGESTION_STAGE_CEILINGS[stage] ?? 94;
              setUnifiedProgress(prev => prev < ceiling ? prev + 1 : prev);
            }
          }
        } catch {
          // Ignore malformed heartbeats
        }
      };

      eventSource.onerror = () => {
        // SSE dropped — REST poll will catch it up
        eventSource.close();
      };

      // ── REST safety net: poll every 4s in case SSE events are missed ────────
      // This fixes the "stuck at 55%" race condition where the worker publishes
      // progress events before the frontend's SSE subscription is established.
      // If the worker raced ahead, the REST poll immediately catches the real stage.
      const checkStatus = async () => {
        if (settled) return;
        attempts += 1;
        if (attempts > 120) {
          settle(() => reject(new Error('Document analysis is taking longer than expected. Please try again.')));
          return;
        }

        try {
          const res = await api.get<any>(`/documents/${docId}/status`, { cache: 'no-store' });
          const dbStage = res.processingStage;
          const dbStatus = res.processingStatus;

          if (dbStatus === 'ready') {
            settle(() => { setUnifiedProgress(100); setUnifiedStageLabel("You're all set! Opening your workspace..."); resolve(); });
          } else if (dbStatus === 'failed') {
            settle(() => reject(new Error('Document analysis failed. Please verify the content and try again.')));
          } else if (dbStage && dbStage !== currentStage) {
            // Worker has advanced to a new stage that SSE missed — sync the bar
            currentStage = dbStage;
            setUnifiedStageLabel(INGESTION_STAGE_LABELS[dbStage] || 'Working on your document...');
            setUnifiedProgress(prev => Math.max(prev, INGESTION_PROGRESS_MAP[dbStage] ?? 55));
          }
        } catch {
          // REST poll failure is non-fatal — SSE will still deliver if connected
        }
      };

      restPollTimer = setInterval(checkStatus, 3000);
      void checkStatus();
    });
  };

  const MULTIPART_THRESHOLD = 5 * 1024 * 1024; // 5MB — R2 minimum part size
  const CHUNK_SIZE = 5 * 1024 * 1024;           // 5MB chunks
  const MAX_PARALLEL_PARTS = 3;                  // upload 3 parts at a time

  /**
   * Uploads one part of a multipart upload via XHR so we get real byte progress.
   * Returns the ETag from R2's response headers.
   */
  const uploadPart = (signedUrl: string, chunk: Blob, onProgress: (bytes: number) => void): Promise<string> => {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', signedUrl);
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded); };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          const etag = xhr.getResponseHeader('ETag') || '';
          resolve(etag.replace(/"/g, ''));
        } else {
          const err: any = new Error(`Part upload failed with status ${xhr.status}`);
          err.status = xhr.status;
          reject(err);
        }
      };
      xhr.onerror = () => {
        const err: any = new Error('Network error during part upload');
        err.isNetworkError = true;
        reject(err);
      };
      xhr.ontimeout = () => {
        const err: any = new Error('Part upload timed out');
        err.isNetworkError = true;
        reject(err);
      };
      xhr.send(chunk);
    });
  };

  // ── Resumable uploads ───────────────────────────────────────────────────
  // A failed upload is *interrupted*, not dead: the multipart session is
  // kept (never auto-aborted) and the session is persisted to localStorage
  // after every confirmed part, so the user can resume in this modal or
  // later by re-selecting the same file. Only an explicit Discard aborts
  // the server session. Closing the modal keeps the session resumable.

  const computeFileHash = async (f: File): Promise<string> => {
    const hashBuffer = await window.crypto.subtle.digest('SHA-256', await f.arrayBuffer());
    return Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  };

  /** Bytes in one part (the last part of a file is usually smaller). */
  const partByteSize = (f: File, partNumber: number): number =>
    Math.min(CHUNK_SIZE, f.size - (partNumber - 1) * CHUNK_SIZE);

  /**
   * Explicit discard only: aborts the server-side multipart session (if
   * any) and drops the stored session. Never called on a retryable failure.
   * Single-PUT sessions have no server session to abort — the unconfirmed
   * document row is left for the backend to expire.
   */
  const discardSession = async (session: ResumableUploadSession) => {
    if (session.kind === 'multipart' && session.uploadId && session.fileKey) {
      try {
        await api.post('/documents/multipart/abort', {
          documentId: session.documentId,
          uploadId: session.uploadId,
          fileKey: session.fileKey,
        });
      } catch {
        // Best-effort: the backend expires abandoned sessions on its own.
      }
    }
    clearResumableSession(session.documentId);
    if (activeSessionRef.current?.documentId === session.documentId) {
      activeSessionRef.current = null;
    }
  };

  const handleDiscardInterrupted = async () => {
    if (!interrupted) return;
    await discardSession(interrupted.session);
    setInterrupted(null);
    setResumableSession(null);
    resetForm();
  };

  /**
   * Uploads `signedParts` in batches of MAX_PARALLEL_PARTS. Each part is
   * retried up to 3 times (1s/2s/4s + jitter) for network errors, timeouts
   * and 5xx only — never for 4xx. The session is persisted to localStorage
   * after every confirmed part. If any part still fails, the whole upload
   * stops in the *interrupted* state (UploadInterruptedError) with the
   * parts that did succeed kept — it is never aborted.
   */
  const uploadParts = async (
    session: ResumableUploadSession,
    signedParts: { partNumber: number; uploadUrl: string }[],
    completedParts: { partNumber: number; etag: string }[],
    bytesAlreadyUploaded: number,
    f: File,
  ): Promise<{ partNumber: number; etag: string }[]> => {
    let bytesUploaded = bytesAlreadyUploaded;
    const failures: number[] = [];

    for (let i = 0; i < signedParts.length; i += MAX_PARALLEL_PARTS) {
      const batch = signedParts.slice(i, i + MAX_PARALLEL_PARTS);

      await Promise.all(batch.map(async ({ partNumber, uploadUrl }) => {
        const start = (partNumber - 1) * CHUNK_SIZE;
        const chunk = f.slice(start, start + CHUNK_SIZE);
        try {
          // Per-attempt progress closure: a retry restarts `loaded` at 0,
          // so prevBytes must reset with each attempt.
          const etag = await withPartRetry(() => {
            let prevBytes = 0;
            return uploadPart(uploadUrl, chunk, (loaded) => {
              const delta = loaded - prevBytes;
              prevBytes = loaded;
              bytesUploaded += delta;
              const pct = Math.min(45, 10 + Math.round((bytesUploaded / f.size) * 35));
              setUnifiedProgress(pct);
            });
          });

          completedParts.push({ partNumber, etag });
          saveResumableSession({ ...session, completedParts: [...completedParts] });
        } catch {
          failures.push(partNumber);
        }
      }));
    }

    if (failures.length > 0) {
      failures.sort((a, b) => a - b);
      throw new UploadInterruptedError(
        { ...session, completedParts: [...completedParts] },
        failures,
        failures.length === 1
          ? `Upload interrupted — part ${failures[0]} failed after 3 retries. Your progress is saved; resume to continue.`
          : `Upload interrupted — ${failures.length} parts failed after 3 retries. Your progress is saved; resume to continue.`,
      );
    }

    return [...completedParts].sort((a, b) => a.partNumber - b.partNumber);
  };

  /** Single direct PUT to R2, retried like a part (network / 5xx only). */
  const putSingleFile = (uploadUrl: string, f: File): Promise<void> =>
    withPartRetry(async () => {
      const res = await fetch(uploadUrl, {
        method: 'PUT',
        body: f,
        headers: { 'Content-Type': f.type },
      });
      if (!res.ok) {
        const err: any = new Error(`Direct-to-cloud file upload failed with status ${res.status}`);
        err.status = res.status;
        throw err;
      }
    });

  /**
   * Post-upload, common to fresh uploads and resumes: wait for the worker
   * to analyse the document, then start the study session. The upload is
   * already confirmed by the time this runs, so failures here are plain
   * errors — the document will be in the library — never an interruption.
   */
  const finishUpload = async (documentId: string) => {
    setUnifiedProgress(50);
    setUnifiedStageLabel('Checking your document status...');
    setUploading(false);
    setAnalyzing(true);

    try {
      // Do not create a session until extraction has completed. The backend
      // intentionally rejects premature starts with 409/400 to prevent empty
      // study sessions from being created.
      await pollIngestionStatus(documentId);

      setUnifiedStageLabel('Creating your study space...');
      let sessionRes: { sessionId?: string };
      try {
        sessionRes = await api.post<{ sessionId?: string }>('/sessions/start', { documentId, mode: 'understand' });
      } catch (err: unknown) {
        const status = typeof err === 'object' && err !== null && 'status' in err
          ? (err as { status?: number }).status
          : undefined;
        if (status !== 409) throw err;

        // A worker/database race can briefly outlive the ready status response.
        // Re-check readiness instead of treating the conflict as an upload error.
        setUnifiedStageLabel('Finishing document preparation...');
        await pollIngestionStatus(documentId);
        sessionRes = await api.post<{ sessionId?: string }>('/sessions/start', { documentId, mode: 'understand' });
      }

      if (sessionRes.sessionId) {
        const sessionId = sessionRes.sessionId;
        setUnifiedProgress(52);
        setUnifiedStageLabel('Waking up your AI tutor...');
        setUnifiedProgress(100);
        setUnifiedStageLabel("You're all set! Opening your workspace...");
        setTimeout(() => { onUploadSuccess(sessionId); onClose(); resetForm(); }, 800);
      } else {
        throw new Error('No session ID returned from study initialization.');
      }
    } catch (err: any) {
      console.error(err);
      setError(err.message || 'Upload finished but the study space could not be opened. Find the document in your library to try again.');
      setUploading(false);
      setAnalyzing(false);
    }
  };

  /**
   * Fresh upload (no resume). On any failure *after* a session exists, the
   * upload lands in the interrupted state with the session kept — the
   * multipart session is never aborted automatically.
   */
  const runFreshUpload = async ({ file: f, title: t, subject: s }: { file: File; title: string; subject: string }) => {
    setUploading(true);
    setError('');
    setInterrupted(null);
    setUnifiedProgress(3);
    setUnifiedStageLabel('Getting everything ready...');

    const useMultipart = f.size >= MULTIPART_THRESHOLD;
    let uploadTimer: any = null;
    let fileHash: string | null = null;
    let documentId: string | null = null;

    try {
      if (useMultipart) {
        // ── MULTIPART UPLOAD PATH (files ≥ 5MB) ───────────────────────────────
        setUnifiedProgress(5);
        setUnifiedStageLabel('Getting your file ready...');

        // 2. Split file into 5MB chunks (count needed up front: the server
        //    stores totalParts at initiate so upload-status can report the
        //    missing part numbers on resume).
        const totalChunks = Math.ceil(f.size / CHUNK_SIZE);
        const partNumbers = Array.from({ length: totalChunks }, (_, i) => i + 1);

        // 1. Initiate multipart session + compute hash in parallel
        const [buffer, initiateRes] = await Promise.all([
          f.arrayBuffer(),
          api.post<{ documentId: string; uploadId: string; fileKey: string }>(
            '/documents/multipart/initiate',
            { filename: f.name, contentType: f.type, title: t, subject: s, totalParts: totalChunks }
          ),
        ]);

        const hashBuffer = await window.crypto.subtle.digest('SHA-256', buffer);
        fileHash = Array.from(new Uint8Array(hashBuffer))
          .map(b => b.toString(16).padStart(2, '0')).join('');

        documentId = initiateRes.documentId;

        // Persist the session BEFORE any part goes up, so an interruption
        // at any point can be resumed.
        const session: ResumableUploadSession = {
          kind: 'multipart',
          documentId,
          uploadId: initiateRes.uploadId,
          fileKey: initiateRes.fileKey,
          filename: f.name,
          fileSize: f.size,
          lastModified: f.lastModified,
          contentType: f.type,
          title: t,
          subject: s,
          fileHash,
          totalParts: totalChunks,
          completedParts: [],
          updatedAt: Date.now(),
        };
        activeSessionRef.current = session;
        saveResumableSession(session);

        // 3. Get presigned URLs for all parts
        setUnifiedProgress(10);
        setUnifiedStageLabel(`Splitting your file into ${totalChunks} parts for faster upload...`);
        const { parts: signedParts } = await api.post<{ parts: { partNumber: number; uploadUrl: string }[] }>(
          '/documents/multipart/presign-parts',
          { uploadId: initiateRes.uploadId, fileKey: initiateRes.fileKey, partNumbers }
        );

        // 4. Upload all parts with real progress tracking (per-part retry
        //    inside uploadParts; failures land in the interrupted state)
        setUnifiedStageLabel('Uploading your document...');
        const completedParts = await uploadParts(session, signedParts, [], 0, f);

        // 5. Complete the multipart upload
        setUnifiedProgress(48);
        setUnifiedStageLabel('Upload complete! Hang tight...');
        await api.post('/documents/multipart/complete', {
          documentId,
          uploadId: initiateRes.uploadId,
          fileKey: initiateRes.fileKey,
          parts: completedParts,
        });

        // 6. Stamp fileHash for deduplication
        await api.post('/documents/confirm-upload', {
          documentId,
          fileHash,
        });
      } else {
        // ── SINGLE PUT PATH (files < 5MB) ──────────────────────────────────────
        // Fast path: parallel hash + presigned URL, then one direct PUT to R2.
        setUnifiedProgress(8);
        setUnifiedStageLabel('Getting your file ready...');

        const [buffer, presignRes] = await Promise.all([
          f.arrayBuffer(),
          api.post<{ uploadUrl?: string; documentId: string; cached?: boolean }>(
            '/documents/presigned-url',
            { filename: f.name, contentType: f.type, title: t, subject: s }
          ),
        ]);

        const hashBuffer = await window.crypto.subtle.digest('SHA-256', buffer);
        fileHash = Array.from(new Uint8Array(hashBuffer))
          .map(b => b.toString(16).padStart(2, '0')).join('');

        if (!presignRes.documentId) throw new Error('Failed to get upload authorization from server.');

        const { uploadUrl, cached } = presignRes;
        documentId = presignRes.documentId;

        if (cached) {
          // Instant cache hit — skip upload entirely (already confirmed
          // server-side, so there is nothing to resume).
          setUnifiedProgress(50);
          setUnifiedStageLabel('Found your document! Verifying it is ready...');
        } else {
          // Persist the session before the PUT so a failed PUT is resumable.
          const session: ResumableUploadSession = {
            kind: 'single',
            documentId,
            uploadId: null,
            fileKey: null,
            filename: f.name,
            fileSize: f.size,
            lastModified: f.lastModified,
            contentType: f.type,
            title: t,
            subject: s,
            fileHash,
            totalParts: null,
            completedParts: [],
            updatedAt: Date.now(),
          };
          activeSessionRef.current = session;
          saveResumableSession(session);

          // Animate progress during single PUT
          setUnifiedStageLabel('Uploading your document...');
          uploadTimer = setInterval(() => {
            setUnifiedProgress(prev => {
              if (prev < 45) return prev + 2;
              if (uploadTimer) clearInterval(uploadTimer);
              return prev;
            });
          }, 150);

          if (!uploadUrl) throw new Error('No upload URL returned from server.');

          try {
            await putSingleFile(uploadUrl, f);
          } catch (err) {
            throw new UploadInterruptedError(
              session,
              [],
              'Upload interrupted — the file did not finish sending. Your progress is saved; resume to try again.',
            );
          } finally {
            clearInterval(uploadTimer);
            uploadTimer = null;
          }

          await api.post('/documents/confirm-upload', { documentId, fileHash });
        }
      }

      // Upload confirmed — the session is done, drop it.
      if (documentId) clearResumableSession(documentId);
      activeSessionRef.current = null;

      await finishUpload(documentId!);
    } catch (err: any) {
      if (uploadTimer) clearInterval(uploadTimer);

      // Interrupted, not failed: keep the session (never auto-abort) so the
      // user can resume. This covers part failures after retries AND any
      // later failure (presign / complete / confirm) once a session exists.
      const session = err instanceof UploadInterruptedError
        ? err.session
        : activeSessionRef.current;
      if (session) {
        const toSave: ResumableUploadSession = {
          ...session,
          fileHash: session.fileHash ?? fileHash,
        };
        saveResumableSession(toSave);
        activeSessionRef.current = toSave;
        setUploading(false);
        setAnalyzing(false);
        setInterrupted({
          session: toSave,
          failedPartNumbers: err instanceof UploadInterruptedError ? err.failedPartNumbers : [],
          message: err?.message || 'Upload interrupted. Your progress is saved; resume to continue.',
        });
        setError('');
        return;
      }

      // No session exists yet (e.g. initiate/presign failed): plain error.
      console.error(err);
      setError(err.message || 'An error occurred during upload or analysis. Please try again.');
      setUploading(false);
      setAnalyzing(false);
    }
  };

  /**
   * Resume a multipart upload: ask the server which parts R2 already has,
   * upload only the missing ones, then complete + confirm as normal.
   * Throws NoActiveUploadSessionError when the server has no session left
   * (caller starts a fresh upload) and UploadInterruptedError when the
   * resume itself is interrupted (session kept).
   */
  const resumeMultipartUpload = async (session: ResumableUploadSession, f: File) => {
    setUploading(true);
    setError('');
    setUnifiedProgress(3);
    setUnifiedStageLabel('Resuming your upload...');

    try {
      const status = await fetchUploadStatus(session.documentId);

      if (status.uploadState === 'completed') {
        // The server already has the whole file (e.g. complete succeeded
        // but its response was lost). Nothing to upload — go to analysis.
        clearResumableSession(session.documentId);
        activeSessionRef.current = null;
        await finishUpload(session.documentId);
        return;
      }

      const totalParts = status.totalParts ?? Math.ceil(f.size / CHUNK_SIZE);

      // Server parts are authoritative; union with locally confirmed parts
      // (a part whose PUT succeeded locally still carries a real R2 ETag
      // even if the server hasn't listed it yet).
      const byNumber = new Map<number, string>();
      for (const p of status.parts) byNumber.set(p.partNumber, p.etag);
      for (const p of session.completedParts) {
        if (!byNumber.has(p.partNumber)) byNumber.set(p.partNumber, p.etag);
      }
      const completedParts = [...byNumber.entries()]
        .filter(([n]) => n >= 1 && n <= totalParts)
        .map(([partNumber, etag]) => ({ partNumber, etag }))
        .sort((a, b) => a.partNumber - b.partNumber);
      const done = new Set(completedParts.map((p) => p.partNumber));
      // Prefer the server's missingPartNumbers when it knows totalParts
      // (it lists R2 directly); otherwise compute the missing set locally.
      const missing = status.totalParts !== null && status.missingPartNumbers !== null
        ? status.missingPartNumbers.filter((n) => n >= 1 && n <= totalParts && !done.has(n))
        : Array.from({ length: totalParts }, (_, i) => i + 1)
            .filter((n) => !done.has(n));

      const resumedSession: ResumableUploadSession = {
        ...session,
        uploadId: status.uploadId ?? session.uploadId,
        fileKey: status.fileKey ?? session.fileKey,
        totalParts,
        completedParts,
      };
      activeSessionRef.current = resumedSession;
      saveResumableSession(resumedSession);

      setUnifiedProgress(10 + Math.round((completedParts.length / totalParts) * 35));
      setUnifiedStageLabel(
        missing.length === 0
          ? 'All parts already uploaded — finishing up...'
          : `Resuming — ${completedParts.length} of ${totalParts} parts already uploaded...`,
      );

      let finalParts = completedParts;
      if (missing.length > 0) {
        const { parts: signedParts } = await api.post<{ parts: { partNumber: number; uploadUrl: string }[] }>(
          '/documents/multipart/presign-parts',
          { uploadId: resumedSession.uploadId, fileKey: resumedSession.fileKey, partNumbers: missing },
        );
        const bytesAlready = completedParts.reduce((n, p) => n + partByteSize(f, p.partNumber), 0);
        finalParts = await uploadParts(resumedSession, signedParts, [...completedParts], bytesAlready, f);
      }

      const fileHash = await computeFileHash(f);
      setUnifiedProgress(48);
      setUnifiedStageLabel('Upload complete! Hang tight...');
      await api.post('/documents/multipart/complete', {
        documentId: session.documentId,
        uploadId: resumedSession.uploadId,
        fileKey: resumedSession.fileKey,
        parts: finalParts,
      });
      await api.post('/documents/confirm-upload', {
        documentId: session.documentId,
        fileHash,
      });

      clearResumableSession(session.documentId);
      activeSessionRef.current = null;
      await finishUpload(session.documentId);
    } catch (err: any) {
      if (err instanceof NoActiveUploadSessionError) throw err;
      if (err instanceof UploadInterruptedError) throw err;
      // Any other failure mid-resume keeps the session for another attempt.
      const kept = activeSessionRef.current ?? session;
      throw new UploadInterruptedError(
        kept,
        [],
        err?.message
          ? `Resume interrupted: ${err.message}`
          : 'Resume interrupted. Your progress is saved; try resuming again.',
      );
    } finally {
      setUploading(false);
    }
  };

  /**
   * Resume a single-PUT upload: re-presign (stored URLs expire), retry the
   * PUT, then confirm. A `cached` re-presign means the file is already in
   * R2, so it goes straight to the post-upload flow like a fresh cache hit.
   */
  const resumeSingleUpload = async (session: ResumableUploadSession, f: File, t: string, s: string) => {
    setUploading(true);
    setError('');
    setUnifiedProgress(8);
    setUnifiedStageLabel('Resuming your upload...');

    let uploadTimer: any = null;
    try {
      const [buffer, presignRes] = await Promise.all([
        f.arrayBuffer(),
        api.post<{ uploadUrl?: string; documentId: string; cached?: boolean }>(
          '/documents/presigned-url',
          { filename: f.name, contentType: f.type, title: t, subject: s }
        ),
      ]);

      const hashBuffer = await window.crypto.subtle.digest('SHA-256', buffer);
      const fileHash = Array.from(new Uint8Array(hashBuffer))
        .map(b => b.toString(16).padStart(2, '0')).join('');

      if (!presignRes.documentId) throw new Error('Failed to get upload authorization from server.');
      const { uploadUrl, documentId, cached } = presignRes;

      // The re-presign may return the same document or a fresh one; the old
      // stored session is superseded either way.
      clearResumableSession(session.documentId);

      if (cached) {
        setUnifiedProgress(50);
        setUnifiedStageLabel('Found your document! Verifying it is ready...');
        activeSessionRef.current = null;
        await finishUpload(documentId);
        return;
      }

      const newSession: ResumableUploadSession = {
        kind: 'single',
        documentId,
        uploadId: null,
        fileKey: null,
        filename: f.name,
        fileSize: f.size,
        lastModified: f.lastModified,
        contentType: f.type,
        title: t,
        subject: s,
        fileHash,
        totalParts: null,
        completedParts: [],
        updatedAt: Date.now(),
      };
      activeSessionRef.current = newSession;
      saveResumableSession(newSession);

      if (!uploadUrl) throw new Error('No upload URL returned from server.');

      setUnifiedStageLabel('Uploading your document...');
      uploadTimer = setInterval(() => {
        setUnifiedProgress(prev => {
          if (prev < 45) return prev + 2;
          if (uploadTimer) clearInterval(uploadTimer);
          return prev;
        });
      }, 150);

      try {
        await putSingleFile(uploadUrl, f);
      } catch {
        throw new UploadInterruptedError(
          newSession,
          [],
          'Upload interrupted — the file did not finish sending. Your progress is saved; resume to try again.',
        );
      } finally {
        clearInterval(uploadTimer);
        uploadTimer = null;
      }

      await api.post('/documents/confirm-upload', { documentId, fileHash });

      clearResumableSession(documentId);
      activeSessionRef.current = null;
      await finishUpload(documentId);
    } catch (err) {
      if (uploadTimer) clearInterval(uploadTimer);
      throw err;
    } finally {
      setUploading(false);
    }
  };

  /** Resume button (interrupted panel, or the banner after re-selecting the file). */
  const handleResume = async () => {
    const session = interrupted?.session ?? resumableSession;
    if (!session || !file) return;
    const t = title.trim() || session.title;
    const s = subject.trim() || session.subject || 'General';

    // Fingerprint mismatch: a different file can never resume this session.
    if (!sessionMatchesFile(session, file)) {
      setError('This file does not match the interrupted upload, so it cannot be resumed. Starting a fresh upload instead.');
      clearResumableSession(session.documentId);
      setInterrupted(null);
      setResumableSession(null);
      await runFreshUpload({ file, title: t, subject: s });
      return;
    }

    setInterrupted(null);
    setResuming(true);
    setError('');
    try {
      if (session.kind === 'single') {
        await resumeSingleUpload(session, file, t, s);
      } else {
        await resumeMultipartUpload(session, file);
      }
      setResumableSession(null);
    } catch (err: any) {
      if (err instanceof UploadInterruptedError) {
        saveResumableSession(err.session);
        setInterrupted({
          session: err.session,
          failedPartNumbers: err.failedPartNumbers,
          message: err.message,
        });
        setError('');
      } else if (err instanceof NoActiveUploadSessionError) {
        // The server no longer has this session — start over.
        clearResumableSession(session.documentId);
        setResumableSession(null);
        setError('The previous upload session expired on the server. Starting a fresh upload instead.');
        await runFreshUpload({ file, title: t, subject: s });
      } else {
        console.error(err);
        setError(err.message || 'Could not resume the upload. Please try again.');
        // A stored session may still exist — refresh the banner from storage.
        setResumableSession(findSessionForFile(file));
      }
    } finally {
      setResuming(false);
    }
  };

  const handleUploadSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file) {
      setError('Please select a PDF or image file to study.');
      return;
    }
    if (!title.trim()) {
      setError('Please enter a notebook title.');
      return;
    }
    const t = title.trim();
    const s = subject.trim() || 'General';

    // A fresh submit while this exact file has an interrupted session is an
    // explicit "start over": discard the old session first so it can't be
    // resumed into a duplicate upload. (The banner above the form says so.)
    const stale = findSessionForFile(file);
    if (stale) {
      await discardSession(stale);
      setResumableSession(null);
    }

    await runFreshUpload({ file, title: t, subject: s });
  };

  function resetForm() {
    setFile(null);
    setTitle('');
    setSubject('');
    setError('');
    setInterrupted(null);
    setResuming(false);
    setResumableSession(null);
    activeSessionRef.current = null;
    setUploadProgress(0);
    setAnalyzing(false);
    setAnalysisStage('');
    setAnalysisProgress(0);
    setUnifiedProgress(0);
    setUnifiedStageLabel('');
  }

  const busy = uploading || analyzing;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-brand-charcoal/40 backdrop-blur-sm p-4 animate-in fade-in duration-200">
      {busy ? (
        /* Transparent floating loader layout instead of the card container */
        <div className="flex flex-col items-center justify-center max-w-sm w-full text-center space-y-6 select-none animate-in scale-in duration-200">
          {/* Logo Spinner */}
          <div className="relative w-24 h-24 flex items-center justify-center">
            <div className="absolute inset-0 rounded-full border-4 border-white/10 border-t-brand-green animate-spin" />
            <div className="absolute inset-2 rounded-full bg-brand-green/5 border border-brand-green/10 animate-pulse" />
            <Logo size={46} className="animate-pulse object-contain z-10" />
          </div>

          {/* Labels */}
          <div className="space-y-2">
            <h3 className="font-extrabold text-lg text-white leading-tight">
              Preparing Your Workspace
            </h3>
            <p className="text-[11.5px] text-brand-green font-bold uppercase tracking-wider animate-pulse">
              {unifiedStageLabel}
            </p>
          </div>

          {/* Sleek Translucent Progress Bar */}
          <div className="w-full space-y-2.5 backdrop-blur-md bg-white/5 border border-white/10 p-5 rounded-3xl">
            <div className="flex justify-between text-[10px] font-black uppercase tracking-wider text-white/80">
              <span>Progress</span>
              <span className="text-brand-green">{unifiedProgress}%</span>
            </div>
            <div className="w-full bg-white/10 h-2 rounded-full overflow-hidden">
              <div 
                className="bg-brand-green h-full rounded-full transition-all duration-500 ease-out"
                style={{ width: `${unifiedProgress}%` }}
              />
            </div>
          </div>

          <p className="text-[10px] text-white/40 font-normal leading-relaxed">
            Please stay on this screen while the AI maps your document structure.
          </p>
        </div>
      ) : (
        /* Regular White Card Dialog */
        <div 
          className="bg-white border border-gray-100 rounded-3xl w-full max-w-md overflow-hidden shadow-2xl flex flex-col animate-in scale-in duration-200"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header */}
          <div className="flex items-center justify-between px-6 py-4.5 border-b border-gray-50">
            <div>
              <h2 className="text-lg font-bold text-brand-forest">
                Add Study Source
              </h2>
            </div>
            <button 
              onClick={onClose}
              className="p-1.5 rounded-lg text-gray-400 hover:text-gray-600 hover:bg-gray-50 transition-all cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Content Form */}
          {interrupted ? (
            /* ── Upload interrupted: session kept, offer Resume ────────── */
            <div className="p-4 sm:p-6 space-y-4">
              <div className="p-4 bg-amber-50 border border-amber-100 rounded-2xl space-y-2 text-left">
                <div className="flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 text-amber-600" />
                  <h3 className="text-sm font-bold text-brand-forest">Upload interrupted</h3>
                </div>
                <p className="text-xs text-gray-500 leading-relaxed">
                  {interrupted.message}
                </p>
                <p className="text-[11px] text-gray-400">
                  {interrupted.session.filename} •{' '}
                  {interrupted.session.kind === 'multipart' && interrupted.session.totalParts
                    ? `${interrupted.session.completedParts.length} of ${interrupted.session.totalParts} parts uploaded`
                    : 'Ready to retry'}
                  {interrupted.failedPartNumbers.length > 0 &&
                    ` • failed part${interrupted.failedPartNumbers.length > 1 ? 's' : ''}: ${interrupted.failedPartNumbers.join(', ')}`}
                </p>
                <p className="text-[11px] text-gray-400">
                  Closing this window keeps your progress — select the same file again to resume.
                </p>
              </div>
              <div className="flex items-center justify-end gap-2.5 pt-1">
                <button
                  type="button"
                  onClick={handleDiscardInterrupted}
                  className="flex items-center gap-1.5 px-4 py-2.5 rounded-xl border border-rose-100 text-xs font-bold text-rose-600 hover:bg-rose-50 transition-all cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Discard upload
                </button>
                <button
                  type="button"
                  onClick={handleResume}
                  disabled={resuming}
                  className="flex items-center gap-1.5 px-5 py-2.5 rounded-xl bg-brand-green text-xs font-bold text-white hover:bg-brand-green/90 transition-all cursor-pointer disabled:opacity-40 active:scale-[0.98]"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  {resuming ? 'Resuming...' : 'Resume upload'}
                </button>
              </div>
            </div>
          ) : (
          <form onSubmit={handleUploadSubmit} className="p-4 sm:p-6 space-y-3 sm:space-y-4">
            {resumableSession && file && (
              <div className="p-3.5 bg-amber-50 border border-amber-100 rounded-2xl flex items-start gap-3 text-left">
                <AlertCircle className="w-4 h-4 shrink-0 text-amber-600 mt-0.5" />
                <div className="flex-1 min-w-0">
                  <p className="text-xs font-bold text-brand-forest">
                    Previous upload interrupted —{' '}
                    {resumableSession.kind === 'multipart' && resumableSession.totalParts
                      ? `${resumableSession.completedParts.length} of ${resumableSession.totalParts} parts already uploaded`
                      : 'ready to retry'}
                  </p>
                  <p className="text-[11px] text-gray-400 mt-0.5">
                    Resume picks up where it left off. Starting a new upload instead discards the interrupted one.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleResume}
                  disabled={resuming}
                  className="shrink-0 flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-brand-green text-[11px] font-bold text-white hover:bg-brand-green/90 transition-all cursor-pointer disabled:opacity-40"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  {resuming ? 'Resuming...' : 'Resume'}
                </button>
              </div>
            )}

            {/* Drag & Drop File Area */}
            {!file ? (
              <div 
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
                onClick={triggerFileSelect}
                className={`border-2 border-dashed rounded-2xl p-3.5 sm:p-5 flex flex-col items-center justify-center text-center cursor-pointer transition-all min-h-[85px] sm:min-h-[110px] ${
                  isDragOver 
                    ? 'border-brand-green bg-brand-green/5' 
                    : 'border-gray-200 hover:border-gray-300 hover:bg-gray-55/50'
                }`}
              >
                <input 
                  type="file" 
                  ref={fileInputRef}
                  onChange={handleFileChange}
                  accept="application/pdf, image/*"
                  className="hidden"
                />
                <div className="w-8 h-8 sm:w-10 sm:h-10 rounded-full bg-brand-green/10 text-brand-green flex items-center justify-center mb-1.5 sm:mb-2">
                  <Upload className="w-4 h-4 sm:w-5 h-5" />
                </div>
                <h3 className="font-bold text-xs text-brand-forest mb-0.5">
                  <span className="hidden sm:inline">Drag and drop your PDF (max {limitLabel}) or image here</span>
                  <span className="sm:hidden">Tap to upload PDF (max {limitLabel}) or image</span>
                </h3>
                <p className="text-[10px] text-gray-400 hidden sm:block">
                  Or click to browse files from your computer (PDFs must be under {limitLabel})
                </p>
              </div>
            ) : (
              <div className="border border-gray-100 rounded-2xl p-2.5 sm:p-3.5 flex items-center justify-between bg-gray-50/50">
                <div className="flex items-center gap-3">
                  <div className="p-2 bg-brand-green/10 text-brand-green rounded-xl">
                    <FileText className="w-4 h-4" />
                  </div>
                  <div className="text-left">
                    <p className="text-xs font-bold text-brand-forest line-clamp-1 max-w-[200px]">
                      {file.name}
                    </p>
                    <p className="text-[10px] text-gray-400">
                      {(file.size / (1024 * 1024)).toFixed(2)} MB • {file.type === 'application/pdf' ? 'PDF Document' : 'Image File'}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => { setFile(null); setResumableSession(null); }}
                  className="p-1 text-[10px] font-bold text-rose-600 hover:bg-rose-50 rounded-lg transition-all cursor-pointer"
                >
                  Remove
                </button>
              </div>
            )}

            {/* Form Fields */}
            <div className="space-y-3.5 text-left">
              <div className="space-y-1">
                <label className="text-[10px] font-bold uppercase tracking-wider text-brand-forest/60">
                  Notebook Title
                </label>
                <input 
                  type="text" 
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="e.g., Cellular Respiration Study Notes"
                  className="w-full rounded-xl border border-gray-200 bg-gray-50/50 py-2 sm:py-2.5 px-3.5 text-base sm:text-xs font-medium text-brand-forest focus:border-brand-green focus:bg-white focus:outline-none focus:ring-1 focus:ring-brand-green transition-all"
                />
              </div>

              <div className="space-y-1">
                <label className="text-[10px] font-bold uppercase tracking-wider text-brand-forest/60">
                  Subject
                </label>
                <input 
                  type="text" 
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  placeholder="e.g., Biology, Economics, General (Optional)"
                  className="w-full rounded-xl border border-gray-200 bg-gray-50/50 py-2 sm:py-2.5 px-3.5 text-base sm:text-xs font-medium text-brand-forest focus:border-brand-green focus:bg-white focus:outline-none focus:ring-1 focus:ring-brand-green transition-all"
                />
              </div>
            </div>

            {error && (
              <div className="p-3 bg-rose-50 border border-rose-100 text-rose-800 text-[11px] rounded-xl flex gap-2 items-start text-left animate-shake">
                <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            {/* Action buttons */}
            <div className="flex items-center justify-end gap-2.5 pt-1.5">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2.5 rounded-xl border border-gray-200 text-xs font-bold text-brand-forest hover:bg-gray-50 transition-all cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!file}
                className="flex items-center gap-1.5 px-5 py-2.5 rounded-xl bg-brand-green text-xs font-bold text-white hover:bg-brand-green/90 transition-all cursor-pointer disabled:opacity-40 disabled:bg-brand-green active:scale-[0.98]"
              >
                Add to Workspace
              </button>
            </div>
          </form>
          )}
        </div>
      )}
    </div>
  );
}

