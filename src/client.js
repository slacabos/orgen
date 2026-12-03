import { decodeBase64, imageMediaType, referenceImageType, validateMp3 } from './media.js';

const apiUrl = 'https://openrouter.ai/api/v1';
const defaultImageModel = 'bytedance-seed/seedream-5-5';
const clipModel = 'google/lyria-3-clip-preview';
const fullModel = 'google/lyria-3-pro-preview';

export function validateImageOptions({ model = defaultImageModel, resolution, background }) {
  if (typeof model !== 'string' || !model.trim()) throw new Error('Specify an image model ID.');
  if (resolution !== undefined && !['1K', '1.5K', '2K', '4K'].includes(resolution)) {
    throw new Error('Resolution must be 1K, 1.5K, 2K, or 4K.');
  }
  if (resolution === '4K' && model === defaultImageModel) {
    throw new Error('For 4K, specify a compatible model, such as sourceful/riverflow-v2.6-pro.');
  }
  if (background !== undefined && !['auto', 'opaque', 'transparent'].includes(background)) {
    throw new Error('Background must be auto, opaque, or transparent.');
  }
}

function validatePrompt(prompt) {
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('Provide a text prompt.');
}

function providerError(message, apiKey) {
  if (typeof message !== 'string') return '';
  return message.replaceAll(apiKey, '[redacted]')
    .replace(/[A-Za-z0-9+/=_-]{64,}/g, '[redacted]')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .trim()
    .slice(0, 300);
}

function mentionsRecitation(value) {
  return typeof value === 'string' && /\brecitation\b/i.test(value);
}

function rawProviderRecitation(raw) {
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return mentionsRecitation(raw);
    }
  }
  return [
    raw,
    raw?.error?.code,
    raw?.error?.message,
    raw?.candidates?.[0]?.finishReason,
    raw?.promptFeedback?.blockReason,
  ].some(mentionsRecitation);
}

function providerErrorDetails(error, apiKey, choice) {
  const reasons = [
    choice?.native_finish_reason,
    error?.metadata?.provider_code,
    error?.code,
    error?.metadata?.error_type,
    choice?.finish_reason,
  ];
  const message = providerError(error?.message, apiKey);
  const recitation = reasons.some(mentionsRecitation) || mentionsRecitation(error?.message) ||
    rawProviderRecitation(error?.metadata?.raw);
  const reason = recitation ? 'RECITATION' : reasons.find((value) =>
    typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/i.test(value) && !/^(error|stop)$/i.test(value));
  return [reason && `[${providerError(reason, apiKey)}]`, message].filter(Boolean).join(' ');
}

async function* sseData(body) {
  if (!body) throw new Error('OpenRouter returned no audio stream.');
  let pending = '';
  let data = [];
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    for (const line of lines) {
      if (line.startsWith('data:')) {
        data.push(line.slice(5).trim());
      } else if (line.trim() === '' && data.length) {
        yield data.join('\n');
        data = [];
      }
    }
  }
  if (pending.startsWith('data:')) data.push(pending.slice(5).trim());
  if (data.length) yield data.join('\n');
}

async function readMusic(response, apiKey, requestedModel) {
  const fragments = [];
  let model = requestedModel;
  let costUsd = null;
  for await (const event of sseData(response.body)) {
    if (!event) continue;
    if (event === '[DONE]') {
      const bytes = decodeBase64(fragments.join(''), 'audio');
      validateMp3(bytes);
      return { bytes, mediaType: 'audio/mpeg', model, costUsd };
    }
    let chunk;
    try {
      chunk = JSON.parse(event);
    } catch {
      throw new Error('OpenRouter returned an invalid audio stream event.');
    }
    const choice = chunk?.choices?.[0];
    const error = chunk?.error ?? choice?.error;
    const finishReason = choice?.finish_reason;
    if (error || finishReason === 'error' || finishReason === 'content_filter' ||
        mentionsRecitation(finishReason) || mentionsRecitation(choice?.native_finish_reason)) {
      const details = providerErrorDetails(error, apiKey, choice);
      throw requestError('PROVIDER_ERROR', `OpenRouter audio generation failed.${details ? ` ${details}` : ''}`);
    }
    const cost = chunk?.usage?.cost;
    if (Number.isFinite(cost)) costUsd = cost;
    if (typeof chunk?.model === 'string' && chunk.model.trim()) model = chunk.model;
    const fragment = choice?.delta?.audio?.data;
    if (typeof fragment === 'string') fragments.push(fragment);
  }
  throw new Error('The OpenRouter audio stream ended before completion.');
}

