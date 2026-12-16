export const DEFAULT_PROVIDER_URLS = Object.freeze({
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  openai: 'https://api.openai.com/v1',
  groq: 'https://api.groq.com/openai/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  ollama: 'http://localhost:11434/v1'
});

export const SUPPORTED_PROVIDERS = new Set(Object.keys(DEFAULT_PROVIDER_URLS));

const PROVIDER_URL_TO_NAME = new Map(
  Object.entries(DEFAULT_PROVIDER_URLS).map(([name, url]) => [normalizeBaseUrl(url), name])
);

const ROUTE_PREFIX_RE = /^\/([a-z0-9_-]+)(\/v1\/(?:chat\/completions|models))$/i;
const OPENROUTER_TAG_SUFFIX_RE = /:(free|nitro|extended|floor|online)$/i;

/**
 * Strip trailing slashes from an upstream base URL for consistent comparison.
 * @param {unknown} rawUrl
 * @returns {string}
 */
export function normalizeBaseUrl(rawUrl) {
  return typeof rawUrl === 'string' ? rawUrl.trim().replace(/\/+$/, '') : '';
}

/**
 * Parse incoming proxy route path, supporting `/v1/*` and `/<provider>/v1/*`.
 * @param {string} pathname
 * @returns {{ routeProvider: string | null, endpoint: 'chat_completions' | 'models', openAiPath: string } | null}
 */
export function parseProxyRoute(pathname) {
  if (pathname === '/v1/chat/completions') {
    return { routeProvider: null, endpoint: 'chat_completions', openAiPath: '/v1/chat/completions' };
  }
  if (pathname === '/v1/models') {
    return { routeProvider: null, endpoint: 'models', openAiPath: '/v1/models' };
  }

  const match = ROUTE_PREFIX_RE.exec(pathname);
  if (!match) {
    return null;
  }

  const provider = match[1].toLowerCase();
  if (!SUPPORTED_PROVIDERS.has(provider)) {
    return null;
  }

  const openAiPath = match[2].toLowerCase();
  return {
    routeProvider: provider,
    endpoint: openAiPath === '/v1/models' ? 'models' : 'chat_completions',
    openAiPath
  };
}

/**
 * Extract raw token from an `Authorization` header (`Bearer <token>` or raw token).
 * @param {string | string[] | undefined} rawAuth
 * @returns {string}
 */
