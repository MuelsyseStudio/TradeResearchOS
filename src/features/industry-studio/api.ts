import type {
  CreateStudioRequest,
  DeleteStudioResponse,
  EnrichFundamentalsResponse,
  GetStudioResponse,
  IndustryStudioProject,
  IngestExtractRequest,
  IngestExtractResponse,
  ListStudiosResponse,
  MergeApplyResponse,
  MergeDecision,
  MergeDismissResponse,
  PromoteCommitRequest,
  PromoteCommitResponse,
  PromotePreviewRequest,
  PromotePreviewResponse,
  ScanPdfRequest,
  ScanPdfResponse,
  UploadChainImageRequest,
  UploadChainImageResponse,
} from './types';

const BASE = '/api/industry-studio';

export class StudioApiError extends Error {
  status: number;
  code?: string;
  data?: Record<string, unknown>;

  constructor(message: string, status: number, code?: string, data?: Record<string, unknown>) {
    super(message);
    this.name = 'StudioApiError';
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

export function isStudioConflictError(err: unknown): boolean {
  return err instanceof StudioApiError && err.status === 409;
}

function isEnUi(): boolean {
  return typeof document !== 'undefined' && document.documentElement.getAttribute('lang') === 'en';
}

function tx(zh: string, en: string): string {
  return isEnUi() ? en : zh;
}

async function requestStudioJson<T>(
  url: string,
  options?: RequestInit & { timeoutMs?: number }
): Promise<T> {
  const { timeoutMs = 30000, ...fetchOpts } = options || {};
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-SRW-Client': 'workbench',
    ...((fetchOpts.headers as Record<string, string>) || {}),
  };

  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
  const externalSignal = fetchOpts.signal;
  const onExternalAbort = () => timeoutController.abort();
  if (externalSignal) {
    if (externalSignal.aborted) timeoutController.abort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    const resp = await fetch(url, {
      ...fetchOpts,
      headers,
      signal: timeoutController.signal,
    });
    const rawText = await resp.text();
    let data: Record<string, unknown> = {};
    if (rawText) {
      try {
        data = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        if (!resp.ok) {
          throw new StudioApiError(
            tx(
              `产业链工作台接口异常（状态码 ${resp.status}），请检查本地服务状态`,
              `Industry Studio API error (HTTP ${resp.status}). Please check local service status.`
            ),
            resp.status
          );
        }
        throw new Error(
          tx('产业链工作台返回格式异常，请稍后重试', 'Invalid response format from Industry Studio. Please retry.')
        );
      }
    }

    if (!resp.ok) {
      if (resp.status === 402 && data?.code === 'UPGRADE_REQUIRED' && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('srw-upgrade-required', { detail: data }));
      }
      const msg =
        (typeof data?.message === 'string' && data.message) ||
        (typeof data?.error === 'string' && data.error) ||
        tx(`请求失败 (${resp.status})`, `Request failed (${resp.status})`);
      throw new StudioApiError(
        msg,
        resp.status,
        typeof data?.code === 'string' ? data.code : undefined,
        data
      );
    }

    return data as T;
  } catch (err: unknown) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      if (externalSignal?.aborted) throw err;
      throw new Error(
        tx(
          `请求超时（>${Math.round(timeoutMs / 1000)}s），文档较大或模型响应较慢，请稍后重试`,
          `Request timed out (>${Math.round(timeoutMs / 1000)}s). Document is large or model response is slow.`
        )
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}

export const industryStudioApi = {
  // 1. GET /api/industry-studio/list
  listProjects(): Promise<ListStudiosResponse> {
    return requestStudioJson<ListStudiosResponse>(`${BASE}/list`, {
      method: 'GET',
      timeoutMs: 25000,
    });
  },

  // 2. GET /api/industry-studio/:id
  getProject(id: string): Promise<GetStudioResponse> {
    return requestStudioJson<GetStudioResponse>(`${BASE}/${encodeURIComponent(id)}`, {
      method: 'GET',
      timeoutMs: 25000,
    });
  },

  // 3. POST /api/industry-studio/create
  createProject(payload: CreateStudioRequest): Promise<GetStudioResponse> {
    return requestStudioJson<GetStudioResponse>(`${BASE}/create`, {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 30000,
    });
  },

  // 4. PUT /api/industry-studio/:id
  saveProject(
    id: string,
    project: Partial<IndustryStudioProject>,
    markEditedByUser = true
  ): Promise<GetStudioResponse> {
    return requestStudioJson<GetStudioResponse>(`${BASE}/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify({ project, markEditedByUser }),
      timeoutMs: 30000,
    });
  },

  // 5. DELETE /api/industry-studio/:id
  deleteProject(id: string): Promise<DeleteStudioResponse> {
    return requestStudioJson<DeleteStudioResponse>(`${BASE}/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      timeoutMs: 25000,
    });
  },

  // 6. POST /api/industry-studio/:id/scan-pdf
  scanPdf(id: string, payload: ScanPdfRequest): Promise<ScanPdfResponse> {
    return requestStudioJson<ScanPdfResponse>(`${BASE}/${encodeURIComponent(id)}/scan-pdf`, {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 180000,
    });
  },

