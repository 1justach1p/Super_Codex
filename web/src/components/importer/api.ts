// Typed client for the conversation importer (contract: shared/import-types.ts).
import type { ExternalSessionPage, ExternalTranscript, ImportSessionsRequest, ImportSessionsResult, ImportSource } from '../../../../shared/import-types.ts';
import { ApiError, http } from '../../api.ts';
import { t } from '../../i18n/index.ts';
import { refusalText } from '../../servertext.ts';
import { reportError } from '../../store.ts';

const enc = encodeURIComponent;

export type SessionQuery = { source: string; q?: string; cwd?: string; offset?: number; limit?: number };

export const importApi = {
  sources: () => http.get<ImportSource[]>('/api/import/sources'),
  sessions: (p: SessionQuery) => http.get<ExternalSessionPage>(`/api/import/sessions${http.q(p)}`),
  transcript: (source: string, id: string) => http.get<ExternalTranscript>(`/api/import/sessions/${enc(source)}/${enc(id)}`),
  importSessions: (req: ImportSessionsRequest) => http.post<ImportSessionsResult>('/api/import/sessions', req),
  /** Sends the file itself as the request body. */
  importFile: (file: File, opts: { workspaceId?: string; duplicate?: boolean } = {}) =>
    http.request<ImportSessionsResult>('POST', `/api/import/file${http.q({ name: file.name, workspaceId: opts.workspaceId, duplicate: opts.duplicate ? 1 : undefined })}`, undefined, {
      body: file,
      type: file.type || 'application/octet-stream',
    }),
};

/** The server answers an unknown API route with a bare `404 Not found` (or 501): no importer there. */
function noRoute(e: ApiError): boolean {
  return e.status === 501 || (e.status === 404 && /^not found$/i.test(e.message.trim()));
}

/** A failed request in the user's language. A lost pairing sends the app back to the pairing screen. */
export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 401) reportError(e);
    if (e.message === 'NETWORK') return t('imp.err.network');
    if (noRoute(e)) return t('imp.err.unavailable');
    return e.message ? refusalText(e.code, e.message, t) : t('imp.err.http', { status: e.status });
  }
  return e instanceof Error ? e.message : String(e);
}

/** Errors after which further requests in the same run are pointless. */
export function isFatal(e: unknown): boolean {
  return e instanceof ApiError && (e.message === 'NETWORK' || e.status === 401 || noRoute(e));
}
