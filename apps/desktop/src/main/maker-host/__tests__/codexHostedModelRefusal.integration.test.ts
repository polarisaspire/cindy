import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { BUNDLED_CATALOG, buildUserProvider, type Catalog } from '@cindy/model-providers';
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ upstream: '', catalog: undefined as Catalog | undefined }));
vi.mock('../../appCapabilities.js', () => ({ getAppCapabilities: () => ({ canUseCindyGateway: true }) }));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ trace() {}, debug() {}, info() {}, warn() {}, error() {} }),
  getLogLevel: () => 'info',
  getLogDir: tmpdir,
}));
vi.mock('../../clientEndpointsService.js', async () => {
  const { TEST_CLIENT_ENDPOINTS } = await import('../../../test/vitest/clientEndpointsFixture');
  return { getClientEndpoint: (key: keyof typeof TEST_CLIENT_ENDPOINTS) => TEST_CLIENT_ENDPOINTS[key] };
});
vi.mock('../../model-access/effectiveEndpoint.js', () => ({ effectiveXdGatewayBaseUrl: () => fixture.upstream }));
vi.mock('../codex-gateway-config.desktop.js', async importOriginal => ({
  ...await importOriginal<typeof import('../codex-gateway-config.desktop.js')>(),
  get CODEX_OAUTH_UPSTREAM() { return fixture.upstream; },
}));
vi.mock('../outbound-proxy-resolver.js', () => ({ resolveDesktopOutboundProxy: () => null }));
vi.mock('../silent-encrypted-retry-store.js', () => ({ readSilentEncryptedRetrySettings: () => ({ enabled: false }) }));
vi.mock('../active-catalog.js', async importOriginal => ({
  ...await importOriginal<typeof import('../active-catalog.js')>(),
  getActiveCatalog: () => {
    if (!fixture.catalog) throw new Error('Fixture catalog not configured');
    return fixture.catalog;
  },
}));

const guestImageRequests: unknown[] = [];
const guestImageApi = createServer(async (req, res) => {
  const parts: Buffer[] = [];
  for await (const chunk of req) parts.push(Buffer.from(chunk));
  guestImageRequests.push({ path: req.url, body: JSON.parse(Buffer.concat(parts).toString('utf8')) });
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ usage: { input_tokens: 12, output_tokens: 34 } }));
});
let guestImageUpstream: string;

afterAll(async () => {
  guestImageApi.closeAllConnections();
  await new Promise<void>(resolve => guestImageApi.close(() => resolve()));
});

beforeAll(async () => {
  guestImageApi.listen(0, '127.0.0.1');
  await once(guestImageApi, 'listening');
  guestImageUpstream = 'http://127.0.0.1:' + (guestImageApi.address() as AddressInfo).port;
  fixture.upstream = guestImageUpstream;
  await Promise.all([
    import('../session-provider-store.js'),
    import('../codex-proxy-host.desktop.js'),
    import('../codex-custom-provider-route.js'),
  ]);
}, 120_000);