  // 7. POST /api/industry-studio/:id/ingest-extract
  ingestExtract(id: string, payload: IngestExtractRequest): Promise<IngestExtractResponse> {
    return requestStudioJson<IngestExtractResponse>(
      `${BASE}/${encodeURIComponent(id)}/ingest-extract`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
        timeoutMs: 300000,
      }
    );
  },

  // 8. POST /api/industry-studio/:id/merge-apply
  mergeApply(
    id: string,
    proposalId: string,
    decisions: Record<string, MergeDecision>,
    expectedProjectUpdatedAt?: string,
    confirmedConflictIds?: string[]
  ): Promise<MergeApplyResponse> {
    return requestStudioJson<MergeApplyResponse>(
      `${BASE}/${encodeURIComponent(id)}/merge-apply`,
      {
        method: 'POST',
        body: JSON.stringify({
          proposalId,
          decisions,
          ...(expectedProjectUpdatedAt ? { expectedProjectUpdatedAt } : {}),
          ...(confirmedConflictIds && confirmedConflictIds.length > 0
            ? { confirmedConflictIds }
            : {}),
        }),
        timeoutMs: 30000,
      }
    );
  },

  // 9. POST /api/industry-studio/:id/merge-dismiss
  mergeDismiss(id: string, proposalId: string): Promise<MergeDismissResponse> {
    return requestStudioJson<MergeDismissResponse>(
      `${BASE}/${encodeURIComponent(id)}/merge-dismiss`,
      {
        method: 'POST',
        body: JSON.stringify({ proposalId }),
        timeoutMs: 25000,
      }
    );
  },

  // 10. POST /api/industry-studio/:id/enrich-fundamentals
  enrichFundamentals(id: string, tickers?: string[]): Promise<EnrichFundamentalsResponse> {
    return requestStudioJson<EnrichFundamentalsResponse>(
      `${BASE}/${encodeURIComponent(id)}/enrich-fundamentals`,
      {
        method: 'POST',
        body: JSON.stringify(tickers && tickers.length > 0 ? { tickers } : {}),
        timeoutMs: 180000,
      }
    );
  },

  // 11. POST /api/industry-studio/:id/images/upload
  uploadImage(id: string, payload: UploadChainImageRequest): Promise<UploadChainImageResponse> {
    return requestStudioJson<UploadChainImageResponse>(
      `${BASE}/${encodeURIComponent(id)}/images/upload`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
        timeoutMs: payload.runVision ? 180000 : 45000,
      }
    );
  },

  // 12. DELETE /api/industry-studio/:id/images/:imageId
  deleteImage(id: string, imageId: string): Promise<GetStudioResponse> {
    return requestStudioJson<GetStudioResponse>(
      `${BASE}/${encodeURIComponent(id)}/images/${encodeURIComponent(imageId)}`,
      {
        method: 'DELETE',
        timeoutMs: 25000,
      }
    );
  },

  // 13. GET /api/industry-studio/:id/images/:imageId
  getImageUrl(id: string, imageId: string): string {
    return `${BASE}/${encodeURIComponent(id)}/images/${encodeURIComponent(imageId)}`;
  },

  // 14. POST /api/industry-studio/:id/promote/preview
  promotePreview(id: string, payload: PromotePreviewRequest): Promise<PromotePreviewResponse> {
    return requestStudioJson<PromotePreviewResponse>(
      `${BASE}/${encodeURIComponent(id)}/promote/preview`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
        timeoutMs: 45000,
      }
    );
  },

  // 15. POST /api/industry-studio/:id/promote/commit
  promoteCommit(id: string, payload: PromoteCommitRequest): Promise<PromoteCommitResponse> {
    return requestStudioJson<PromoteCommitResponse>(
      `${BASE}/${encodeURIComponent(id)}/promote/commit`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
        timeoutMs: 45000,
      }
    );
  },
};

export function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () =>
      reject(new Error(tx(`读取文件失败: ${file.name}`, `Failed to read file: ${file.name}`)));
    reader.readAsDataURL(file);
  });
}

export function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () =>
      reject(new Error(tx(`读取文本文件失败: ${file.name}`, `Failed to read text file: ${file.name}`)));
    reader.readAsText(file, 'utf-8');
  });
}

export function isImageFileLike(file: File): boolean {
  if (file.type && /^image\/(png|jpeg|jpg|webp)$/i.test(file.type)) return true;
  return /\.(png|jpe?g|webp)$/i.test(file.name || '');
}

export function isPdfFileLike(file: File): boolean {
  if (file.type === 'application/pdf') return true;
  return /\.pdf$/i.test(file.name || '');
}

export function isDocxFileLike(file: File): boolean {
  return /\.docx$/i.test(file.name || '');
}

export function parsePageRangeSpec(raw: string, maxPage?: number | null): number[] {
  const out: number[] = [];
  for (const token of String(raw || '')
    .trim()
    .split(/[,，、;\s]+/)) {
    if (!token) continue;
    if (token.includes('-')) {
      const [aStr, bStr] = token.split('-', 2);
      const a = Number(aStr);
      const b = Number(bStr);
      if (Number.isInteger(a) && Number.isInteger(b) && a >= 1 && b >= a && b - a <= 30) {
        for (let p = a; p <= b; p++) {
          if (!maxPage || p <= maxPage) out.push(p);
        }
      }
    } else {
      const p = Number(token);
      if (Number.isInteger(p) && p >= 1 && (!maxPage || p <= maxPage)) {
        out.push(p);
      }
    }
  }
  return Array.from(new Set(out)).sort((a, b) => a - b).slice(0, 16);
}
