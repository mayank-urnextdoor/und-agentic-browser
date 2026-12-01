/**
 * PDF text extraction off the main thread. `extractPdfText` is synchronous and bounded (see
 * pdf-text.ts), but a server (`und mcp`, `und serve`) should never stall on a hostile file at
 * all: `extractPdfTextIsolated` runs it in a worker thread with a heap cap and a hard timeout,
 * so the event loop keeps answering (MCP ping, other sessions) while a PDF is read.
 *
 * Run from TypeScript sources (tests), where no compiled worker file exists, it falls back to
 * the in-process extraction, which is still bounded by the same limits.
 */
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import type { PdfLimits, PdfText } from './pdf-text.js';
import { DEFAULT_PDF_LIMITS, extractPdfText } from './pdf-text.js';

interface Job {
  undPdfText: true;
  bytes: Uint8Array;
  limits: Partial<PdfLimits>;
}

if (!isMainThread && parentPort && (workerData as Job | undefined)?.undPdfText === true) {
  const job = workerData as Job;
  parentPort.postMessage(extractPdfText(job.bytes, job.limits));
}

export interface IsolatedPdfOptions {
  /** Limits for the extraction itself. */
  limits?: Partial<PdfLimits>;
  /** Hard limit for the worker (start-up included). Default: the time limit + 3 s. */
  timeoutMs?: number;
  /** Heap cap for the worker, MB. Default 256. */
  maxHeapMb?: number;
}

/** `extractPdfText` in a worker thread with a heap cap and a hard timeout. Never throws. */
export async function extractPdfTextIsolated(input: Uint8Array, opts: IsolatedPdfOptions = {}): Promise<PdfText> {
  const limits = opts.limits ?? {};
  const self = import.meta.url;
  if (!self.startsWith('file:') || !fileURLToPath(self).endsWith('.js')) {
    try {
      return extractPdfText(input, limits);
    } catch (err) {
      return { pages: [], encrypted: false, truncated: `could not read the file: ${(err as Error).message}` };
    }
  }
  const timeoutMs = opts.timeoutMs ?? (limits.maxMs ?? DEFAULT_PDF_LIMITS.maxMs) + 3000;
  return new Promise<PdfText>((resolve) => {
    let done = false;
    let worker: Worker | undefined;
    const finish = (r: PdfText) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
      void worker?.terminate().catch(() => undefined);
    };
    const timer = setTimeout(() => finish({ pages: [], encrypted: false, truncated: `took longer than ${timeoutMs} ms` }), timeoutMs);
    try {
      const job: Job = { undPdfText: true, bytes: input, limits };
      worker = new Worker(new URL(self), {
        workerData: job,
        resourceLimits: { maxOldGenerationSizeMb: opts.maxHeapMb ?? 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
        stdout: true,
        stderr: true,
      });
    } catch (err) {
      finish({ pages: [], encrypted: false, truncated: `could not start the PDF reader: ${(err as Error).message}` });
      return;
    }
    const w = worker;
    w.once('message', (r: PdfText) => finish(r));
    w.once('error', (err: Error & { code?: string }) =>
      finish({ pages: [], encrypted: false, truncated: err.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'needed more memory than allowed' : `could not read the file: ${err.message}` }),
    );
    w.once('exit', () => finish({ pages: [], encrypted: false, truncated: 'the PDF reader stopped' }));
  });
}