it('explains built-in hosted model refusal and preserves custom and local behavior', async () => {
  const forwarded: string[] = [];
  let withdrawn = false;
  const api = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const chunk of req) parts.push(Buffer.from(chunk));
    const { model } = JSON.parse(Buffer.concat(parts).toString('utf8'));
    forwarded.push(model);
    res.writeHead(!withdrawn || model === 'synthetic-healthy' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ syntheticUpstream: true }));
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  onTestFinished(async () => {
    api.closeAllConnections();
    await new Promise<void>(resolve => api.close(() => resolve()));
  });
  fixture.upstream = 'http://127.0.0.1:' + (api.address() as AddressInfo).port;
  const openai = BUNDLED_CATALOG.providers.find(provider => provider.id === 'openai')!;
  const healthy = { ...openai.models.codex![0]!, id: 'synthetic-healthy' };
  const retired = { ...healthy, id: 'synthetic-retired' };
  const routing = openai.routing.codex!;
  const builtin = { ...openai, models: { codex: [healthy, retired] },
    routing: { codex: { ...routing, upstream: fixture.upstream } } };
  const custom = buildUserProvider({ id: 'synthetic-custom', name: 'Synthetic custom', runtimes: {
    codex: { baseUrl: fixture.upstream, wireProtocol: 'openai-responses', supportsImageGeneration: true,
      models: [{ id: retired.id, name: retired.id }] },
  } });
  fixture.catalog = { ...BUNDLED_CATALOG, modelRegistry: undefined, providers: [builtin, custom] };
  const sessions = await import('../session-provider-store.js');
  const proxy = await import('../codex-proxy-host.desktop.js');
  const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
  const [customRoute] = deriveCodexCustomProviderRoutes(fixture.catalog);
  expect(customRoute?.providerId).toBe(custom.id);
  proxy.setCodexAppliedCustomProviderRoutes([customRoute!]);
  proxy.setCodexProxyAuthInjection('oauth-bearer');
  proxy.setCodexProxyGatewayKeyReader(() => null);
  sessions.setSessionProvider('local-session', 'openai');
  const hosted = sessions.bindHostedSessionProvider('hosted-session', 'openai', () => true);
  const customHosted = sessions.bindHostedSessionProvider('custom-session', custom.id, () => true);
  proxy.registerComposed('local-session', 'local-thread', '');
  proxy.registerComposed('hosted-session', 'hosted-thread', '');
  proxy.registerComposed('custom-session', 'custom-thread', '');
  try {
    await proxy.ensureCodexProxyReady();
    expect(proxy.isCodexProxyHandleReady()).toBe(true);
    const endpoint = proxy.getCodexProxyEndpoint();
    expect(new URL(endpoint).hostname).toBe('127.0.0.1');
    const send = (thread: string, model: string, path = '/responses') => fetch(new URL(path, endpoint), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'thread-id': thread, authorization: 'Bearer synthetic' },
      body: JSON.stringify({ model, input: 'fixture' }),
      signal: AbortSignal.timeout(4000),
    });
    for (const thread of ['local-thread', 'hosted-thread']) {
      const offered = await send(thread, retired.id);
      expect(offered.status).toBe(200);
      await offered.json();
    }
    fixture.catalog = { ...fixture.catalog, providers: [
      { ...builtin, models: { codex: [healthy] } },
      { ...custom, models: { codex: [] } },
    ] };
    withdrawn = true;

    const denied = await send('hosted-thread', retired.id);
    expect(denied.status).toBe(403);
    expect(denied.headers.get('cache-control')).toBe('no-store');
    expect(await denied.json()).toEqual({ error: {
      type: 'invalid_request_error',
      code: 'remote_model_not_allowed',
      message: 'This model is not available for this remote task.',
    } });

    for (const path of ['/responses', `/_cindy/custom-provider/${customRoute!.routeId}/responses`]) {
      const customDenied = await send('custom-thread', retired.id, path);
      expect(customDenied.status).toBe(403);
      expect(await customDenied.json()).toEqual({ error: {
        type: 'invalid_request_error',
        code: 'remote_model_not_allowed',
        message: 'This custom Provider route is unavailable.',
      } });
    }

    const healthyResult = await send('hosted-thread', healthy.id);
    expect(healthyResult.status).toBe(200);
    expect(await healthyResult.json()).toEqual({ syntheticUpstream: true });

    const localResult = await send('local-thread', retired.id);
    expect(localResult.status).toBe(404);
    expect(await localResult.json()).toEqual({ syntheticUpstream: true });
    expect(forwarded).toEqual([retired.id, retired.id, healthy.id, retired.id]);
  } finally {
    await proxy.disposeCodexProxy();
    hosted.release();
    customHosted.release();
    sessions.clearSessionProvider('local-session');
  }
}, 15_000);

