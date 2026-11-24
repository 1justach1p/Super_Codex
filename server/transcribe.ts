import { FormData, fetch as undiciFetch } from 'undici';
import type { Provider, Settings } from '../shared/types.ts';
import { USER_AGENT, endpointCandidates } from './engines/native/protocols/common.ts';
import { dispatcherFor } from './net.ts';
import type { ProviderRegistry } from './providers/registry.ts';
import { HttpError, errMessage } from './util.ts';

// Speech-to-text for dictation where the browser has no speech recognition of its own
// (the desktop shell, some mobile browsers). Uses the OpenAI-style transcription endpoint
// of a configured provider.

const DEFAULT_MODELS = ['gpt-transcribe', 'whisper-1'];

function pickProvider(registry: ProviderRegistry, settings: Settings): Provider | undefined {
  const usable = (p: Provider) => p.enabled && !!p.apiKey && !!p.baseUrl && (p.type === 'openai-responses' || p.type === 'openai-chat');
  const chosen = settings.voice?.providerId ? registry.get(settings.voice.providerId) : undefined;
  if (chosen && usable(chosen)) return chosen;
  const all = registry.list().filter(usable);
  // Prefer OpenAI itself, which is known to offer the endpoint.
  return all.find((p) => /(^|\.)openai\.com$/i.test(hostOf(p.baseUrl))) ?? all[0];
}

function hostOf(url?: string): string {
  try {
    return new URL(url ?? '').hostname;
  } catch {
    return '';
  }
}

function extensionFor(mediaType: string): string {
  if (/ogg/.test(mediaType)) return 'ogg';
  if (/mp4|m4a|aac/.test(mediaType)) return 'm4a';
  if (/mpeg|mp3/.test(mediaType)) return 'mp3';
  if (/wav/.test(mediaType)) return 'wav';
  return 'webm';
}

export async function transcribe(registry: ProviderRegistry, settings: Settings, audio: Buffer, mediaType: string, language?: string): Promise<{ text: string; provider: string; model: string }> {
  const provider = pickProvider(registry, settings);
  if (!provider) throw new HttpError(400, 'No provider with an OpenAI-style transcription endpoint is configured.', 'NO_VOICE_PROVIDER');
  const models = settings.voice?.model?.trim() ? [settings.voice.model.trim()] : DEFAULT_MODELS;
  const urls = endpointCandidates(provider.baseUrl!, 'audio/transcriptions');
  let lastError = 'Transcription failed';
  for (const model of models) {
    for (const url of urls) {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(audio)], { type: mediaType || 'audio/webm' }), `speech.${extensionFor(mediaType)}`);
      form.append('model', model);
      if (language) form.append('language', language);
      let res;
      try {
        res = await undiciFetch(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${provider.apiKey}`, 'user-agent': USER_AGENT, ...(provider.headers ?? {}) },
          body: form,
          dispatcher: dispatcherFor(settings, provider),
          signal: AbortSignal.timeout(90_000),
        });
      } catch (e) {
        throw new HttpError(502, `Cannot reach ${hostOf(provider.baseUrl)}: ${errMessage(e)}`);
      }
      if (res.ok) {
        const body = (await res.json().catch(() => ({}))) as { text?: string };
        return { text: (body.text ?? '').trim(), provider: provider.name, model };
      }
      const detail = await res.text().catch(() => '');
      try {
        lastError = (JSON.parse(detail) as { error?: { message?: string } }).error?.message ?? detail.slice(0, 300);
      } catch {
        lastError = detail.slice(0, 300) || `HTTP ${res.status}`;
      }
      if (res.status === 401 || res.status === 403) throw new HttpError(502, `${provider.name}: ${lastError}`);
      // 404/405: try the other URL shape; 400: probably an unknown model, try the next one.
      if (res.status !== 404 && res.status !== 405) break;
    }
  }
  throw new HttpError(502, `${provider.name}: ${lastError}`, 'TRANSCRIBE_FAILED');
}