export function extractBearerToken(rawAuth) {
  const value = Array.isArray(rawAuth) ? rawAuth[0] || '' : typeof rawAuth === 'string' ? rawAuth : '';
  const trimmed = value.trim();
  if (!trimmed) {
    return '';
  }
  const match = /^Bearer\s+(.+)$/i.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

/**
 * Detect upstream provider from well-known API key prefixes.
 * Returns `{ provider }` or `{ provider: null, unsupported, reason }` for unsupported formats like Anthropic.
 * @param {string} apiKey
 * @returns {{ provider: string | null, unsupported?: string, reason?: string } | null}
 */
export function detectProviderFromApiKey(apiKey) {
  if (typeof apiKey !== 'string') {
    return null;
  }
  const token = apiKey.trim();
  if (!token) {
    return null;
  }

  if (token.startsWith('sk-ant-')) {
    return {
      provider: null,
      unsupported: 'anthropic',
      reason:
        'Anthropic API keys (sk-ant-*) use the /v1/messages format, which is not OpenAI-compatible. Use an OpenAI-compatible provider key (Gemini, OpenAI, Groq, OpenRouter, or Ollama) or an OpenRouter key for Claude models.'
    };
  }
  if (token.startsWith('sk-or-')) {
    return { provider: 'openrouter' };
  }
  if (token.startsWith('gsk_')) {
    return { provider: 'groq' };
  }
  if (token.startsWith('AIza')) {
    return { provider: 'gemini' };
  }
  if (token.startsWith('sk-')) {
    return { provider: 'openai' };
  }
  if (token.toLowerCase() === 'ollama') {
    return { provider: 'ollama' };
  }

  return null;
}

/**
 * Conservatively infer provider from model name when no explicit provider or key prefix matched.
 * Leaves slash-delimited OpenRouter model IDs untouched.
 * @param {unknown} model
 * @returns {string | null}
 */
export function detectProviderFromModel(model) {
  if (typeof model !== 'string') {
    return null;
  }
  const normalized = model.trim().toLowerCase();
  if (!normalized || normalized.includes('/')) {
    return null;
  }

  if (normalized.startsWith('gemini-')) {
    return 'gemini';
  }
  if (normalized.startsWith('gpt-') || /^o[134](?:-|$)/.test(normalized) || normalized === 'chatgpt-4o-latest') {
    return 'openai';
  }
  if (normalized.includes(':') && !OPENROUTER_TAG_SUFFIX_RE.test(normalized)) {
    return 'ollama';
  }

  return null;
}

/**
 * Infer whether a configured base URL corresponds to one of the built-in providers.
 * @param {string} baseUrl
 * @param {Record<string, string>} providerUrls
 * @returns {string | null}
 */
export function inferDefaultProviderName(baseUrl, providerUrls = DEFAULT_PROVIDER_URLS) {
  const normalized = normalizeBaseUrl(baseUrl);
  for (const provider of SUPPORTED_PROVIDERS) {
    if (normalizeBaseUrl(providerUrls[provider]) === normalized) {
      return provider;
    }
  }
  return PROVIDER_URL_TO_NAME.get(normalized) ?? null;
}

/**
 * Build merged provider URL map from defaults, environment, and explicit options.
 * @param {Record<string, string | undefined>} [env]
 * @param {Record<string, string | undefined>} [overrides]
 */
export function buildProviderUrls(env = process.env, overrides = {}) {
  return {
    gemini: normalizeBaseUrl(
      overrides.gemini || env.GEMINI_UPSTREAM_BASE_URL || DEFAULT_PROVIDER_URLS.gemini
    ),
    openai: normalizeBaseUrl(
      overrides.openai || env.OPENAI_UPSTREAM_BASE_URL || DEFAULT_PROVIDER_URLS.openai
    ),
    groq: normalizeBaseUrl(
      overrides.groq || env.GROQ_UPSTREAM_BASE_URL || DEFAULT_PROVIDER_URLS.groq
    ),
    openrouter: normalizeBaseUrl(
      overrides.openrouter || env.OPENROUTER_UPSTREAM_BASE_URL || DEFAULT_PROVIDER_URLS.openrouter
    ),
    ollama: normalizeBaseUrl(
      overrides.ollama || env.OLLAMA_UPSTREAM_BASE_URL || DEFAULT_PROVIDER_URLS.ollama
    )
  };
}

/**
 * Resolve upstream provider target for `/v1/*` and `/<provider>/v1/*` requests.
 * Preserves SSRF safety by resolving strictly to configured/built-in provider URLs.
 */
export function resolveProviderTarget({
  routeProvider = null,
  headerProvider = undefined,
  incomingAuthHeader = '',
  model = '',
  mockUpstream = false,
  mockUpstreamUrl = '',
  demoOverride = undefined,
  upstreamBaseUrl = DEFAULT_PROVIDER_URLS.gemini,
  upstreamApiKey = '',
  providerUrls = DEFAULT_PROVIDER_URLS,
  providerApiKeys = {},
  autoRouteProviders = true
} = {}) {
  const incomingToken = extractBearerToken(incomingAuthHeader);
  const extraSecrets = [];
  if (upstreamApiKey) extraSecrets.push(upstreamApiKey);
  if (incomingToken && incomingToken.length >= 4) extraSecrets.push(incomingToken);

  let normalizedHeaderProvider = null;
  if (headerProvider !== undefined) {
    const raw = Array.isArray(headerProvider) ? headerProvider.join(',') : String(headerProvider);
    const trimmed = raw.trim().toLowerCase();
    if (trimmed.length > 0) {
      if (!SUPPORTED_PROVIDERS.has(trimmed)) {
        return {
          ok: false,
          status: 400,
          code: 'UNSUPPORTED_PROVIDER',
          message: `Unsupported X-Upstream-Provider "${trimmed}". Supported providers: ${Array.from(SUPPORTED_PROVIDERS).join(', ')}.`,
          extraSecrets
        };
      }
      normalizedHeaderProvider = trimmed;
    }
  }

  if (routeProvider && normalizedHeaderProvider && routeProvider !== normalizedHeaderProvider) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_REQUEST',
      message: `Conflicting provider route "/${routeProvider}/v1" and X-Upstream-Provider "${normalizedHeaderProvider}".`,
      extraSecrets
    };
  }

  const useMock = Boolean(mockUpstream || demoOverride?.useMock);
  const explicitProvider = routeProvider || normalizedHeaderProvider || null;

  if (useMock) {
    return {
      ok: true,
      useMock: true,
      provider: 'mock',
      baseUrl: mockUpstreamUrl,
      serverApiKey: '',
      requiresApiKey: false,
      hasIncomingAuth: Boolean(incomingToken),
      extraSecrets,
      budgetOverrideMicroUsd: demoOverride?.budgetMicroUsd ?? null
    };
  }

  const defaultProvider = inferDefaultProviderName(upstreamBaseUrl, providerUrls);
  let provider = defaultProvider || 'custom';
  let baseUrl = normalizeBaseUrl(upstreamBaseUrl);

  if (explicitProvider) {
    provider = explicitProvider;
    baseUrl = normalizeBaseUrl(providerUrls[provider] || DEFAULT_PROVIDER_URLS[provider]);
  } else if (defaultProvider && autoRouteProviders) {
    const authForDetection = incomingToken || upstreamApiKey;
    const keyDetection = detectProviderFromApiKey(authForDetection);
    if (keyDetection?.unsupported) {
      return {
        ok: false,
        status: 400,
        code: 'UNSUPPORTED_PROVIDER',
        message: keyDetection.reason,
        extraSecrets
      };
    }

    if (keyDetection?.provider) {
      provider = keyDetection.provider;
      baseUrl = normalizeBaseUrl(providerUrls[provider]);
    } else {
      const modelProvider = detectProviderFromModel(model);
      if (modelProvider) {
        provider = modelProvider;
        baseUrl = normalizeBaseUrl(providerUrls[provider]);
      }
    }
  }

  let serverApiKey = '';
  if (!incomingToken) {
    const configuredProviderKey = provider !== 'custom' ? providerApiKeys[provider] || '' : '';
    if (configuredProviderKey) {
      serverApiKey = configuredProviderKey;
    } else if (upstreamApiKey) {
      const serverKeyProvider = detectProviderFromApiKey(upstreamApiKey)?.provider || null;
      if (!serverKeyProvider || serverKeyProvider === provider || provider === 'custom') {
        serverApiKey = upstreamApiKey;
      }
    }
  }

  if (serverApiKey && !extraSecrets.includes(serverApiKey)) {
    extraSecrets.push(serverApiKey);
  }

  return {
    ok: true,
    useMock: false,
    provider,
    baseUrl,
    serverApiKey,
    requiresApiKey: provider !== 'ollama',
    hasIncomingAuth: Boolean(incomingToken),
    extraSecrets,
    budgetOverrideMicroUsd: demoOverride?.budgetMicroUsd ?? null
  };
}