it('authorizes hosted Guardian reviews only through the registered main model', async () => {
  const forwarded: string[] = [];
  const api = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const chunk of req) parts.push(Buffer.from(chunk));
    forwarded.push(JSON.parse(Buffer.concat(parts).toString('utf8')).model);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ syntheticUpstream: true }));
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  onTestFinished(async () => {
    api.closeAllConnections();
    await new Promise<void>(resolve => api.close(() => resolve()));
  });
  fixture.upstream = 'http://127.0.0.1:' + (api.address() as AddressInfo).port;
  const openai = BUNDLED_CATALOG.providers.find(provider => provider.id === 'openai')!;
  const main = { ...openai.models.codex![0]!, id: 'synthetic-main' };
  const builtin = { ...openai, models: { codex: [main] },
    routing: { codex: { ...openai.routing.codex!, upstream: fixture.upstream } } };
  const custom = buildUserProvider({ id: 'synthetic-reviewer-custom', name: 'Synthetic custom', runtimes: {
    codex: { baseUrl: fixture.upstream, wireProtocol: 'openai-responses', models: [{ id: main.id, name: main.id }] },
  } });
  fixture.catalog = { ...BUNDLED_CATALOG, modelRegistry: undefined, providers: [builtin, custom] };
  const sessions = await import('../session-provider-store.js');
  const proxy = await import('../codex-proxy-host.desktop.js');
  proxy.setCodexProxyAuthInjection('oauth-bearer');
  proxy.setCodexProxyGatewayKeyReader(() => null);
  const nativeHosted = sessions.bindHostedSessionProvider('native-review-session', 'openai', () => true);
  const customHosted = sessions.bindHostedSessionProvider('custom-review-session', custom.id, () => true);
  proxy.registerComposed('native-review-session', 'native-review-thread', '');
  proxy.registerComposed('custom-review-session', 'custom-review-thread', '');
  try {
    await proxy.ensureCodexProxyReady();
    const endpoint = proxy.getCodexProxyEndpoint();
    const review = (parentThreadId: string) => fetch(new URL('/responses', endpoint), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'thread-id': `${parentThreadId}-guardian`,
        'x-openai-subagent': 'guardian',
        'x-codex-parent-thread-id': parentThreadId,
        authorization: 'Bearer synthetic',
      },
      body: JSON.stringify({ model: 'codex-auto-review', input: 'fixture' }),
      signal: AbortSignal.timeout(4000),
    });
    const refusal = async (response: Response) => ({ status: response.status, code: (await response.json()).error?.code });

    expect(await refusal(await review('native-review-thread'))).toEqual({ status: 403, code: 'remote_model_not_allowed' });
    expect(await refusal(await review('custom-review-thread'))).toEqual({ status: 403, code: 'remote_model_not_allowed' });

    proxy.registerReviewerRouteContext('custom-review-session', 'custom-review-thread', 'synthetic-unlisted');
    expect(await refusal(await review('custom-review-thread'))).toEqual({ status: 403, code: 'remote_model_not_allowed' });
    expect(forwarded).toEqual([]);

    proxy.registerReviewerRouteContext('native-review-session', 'native-review-thread', main.id);
    proxy.registerReviewerRouteContext('custom-review-session', 'custom-review-thread', main.id);
    for (const thread of ['native-review-thread', 'custom-review-thread']) {
      const allowed = await review(thread);
      expect(allowed.status).toBe(200);
      await allowed.json();
    }
    expect(forwarded).toEqual(['codex-auto-review', main.id]);
  } finally {
    await proxy.disposeCodexProxy();
    proxy.unregister('native-review-session');
    proxy.unregister('custom-review-session');
    nativeHosted.release();
    customHosted.release();
  }
}, 15_000);

