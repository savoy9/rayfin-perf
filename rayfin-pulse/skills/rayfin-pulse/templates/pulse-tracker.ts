export const schemaVersion = '1';
export const optionalDimensions = ['environment', 'errorCode'];
export const failureMeasurements = ['httpStatus'];
export const errorCodes = ['dax-limit', 'dax-error', 'upstream-timeout', 'throttled', 'auth-error', 'network-error', 'render-error', 'unknown'] as const;
export type ErrorCode = typeof errorCodes[number];
export const eventRules = {
  'pulse.load': { dimensions: ['loadId', 'outcome', 'reason'], measurements: ['durationMs', 'visualCount'], optional: ['layoutMs'], outcomes: ['complete', 'incomplete', 'failed', 'aborted'] },
  'pulse.operation': { dimensions: ['operationId', 'operation', 'target', 'outcome', 'reason'], measurements: ['durationMs', 'visualCount'], optional: [], outcomes: ['complete', 'incomplete', 'failed', 'superseded'] },
  'pulse.visual': { dimensions: ['parentKind', 'parentId', 'visualId', 'outcome'], measurements: ['startOffsetMs', 'renderMs', 'durationMs'], optional: [], outcomes: ['complete', 'failed', 'superseded'] },
  'pulse.query': { dimensions: ['parentKind', 'parentId', 'queryName', 'outcome'], measurements: ['startOffsetMs', 'durationMs'], optional: failureMeasurements, outcomes: ['complete', 'failed', 'superseded'] }
};
export const commonDimensions = ['schemaVersion', 'appVersion', 'versionKind', 'measurement', 'cohort', 'view'];
export const operations = ['filter', 'drill', 'back', 'tab', 'refresh', 'custom'];
export type NativeEvent = { eventName: keyof typeof eventRules; attributes: Record<string, string | number> };
type Logger = { emit(event: NativeEvent): void };
type Logs = { getLogger(name: string): Logger };
type Options = { appVersion: string; versionKind: 'release' | 'pr'; measurement: string;
  cohort?: 'normal' | 'automated'; environment?: string; bridge?: boolean; deadlineMs?: number };
type Outcome = 'complete' | 'incomplete' | 'failed' | 'aborted' | 'superseded';
type Child = { stop(outcome: 'complete' | 'failed' | 'superseded', errorCode?: ErrorCode, httpStatus?: number): boolean; commit(): void; ready(): Promise<boolean> };
type Scope = { id: string; generation: number; layout(): void;
  visual(id: string): Pick<Child, 'commit' | 'ready'> & { fail(errorCode?: ErrorCode): boolean };
  query(name: string): { stop(outcome: 'complete' | 'failed'): boolean; fail(errorCode?: ErrorCode, httpStatus?: number): boolean };
  fail(errorCode?: ErrorCode): void; cancel(reason?: 'unmount' | 'view-switch'): void };