function requestError(code, message, properties) {
  return Object.assign(new Error(message), { code, ...properties });
}

function retryAfterHeader(response) {
  const value = response.headers.get('retry-after');
  if (value === null) return;
  if (/^\d{1,15}$/.test(value)) return value;
  if (/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) return value;
}

export function validateTimeout(timeoutMs) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error('The timeout must be a positive integer no greater than 2147483647 milliseconds.');
  }
}

export function createClient({ apiKey, fetchImpl = fetch, timeoutMs = 180_000 } = {}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) throw new Error('An OpenRouter API key is required.');
  validateTimeout(timeoutMs);

  async function request(endpoint, payload, readResponse, callerSignal) {
    const deadline = AbortSignal.timeout(timeoutMs);
    const cancellation = new AbortController();
    const abort = () => cancellation.abort();
    if (callerSignal?.aborted) abort();
    else callerSignal?.addEventListener('abort', abort, { once: true });
    const signal = AbortSignal.any([cancellation.signal, deadline]);
    try {
      signal.throwIfAborted();
      let response;
      try {
        response = await fetchImpl(`${apiUrl}/${endpoint}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          redirect: 'error',
          body: JSON.stringify(payload),
          signal,
        });
      } catch {
        throw requestError('NETWORK_ERROR', 'Could not connect to OpenRouter.');
      }

      if (!response.ok) {
        const result = await response.json().catch(() => {});
        const details = providerErrorDetails(result?.error, key);
        const { status } = response;
        const code = status === 429 ? 'RATE_LIMITED' : status >= 500 ? 'PROVIDER_ERROR' : 'HTTP_ERROR';
        const retryAfter = retryAfterHeader(response);
        const message = `OpenRouter returned HTTP ${status}.${status === 429 ? ' Rate limit reached.' : ''}`;
        throw requestError(code, message + (details ? ` ${details}` : ''), {
          status,
          ...(retryAfter ? { retryAfter } : {}),
        });
      }
      const result = await readResponse(response);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (signal.aborted) {
        if (signal.reason === deadline.reason) {
          throw requestError('TIMEOUT', `The OpenRouter request timed out after ${timeoutMs} ms.`);
        }
        throw requestError('ABORTED', 'The OpenRouter request was cancelled.');
      }
      if (error instanceof TypeError) {
        throw requestError('NETWORK_ERROR', 'The OpenRouter connection closed before completion.');
      }
      throw error;
    } finally {
      callerSignal?.removeEventListener('abort', abort);
    }
  }

  return {
    async generateImage({ prompt, model = defaultImageModel, aspectRatio, resolution, background, referenceImage, signal }) {
      validatePrompt(prompt);
      validateImageOptions({ model, resolution, background });
      const transparent = background === 'transparent';
      let inputReferences;
      if (referenceImage !== undefined) {
        const mediaType = referenceImageType(referenceImage);
        const base64 = Buffer.from(referenceImage).toString('base64');
        inputReferences = [{ type: 'image_url', image_url: { url: `data:${mediaType};base64,${base64}` } }];
      }
      return request('images', {
        model,
        prompt,
        n: 1,
        aspect_ratio: aspectRatio,
        resolution,
        background,
        output_format: transparent ? 'png' : undefined,
        input_references: inputReferences,
      }, async (response) => {
        const result = await response.json().catch(() => {
          throw new Error('OpenRouter returned an invalid image response.');
        });
        if (result?.error) {
          const message = providerError(result.error.message, key);
          const details = message ? ` ${message}` : '';
          throw requestError('PROVIDER_ERROR', `OpenRouter image generation failed.${details}`);
        }
        const image = result?.data?.[0];
        const bytes = decodeBase64(image?.b64_json, 'image');
        const cost = result.usage?.cost;
        return {
          bytes,
          mediaType: imageMediaType(bytes, image.media_type, transparent),
          model: typeof result.model === 'string' && result.model.trim() ? result.model : model,
          costUsd: Number.isFinite(cost) ? cost : null,
        };
      }, signal);
    },

    async generateMusic({ prompt, full = false, signal }) {
      validatePrompt(prompt);
      const model = full ? fullModel : clipModel;
      return request('chat/completions', {
        model,
        messages: [{ role: 'user', content: prompt }],
        modalities: ['text', 'audio'],
        audio: { format: 'mp3' },
        stream: true,
      }, (response) => readMusic(response, key, model), signal);
    },
  };
}