it.each(['openai', 'openai-secondary'])('routes authorized hosted native OpenAI image requests for %s only within its image grant', async providerId => {
  const forwarded: Array<{ path: string; model: string }> = [];
  const api = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const chunk of req) parts.push(Buffer.from(chunk));
    forwarded.push({ path: req.url!, model: JSON.parse(Buffer.concat(parts).toString('utf8')).model });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ syntheticUpstream: true }));
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  onTestFinished(async () => {
    api.closeAllConnections();
    await new Promise<void>(resolve => api.close(() => resolve()));
  });
  fixture.upstream = 'http://127.0.0.1:' + (api.address() as AddressInfo).port;
  const openai = BUNDLED_CATALOG.providers.find(provider => provider.id === 'openai')!;
  const text = { ...openai.models.codex![0], id: 'synthetic-text', name: 'Synthetic text', contextWindow: 272000, efforts: [], defaultEffort: null };
  const image = { id: providerId + '/gpt-image-2', name: 'GPT Image Gen', mode: 'image_generation' as const,
    modalities: { input: ['text', 'image'], output: ['image'] } };
  const subscription = { ...openai, id: providerId,
    ...(providerId === 'openai' ? {} : { source: 'user' as const, auth: { method: 'oauth' as const, native: 'codex' as const } }),
    models: { codex: [text] }, imageModels: [image],
    routing: { codex: { ...openai.routing.codex!, upstream: fixture.upstream } } };
  const other = { ...subscription, auth: openai.auth, id: 'synthetic-other', imageModels: [{ ...image, id: 'synthetic-other/gpt-image-2' }] };
  fixture.catalog = { ...BUNDLED_CATALOG, modelRegistry: undefined, providers: [subscription, other] };
  const { configureOwnerContext } = await import('../../ownerContext.js');
  configureOwnerContext({ read: () => ({ dataOwnerId: 'synthetic-image-owner', generation: 1, boundaryPending: false }), fallbackBaseDir: tmpdir });
  const { setModelsDisabled } = await import('../model-disable-store.js');
  const sessions = await import('../session-provider-store.js');
  const proxy = await import('../codex-proxy-host.desktop.js');
  const authorized = new Set([text.id, image.id]);
  const checked: string[] = [];
  let revokeBeforeDispatch = false;
  const binding = sessions.bindHostedSessionProvider('image-session', providerId, (provider, model) => {
    checked.push(model);
    const allowed = provider === providerId && authorized.has(model);
    if (revokeBeforeDispatch && model === image.id && allowed) {
      revokeBeforeDispatch = false;
      queueMicrotask(() => authorized.delete(image.id));
    }
    return allowed;
  });
  const otherBinding = sessions.bindHostedSessionProvider('other-session', other.id, () => true);
  proxy.setCodexProxyAuthInjection('oauth-bearer');
  proxy.setCodexProxyGatewayKeyReader(() => null);
  proxy.registerComposed('image-session', 'image-thread', '');
  proxy.registerComposed('other-session', 'other-thread', '');
  try {
    await proxy.ensureCodexProxyReady();
    const endpoint = proxy.getCodexProxyEndpoint();
    const send = (path: string, model: string, thread = 'image-thread') => fetch(new URL(path, endpoint), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-codex-turn-metadata': JSON.stringify({ thread_id: thread }),
        authorization: 'Bearer synthetic' },
      body: JSON.stringify({ model, ...(path === '/responses' ? { input: 'synthetic' } : { prompt: 'synthetic' }),
        ...(path === '/images/edits' ? { images: [{ image_url: 'data:image/png;base64,AA==' }] } : {}) }),
      signal: AbortSignal.timeout(4000),
    });
    const allowed = async (path: string, model: string) => {
      const result = await send(path, model);
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual({ syntheticUpstream: true });
    };
    const denied = async (path: string, model: string, thread?: string) => {
      const before = forwarded.length;
      const result = await send(path, model, thread);
      expect(result.status).toBe(403);
      expect((await result.json()).error.code).toBe('remote_model_not_allowed');
      expect(forwarded).toHaveLength(before);
    };
    await allowed('/responses', text.id);
    await allowed('/images/generations', 'gpt-image-2');
    await allowed('/images/edits', 'gpt-image-2');
    await allowed('/images/edits', image.id);
    expect(checked.filter(model => model === 'gpt-image-2')).toEqual([]);
    expect(checked.filter(model => model === image.id).length).toBeGreaterThanOrEqual(2);
    expect(forwarded).toEqual([
      { path: '/responses', model: text.id },
      { path: '/images/generations', model: 'gpt-image-2' },
      { path: '/images/edits', model: 'gpt-image-2' },
      { path: '/images/edits', model: 'gpt-image-2' },
    ]);
    await denied('/responses', image.id);
    await denied('/responses', 'gpt-image-2');
    await denied('/images/generations', 'unknown-image');
    await denied('/images/edits', providerId === 'openai' ? 'openai-secondary/gpt-image-2' : 'openai/gpt-image-2');
    await denied('/images/generations', text.id);
    await denied('/images/generations', 'gpt-image-2', 'other-thread');
    if (providerId !== 'openai') {
      fixture.catalog = { ...fixture.catalog, providers: [{ ...subscription, subscriptionPool: 'openai' }, other] };
      await denied('/images/generations', 'gpt-image-2');
      fixture.catalog = { ...fixture.catalog, providers: [{ ...subscription, auth: openai.auth }, other] };
      await denied('/images/edits', image.id);
    }
    fixture.catalog = { ...fixture.catalog, providers: [{ ...subscription, imageModels: [{ ...image, disabled: true }] }, other] };
    await denied('/images/generations', 'gpt-image-2');
    fixture.catalog = { ...fixture.catalog, providers: [subscription, other] };
    setModelsDisabled(providerId, [image.id], true);
    await denied('/images/edits', image.id);
    setModelsDisabled(providerId, [image.id], false);
    authorized.delete(image.id);
    await denied('/images/generations', 'gpt-image-2');
    await denied('/images/edits', image.id);
    await allowed('/responses', text.id);
    authorized.add(image.id);
    revokeBeforeDispatch = true;
    const beforeRevocation = forwarded.length;
    const revoked = await send('/images/generations', 'gpt-image-2');
    expect(revoked.status).toBe(503);
    await revoked.json();
    expect(forwarded).toHaveLength(beforeRevocation);
    binding.release();
    await denied('/images/generations', 'gpt-image-2');
  } finally {
    setModelsDisabled(providerId, [image.id], false);
    await proxy.disposeCodexProxy();
    proxy.unregister('image-session');
    proxy.unregister('other-session');
    binding.release();
    otherBinding.release();
  }
}, 15_000);

