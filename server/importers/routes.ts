import type { ServerResponse } from 'node:http';
import type { ImportSessionsRequest } from '../../shared/import-types.ts';
import { readBody } from '../http.ts';
import type { Router } from '../http.ts';
import type { Runtime } from '../runtime.ts';
import { HttpError } from '../util.ts';
import { ImportService } from './service.ts';
import type { ImportEnv } from './types.ts';

const MAX_UPLOAD = 200 * 1024 * 1024;

/** Aborted when the client goes away before its answer is sent (it stopped the import or closed the dialog). */
function clientGone(res: ServerResponse): AbortSignal {
  const ctl = new AbortController();
  if (res.destroyed) ctl.abort();
  else
    res.once('close', () => {
      if (!res.writableEnded) ctl.abort();
    });
  return ctl.signal;
}

/** Routes for importing conversations from other harnesses (contract: shared/import-types.ts). */
export function registerImportRoutes(r: Router, deps: { runtime: Runtime; env?: ImportEnv }): ImportService {
  const svc = new ImportService(deps.runtime, { env: deps.env });
  const int = (v: string | null): number | undefined => (v === null || v === '' ? undefined : Number(v));

  r.get('/api/import/sources', () => svc.sources());

  r.get('/api/import/sessions', (c) =>
    svc.listSessions({ source: c.query.get('source'), q: c.query.get('q'), cwd: c.query.get('cwd'), offset: int(c.query.get('offset')), limit: int(c.query.get('limit')) }),
  );

  r.get('/api/import/sessions/:source/:id', (c) => svc.preview(c.params.source, c.params.id));

  r.post('/api/import/sessions', (c) => svc.importSessions((c.body ?? {}) as ImportSessionsRequest, { signal: clientGone(c.res) }));

  r.post(
    '/api/import/file',
    async (c) => {
      const name = String(c.query.get('name') ?? 'conversation').slice(0, 300);
      const signal = clientGone(c.res);
      const buf = await readBody(c.req, MAX_UPLOAD);
      if (!buf.length) throw new HttpError(400, 'The file is empty');
      return svc.importFile(name, buf, { workspaceId: c.query.get('workspaceId') || undefined, duplicate: c.query.get('duplicate') === '1' || c.query.get('duplicate') === 'true', signal });
    },
    { raw: true },
  );

  return svc;
}