function requireValue(ok: unknown, code: string): asserts ok { if (!ok) throw new Error(code); }
function failureFields(outcome: unknown, errorCode?: unknown, httpStatus?: unknown, query = false) {
  requireValue(errorCode === undefined || typeof errorCode === 'string' && outcome === 'failed' &&
    errorCodes.some(code => code === errorCode), 'invalid-native-error-code');
  requireValue(httpStatus === undefined || query && outcome === 'failed' && typeof httpStatus === 'number' &&
    Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599, 'invalid-native-http-status');
  return { ...(errorCode === undefined ? {} : { errorCode }), ...(httpStatus === undefined ? {} : { httpStatus }) };
}
export const opaqueId = (v: unknown) => typeof v === 'string' && /^[a-z][a-z0-9_-]{0,47}$/.test(v);
export const nativeUuid = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const staticQueryName = (v: unknown) => opaqueId(v) && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(String(v));
export function validateNativeEvent(event: NativeEvent): NativeEvent {
  requireValue(event && Object.keys(event).length === 2 && Object.hasOwn(eventRules, event.eventName), 'invalid-native-event');
  const a = event.attributes, rule = eventRules[event.eventName];
  requireValue(a && typeof a === 'object' && !Array.isArray(a), 'invalid-native-attributes');
  const strings = [...commonDimensions, ...rule.dimensions], numbers = [...rule.measurements, ...rule.optional];
  requireValue(strings.every(k => typeof a[k] === 'string') && rule.measurements.every(k => typeof a[k] === 'number') &&
    Object.keys(a).every(k => [...strings, ...numbers, ...optionalDimensions].includes(k)), 'invalid-native-fields');
  requireValue(a.schemaVersion === schemaVersion && typeof a.appVersion === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/.test(a.appVersion) && ['release', 'pr'].includes(String(a.versionKind)) &&
    ['normal', 'automated'].includes(String(a.cohort)) && opaqueId(a.view) && opaqueId(a.measurement) &&
    (a.environment === undefined || opaqueId(a.environment)), 'invalid-native-envelope');
  requireValue(rule.outcomes.includes(String(a.outcome)) && numbers.every(k => a[k] === undefined ||
    typeof a[k] === 'number' && Number.isFinite(a[k]) && a[k] >= 0 && a[k] <= 3600000), 'invalid-native-measurement');
  for (const k of ['loadId', 'operationId', 'parentId']) if (a[k] !== undefined) requireValue(nativeUuid(a[k]), 'invalid-native-id');
  for (const k of ['visualId', 'target']) if (a[k] !== undefined) requireValue(opaqueId(a[k]), 'invalid-native-id');
  if (a.queryName !== undefined) requireValue(staticQueryName(a.queryName), 'invalid-native-id');
  if (a.parentKind !== undefined) requireValue(['load', 'operation'].includes(String(a.parentKind)), 'invalid-native-parent');
  if (a.operation !== undefined) requireValue(operations.includes(String(a.operation)), 'invalid-native-operation');
  if (a.visualCount !== undefined) requireValue(Number.isInteger(a.visualCount) && Number(a.visualCount) <= 100, 'invalid-native-count');
  if (a.layoutMs !== undefined) requireValue(Number(a.layoutMs) <= Number(a.durationMs), 'invalid-native-layout');
  if (a.renderMs !== undefined) requireValue(Number(a.renderMs) <= Number(a.durationMs), 'invalid-native-render');
  failureFields(a.outcome, a.errorCode, a.httpStatus, event.eventName === 'pulse.query');
  if (a.reason !== undefined) {
    const reasons: Record<string, string[]> = { complete: ['ready'], incomplete: ['deadline'], failed: ['error'],
      aborted: ['unmount', 'view-switch', 'new-operation'], superseded: ['unmount', 'view-switch', 'new-operation'] };
    requireValue(reasons[String(a.outcome)]?.includes(String(a.reason)), 'invalid-native-reason');
  }
  return event;
}
export function tagDaxQuery(queryName: string, dax: string): string {
  requireValue(staticQueryName(queryName) && typeof dax === 'string', 'invalid-query-tag');
  return `/* pulse:query=${queryName} */\n${dax}`;
}
export function createPulseTracker(logs: Logs, options: Options) {
  const cohort = options.cohort ?? (globalThis.navigator?.webdriver === true ? 'automated' : 'normal');
  const envelope = { schemaVersion, appVersion: options.appVersion, versionKind: options.versionKind,
    measurement: options.measurement, cohort, ...(options.environment === undefined ? {} : { environment: options.environment }) };
  const deadlineMs = options.deadlineMs ?? 30000;
  requireValue(Number.isInteger(deadlineMs) && deadlineMs >= 100 && deadlineMs <= 3600000, 'invalid-native-deadline');
  validateNativeEvent({ eventName: 'pulse.load', attributes: { ...envelope, view: 'validation',
    loadId: '00000000-0000-4000-8000-000000000000', outcome: 'complete', reason: 'ready', durationMs: 0, visualCount: 0 } });
  const logger = logs.getLogger('rayfin-pulse'), observed: NativeEvent[] = [];
  let generation = 0, telemetryErrors = 0, droppedBridgeEvents = 0, disposed = false;
  let cancelCurrent: (reason: 'unmount' | 'view-switch' | 'new-operation') => void = () => {};
  const emit = (eventName: NativeEvent['eventName'], view: string, fields: Record<string, string | number>) => {
    try {
      const event = validateNativeEvent({ eventName, attributes: { ...envelope, view, ...fields } });
      if (options.bridge) { if (observed.length < 1000) observed.push(structuredClone(event)); else droppedBridgeEvents++; }
      logger.emit(event);
    } catch { telemetryErrors++; }
  };
  const begin = (kind: 'load' | 'operation', view: string, required: string[], operation?: string, target?: string): Scope => {
    requireValue(!disposed && opaqueId(view) && Array.isArray(required) && required.length > 0 && required.length <= 100 &&
      required.every(opaqueId) && new Set(required).size === required.length, 'invalid-native-cohort');
    requireValue(kind === 'load' || operations.includes(operation!) && opaqueId(target), 'invalid-native-operation');
    required = [...required];
    cancelCurrent(kind === 'load' ? 'view-switch' : 'new-operation');
    const token = ++generation, id = crypto.randomUUID(), start = performance.now();
    const children = new Set<Child>(), visuals = new Map<string, Child>(), ready = new Set<string>();
    let closed = false, layoutMs: number | undefined;
    const live = () => !closed && generation === token;
    const finish = (outcome: Outcome, reason: string, errorCode?: ErrorCode) => {
      if (!live()) return;
      const failure = failureFields(outcome, errorCode);
      for (const child of children) child.stop('superseded');
      const durationMs = Math.max(0, performance.now() - start);
      closed = true; clearTimeout(timer);
      emit(kind === 'load' ? 'pulse.load' : 'pulse.operation', view, {
        ...(kind === 'load' ? { loadId: id, ...(layoutMs === undefined ? {} : { layoutMs }) } :
          { operationId: id, operation: operation!, target: target! }),
        outcome, reason, durationMs, visualCount: visuals.size, ...failure });
    };
    const timer = setTimeout(() => finish('incomplete', 'deadline'), deadlineMs);
    cancelCurrent = reason => finish(kind === 'load' ? 'aborted' : 'superseded', reason);
    const track = (type: 'visual' | 'query', name: string): Child => {
      requireValue((type === 'query' ? staticQueryName(name) : opaqueId(name)) &&
        children.size < 1000 && (type !== 'visual' || visuals.size < 100), 'invalid-native-child');
      if (type === 'visual' && visuals.has(name)) return visuals.get(name)!;
      const at = performance.now(); let ended = false, committed: number | null = null;
      const child: Child = {
        stop(outcome, errorCode, httpStatus) {
          if (!live() || ended) return false;
          const failure = failureFields(outcome, errorCode, httpStatus, type === 'query');
          ended = true;
          const end = performance.now();
          emit(type === 'visual' ? 'pulse.visual' : 'pulse.query', view, {
            parentKind: kind, parentId: id, ...(type === 'visual' ? { visualId: name, renderMs: committed === null ? 0 : end - committed } : { queryName: name }),
            outcome, startOffsetMs: at - start, durationMs: end - at, ...failure });
          if (type === 'visual' && outcome === 'failed' && required.includes(name)) finish('failed', 'error', errorCode);
          return true;
        },
        commit() { if (live() && !ended) committed ??= performance.now(); },
        async ready() {
          if (!live() || ended) return false;
          requireValue(type === 'visual' && committed !== null, 'visual-not-committed');
          await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
          if (!child.stop('complete')) return false;
          ready.add(name);
          if (required.every(key => ready.has(key))) finish('complete', 'ready');
          return true;
        }
      };
      children.add(child); if (type === 'visual') visuals.set(name, child);
      return child;
    };
    return { id, generation: token, layout() { if (live()) layoutMs ??= performance.now() - start; },
      visual: name => { const child = track('visual', name);
        return { commit: child.commit, ready: child.ready, fail: errorCode => child.stop('failed', errorCode) }; },
      query: name => { const child = track('query', name);
        return { stop: outcome => child.stop(outcome), fail: (errorCode, httpStatus) => child.stop('failed', errorCode, httpStatus) }; },
      fail: errorCode => finish('failed', 'error', errorCode), cancel: (reason = 'unmount') => finish(kind === 'load' ? 'aborted' : 'superseded', reason) };
  };
  const onHide = () => cancelCurrent('unmount');
  const metadata = Object.freeze({ appVersion: options.appVersion, versionKind: options.versionKind,
    ...(options.environment === undefined ? {} : { environment: options.environment, environmentSource: 'explicit' }) });
  const bridge = { schemaVersion, metadata,
    snapshot: () => structuredClone({ metadata, events: observed, droppedEvents: droppedBridgeEvents, telemetryErrors }) };
  const host = globalThis as typeof globalThis & { __pulse?: typeof bridge };
  if (options.bridge) { requireValue(!host.__pulse, 'pulse-bridge-already-installed'); host.__pulse = bridge; }
  globalThis.addEventListener?.('pagehide', onHide);
  return {
    load: (view: string, required: string[]) => begin('load', view, required),
    operation: (view: string, operation: string, target: string, required: string[]) => begin('operation', view, required, operation, target),
    get telemetryErrors() { return telemetryErrors; },
    dispose() { cancelCurrent('unmount'); disposed = true; globalThis.removeEventListener?.('pagehide', onHide);
      if (host.__pulse === bridge) delete host.__pulse; }
  };
}