it.each(['openai', 'openai-secondary'])('forwards native guest images only under the live %s grant', async providerId => {
  const sessions = await import('../guest-provider-route-store.js');
  const { registerSessionSubscriptionAccount } = await import('../../subscription-accounts/session.js');
  const proxy = await import('../codex-proxy-host.desktop.js');
  const { configureOwnerContext } = await import('../../ownerContext.js');
  configureOwnerContext({ read: () => ({ dataOwnerId: 'synthetic-image-guest', generation: 1, boundaryPending: false }), fallbackBaseDir: tmpdir });
  const forwarded = guestImageRequests;
  forwarded.length = 0;
  fixture.upstream = guestImageUpstream;
  const openai = BUNDLED_CATALOG.providers.find(provider => provider.id === 'openai')!;
  const image = { id: providerId + '/gpt-image-2', name: 'GPT Image Gen', mode: 'image_generation' as const,
    modalities: { input: ['text', 'image'], output: ['image'] } };
  const provider = { ...openai, id: providerId,
    ...(providerId === 'openai' ? {} : { source: 'user' as const, auth: { method: 'oauth' as const, native: 'codex' as const } }),
    imageModels: [image], routing: { codex: { ...openai.routing.codex!, upstream: fixture.upstream } } };
  fixture.catalog = { ...BUNDLED_CATALOG, modelRegistry: undefined, providers: [provider] };
  const sid = 'guest-image-session';
  const thread = 'guest-image-thread';
  const scope = 'guest-image-scope';
  const checks: string[] = [];
  const usage = vi.fn();
  let permitted = true;
  const grant = sessions.registerGuestProviderRoute(sid, providerId, model => {
    checks.push(model);
    return permitted && model === image.id;
  }, () => true, undefined, usage);
  const releaseAccount = registerSessionSubscriptionAccount(sid, {
    id: 'image-lease', configDir: '/unused', assertCurrent: () => {}, readState: async () => ({ authenticated: true }),
    ...(providerId === 'openai' ? {} : { sharedProviderId: providerId }),
  });
  proxy.registerComposed(sid, thread, '');
  const images = [{ image_url: 'data:image/png;base64,AA==' }];
  try {
    await proxy.ensureCodexCustomContextProxyReady(scope, 'oauth-bearer', [], providerId, sid);
    const endpoint = proxy.getCodexCustomContextProxyEndpoint(scope);
    const send = async (path: string, model: string, threadId = thread) => {
      const result = await fetch(new URL(path, endpoint), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-codex-turn-metadata': JSON.stringify({ thread_id: threadId }),
          authorization: 'Bearer synthetic' },
        body: JSON.stringify({ model, prompt: 'synthetic', ...(path === '/images/edits' ? { images } : {}) }),
        signal: AbortSignal.timeout(4000),
      });
      await result.json();
      return result.status;
    };
    expect(await send('/images/generations', 'gpt-image-2')).toBe(200);
    expect(await send('/images/edits', image.id)).toBe(200);
    expect(await send('/images/edits', 'gpt-image-2')).toBe(200);
    expect(new Set(checks)).toEqual(new Set([image.id]));
    expect(forwarded).toEqual([
      { path: '/images/generations', body: { model: 'gpt-image-2', prompt: 'synthetic' } },
      ...Array.from({ length: 2 }, () => ({ path: '/images/edits', body: { model: 'gpt-image-2', prompt: 'synthetic', images } })),
    ]);
    expect(usage).toHaveBeenCalledTimes(3);
    expect(usage).toHaveBeenCalledWith(expect.objectContaining({ model: image.id, inputTokens: 12, outputTokens: 34 }));
    expect(await send('/images/edits', 'other/gpt-image-2')).toBe(403);
    expect(await send('/images/generations', 'other-model')).toBe(403);
    expect(await send('/images/edits', image.id, 'unregistered-thread')).toBe(403);
    expect(await send('/responses', image.id)).toBe(403);
    permitted = false;
    expect(await send('/images/generations', 'gpt-image-2')).toBe(403);
    expect(await send('/images/edits', image.id)).toBe(403);
    permitted = true;
    fixture.catalog = { ...fixture.catalog, providers: [{ ...provider, imageModels: [{ ...image, disabled: true }] }] };
    expect(await send('/images/edits', image.id)).toBe(403);
    fixture.catalog = { ...fixture.catalog, providers: [provider] };
    const guard = proxy.createCodexGuestRoutingGuard(providerId, 'oauth-bearer', sid);
    const imageRequest = { reqId: 42, method: 'POST', url: '/images/edits', headers: { 'thread-id': thread } };
    const subagent = await guard({ model: image.id }, {
      ...imageRequest, headers: { ...imageRequest.headers, 'x-openai-subagent': 'review' },
    });
    expect(subagent?.localHandler).toBeTypeOf('function');
    const decision = await guard({ model: image.id }, imageRequest);
    expect(decision?.dispatchGenerationValid?.()).toBe(true);
    releaseAccount();
    expect(decision?.dispatchGenerationValid?.()).toBe(false);
    expect(await send('/images/edits', image.id)).toBe(403);
    grant.release();
    expect(await send('/images/generations', 'gpt-image-2')).toBe(403);
    expect(forwarded).toHaveLength(3);
    expect(usage).toHaveBeenCalledTimes(3);
  } finally {
    await proxy.releaseCodexCustomContextProxy(scope);
    proxy.unregister(sid);
    releaseAccount();
    grant.release();
  }
}, 15_000);
