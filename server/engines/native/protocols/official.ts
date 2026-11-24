import type { ModelInfo, Provider, Settings } from '../../../../shared/types.ts';
import { ProviderError, errorFromResponse, httpRequest } from '../../../net.ts';
import type { HttpStreamOptions } from '../../../net.ts';
import { abortError, isAbort } from '../../../util.ts';
import type { ModelRequest, StreamEvent } from './types.ts';

export interface OfficialAccess {
  accessToken: string;
  project?: string;
}

export interface OfficialProtocolAdapter {
  stream(req: ModelRequest, access: OfficialAccess): AsyncGenerator<StreamEvent>;
  listModels(provider: Provider, settings: Settings, access: OfficialAccess, signal?: AbortSignal): Promise<ModelInfo[]>;
}

export function officialBearer({ accessToken }: OfficialAccess): string {
  if (!accessToken || /\s/.test(accessToken)) throw new ProviderError('AUTH', 'Invalid OAuth access token.');
  return `Bearer ${accessToken}`;
}

export function redactOfficialToken({ accessToken }: OfficialAccess): (text: string) => string {
  return (text) => accessToken ? text.replaceAll(accessToken, '[REDACTED]') : text;
}

export function redactOfficialError(error: unknown, access: OfficialAccess): Error {
  if (isAbort(error)) return abortError();
  const redact = redactOfficialToken(access);
  const detail = error instanceof Error ? error.message : typeof error === 'string' ? error : 'The OAuth provider request failed.';
  const message = redact(detail);
  if (!(error instanceof ProviderError)) return new Error(message);
  return new ProviderError(error.code, message, {
    status: error.status,
    retryable: error.retryable,
    retryAfterMs: error.retryAfterMs,
    body: error.body === undefined ? undefined : redact(error.body),
    providerCode: error.providerCode === undefined ? undefined : redact(error.providerCode),
    requestId: error.requestId === undefined ? undefined : redact(error.requestId),
  });
}

export async function officialRequest(opts: HttpStreamOptions, access: OfficialAccess): Promise<Response> {
  const res = await httpRequest({
    ...opts,
    headers: { ...opts.headers, authorization: officialBearer(access) },
    redirect: 'error',
  });
  if (!res.ok) throw await errorFromResponse(res, redactOfficialToken(access));
  return res;
}

export async function officialJson<T>(opts: HttpStreamOptions, access: OfficialAccess): Promise<T> {
  const res = await officialRequest(opts, access);
  try {
    return (await res.json()) as T;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new ProviderError('INVALID_REQUEST', 'The OAuth model catalog was not valid JSON.');
  }
}
