import { safeId, invariant } from './schema.js';

/**
 * All IDs must be registered opaque codes. Hooks require the exact scope token
 * captured when work starts; looking up the current token in a callback is unsafe.
 */
export function createPulse({ reportId, visualIds, spanIds = [], rum } = {}) {
  invariant(safeId(reportId) && Array.isArray(visualIds) && visualIds.length <= 100 &&
    visualIds.every(safeId) && new Set(visualIds).size === visualIds.length &&
    Array.isArray(spanIds) && spanIds.length <= 100 && spanIds.every(safeId), 'invalid-sdk-config');
  const now = () => performance.now();
  let generation = 0, current, spans = [], disposed = false;
  const allowed = new Set(visualIds), custom = new Set(spanIds), pending = new Map();
  const rumClient = rum ? createRum({ ...rum, spanIds: [...visualIds, ...spanIds] }) : null;
  const begin = (stepId = null, requiredVisuals = visualIds) => {
    invariant(!disposed && (stepId === null || safeId(stepId)) && Array.isArray(requiredVisuals) &&
      requiredVisuals.length <= 100 && new Set(requiredVisuals).size === requiredVisuals.length &&
      requiredVisuals.every(id => allowed.has(id)), 'invalid-scope');
    pending.clear();
    const token = Object.freeze({ generation: ++generation, stepId });
    current = { token, startMs: now(), layoutMs: null, requiredVisuals: [...requiredVisuals], visuals: Object.create(null) };
    return token;
  };
  const valid = token => !disposed && token === current.token;
  const emit = (id, phase, startMs, endMs) => {
    if (spans.length >= 2000) throw new Error('span-limit');
    const span = { id, phase, stepId: current.token.stepId, startMs, endMs };
    spans.push(span);
    rumClient?.record({ kind: 'span', id, phase, durationMs: endMs - startMs });
  };
  const visual = (id, token) => {
    invariant(allowed.has(id), 'unregistered-visual');
    if (!valid(token) || !current.requiredVisuals.includes(id)) return null;
    return current.visuals[id] ??= { queryMs: null, dataMs: null, readyMs: null, failed: false };
  };
  begin();
  const api = {
    get scope() { return current.token; },
    beginInteraction: (id, required) => begin(id, required),
    visualLayoutReady(token) {
      if (!valid(token)) return false;
      current.layoutMs ??= now();
      return true;
    },
    visualQueryStart(id, token) {
      const v = visual(id, token);
      if (!v || v.queryMs !== null) return false;
      v.queryMs = now();
      return true;
    },
    visualDataCommitted(id, token) {
      const v = visual(id, token);
      if (!v || v.queryMs === null || v.dataMs !== null) return false;
      v.dataMs = now();
      emit(id, 'query-wait', v.queryMs, v.dataMs);
      return true;
    },
    visualReady(id, token, element, isCurrent = () => true) {
      const v = visual(id, token);
      if (!v || v.dataMs === null || !element || !element.isConnected) return false;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (!valid(token) || !isCurrent() || !element.isConnected || v.readyMs !== null) return;
        v.readyMs = now();
        emit(id, 'data-to-author-ready', v.dataMs, v.readyMs);
      }));
      return true;
    },
    visualFailed(id, token) { const v = visual(id, token); if (v) v.failed = true; },
    startSpan(id, token) {
      invariant(custom.has(id), 'unregistered-span');
      if (!valid(token) || pending.has(id)) return false;
      pending.set(id, now());
      return true;
    },
    endSpan(id, token) {
      invariant(custom.has(id), 'unregistered-span');
      if (!valid(token) || !pending.has(id)) return false;
      emit(id, 'custom', pending.get(id), now());
      pending.delete(id);
      return true;
    },
    snapshot() {
      return structuredClone({ reportId, generation: current.token.generation, stepId: current.token.stepId,
        startMs: current.startMs, layoutMs: current.layoutMs, requiredVisuals: current.requiredVisuals,
        visuals: current.visuals, spans });
    },
    flush: () => rumClient?.flush(),
    recordPage: id => rumClient?.record({ kind: 'page', id }) ?? false,
    recordUsage: id => rumClient?.record({ kind: 'usage', id }) ?? false,
    dispose() { disposed = true; rumClient?.dispose(); }
  };
  return Object.freeze(api);
}

export function createRum(config) {
  const { enabled = false, sampleRate = .1, appId, environment, routeIds = [], eventIds = [], spanIds = [],
    onFlush, maxEvents = 100, maxBytes = 32768, cohortKeyHash } = config;
  invariant(typeof enabled === 'boolean' && Number.isFinite(sampleRate) && sampleRate >= 0 && sampleRate <= 1, 'invalid-rum-sampling');
  invariant([appId, environment].every(safeId) && [routeIds, eventIds, spanIds].every(a =>
    Array.isArray(a) && a.length <= 100 && a.every(safeId)), 'invalid-rum-ids');
  invariant(Number.isInteger(maxEvents) && maxEvents >= 1 && maxEvents <= 500 &&
    Number.isInteger(maxBytes) && maxBytes >= 1024 && maxBytes <= 65536, 'invalid-rum-limits');
  invariant(cohortKeyHash === undefined || (config.allowPseudonymousCohort === true &&
    /^[a-f0-9]{64}$/.test(cohortKeyHash)), 'cohort-permission-required');
  invariant(!enabled || typeof onFlush === 'function', 'rum-transport-required');
  // One decision per client lifetime: retain this client for the application session.
  const sampled = enabled && crypto.getRandomValues(new Uint32Array(1))[0] / 4294967296 < sampleRate;
  const sessionId = sampled ? crypto.randomUUID() : null;
  let queue = [], dropped = 0, sending = false, disposed = false;
  const record = event => {
    if (!sampled || disposed) return false;
    invariant(event && ['page', 'usage', 'span'].includes(event.kind), 'invalid-rum-event');
    const clean = { kind: event.kind, id: event.id };
    invariant(safeId(event.id), 'unsafe-rum-id');
    if (event.kind === 'page') invariant(routeIds.includes(event.id), 'unregistered-route');
    if (event.kind === 'usage') invariant(eventIds.includes(event.id), 'unregistered-event');
    if (event.kind === 'span') {
      invariant(spanIds.includes(event.id) && ['query-wait', 'data-to-author-ready', 'custom'].includes(event.phase) &&
        Number.isFinite(event.durationMs) && event.durationMs >= 0 && event.durationMs <= 3600000, 'invalid-rum-span');
      Object.assign(clean, { phase: event.phase, durationMs: event.durationMs });
    }
    if (queue.length >= maxEvents || JSON.stringify([...queue, clean]).length > maxBytes - 512) {
      dropped++; return false;
    }
    queue.push(clean);
    return true;
  };
  return {
    sampled, record,
    async flush() {
      if (!sampled || disposed || sending || !queue.length) return false;
      sending = true;
      const batch = { schema: 'rayfin-pulse-rum', version: 1, appId, environment, sessionId,
        ...(cohortKeyHash ? { cohortKeyHash } : {}), events: queue, dropped };
      queue = []; dropped = 0;
      try { await onFlush(structuredClone(batch)); return true; }
      finally { sending = false; }
    },
    dispose() { disposed = true; queue = []; }
  };
}
