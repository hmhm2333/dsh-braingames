const key = 'braingames.challenge.v1';
const retryDelays = [500, 2000];

// Each tab owns one active round and its latest unconfirmed result. The
// original Host epoch and revision travel with a round, including on reload.
export function createChallengeSync({onChange, view = window, request = fetch, baseURI = document.baseURI}) {
  const base = new URL('api/braingames/agent-challenge', baseURI);
  let status = null, active = null, pending = null, enabled = false, initialized = false;
  let operation, retry, disposed = false;

  function publish(error = null) {
    onChange({status, failed: !!error, pending, error});
  }

  function save() {
    try {
      if (pending || active) view.sessionStorage.setItem(key, JSON.stringify({active, pending}));
      else view.sessionStorage.removeItem(key);
    } catch (error) {
      console.error('BrainGames challenge checkpoint failed', error);
    }
  }

  function start({id, gameId}) {
    if (disposed || active?.id === id) return;
    active = {id, gameId, epoch: enabled ? status?.epoch : null, revision: status?.revision};
    if (enabled) save();
  }

  function stop() {
    clearTimeout(retry);
    operation?.abort();
    operation = undefined;
  }

  async function read(controller, {watch, result}) {
    const url = new URL(base);
    if (watch) url.searchParams.set('after', status.epoch + ':' + status.revision);
    const {signal} = controller;
    const load = async () => {
      const response = await request(url, {
        signal,
        ...(result ? {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(result)} : {}),
      });
      if (!response.ok) throw Object.assign(Error('BrainGames challenge HTTP ' + response.status), {status: response.status});
      const next = await response.json();
      if (result && !['accepted', 'duplicate', 'stale'].includes(next.outcome)) throw Error('Missing challenge confirmation');
      return next;
    };
    const timer = setTimeout(() => controller.abort(Error('BrainGames challenge timed out')), watch ? 30000 : 4000);
    let cancel;
    const cancelled = new Promise((_, reject) => {
      cancel = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      signal.addEventListener('abort', cancel, {once: true});
    });
    try {
      return await Promise.race([cancelled, load()]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
    }
  }

  function adopt(next) {
    status = next;
    if (!enabled) return;
    // A start or finish can race the very first GET. Only a result without
    // any prior Host identity may acquire the initial snapshot here.
    let changed = false;
    for (const entry of [active, pending]) {
      if (entry && entry.epoch === undefined && next.epoch) {
        entry.epoch = next.epoch;
        entry.revision = next.revision;
        changed = true;
      }
    }
    if (pending && (pending.epoch !== next.epoch || next.id === pending.id && next.score >= pending.score)) {
      pending = null;
      changed = true;
    }
    if (changed) save();
  }

  async function sync({watch = false, send = false, attempt = 0} = {}) {
    if (disposed) return;
    stop();
    const controller = operation = new AbortController();
    try {
      if (!send || !pending?.epoch) {
        const next = await read(controller, {watch});
        if (operation !== controller) return;
        adopt(next);
      }
      if (pending) {
        if (!pending.epoch) throw Error('Missing challenge epoch');
        const next = await read(controller, {result: pending});
        if (operation !== controller) return;
        pending = null;
        adopt(next);
        save();
      }
    } catch (error) {
      if (operation !== controller) return;
      if (enabled && attempt < retryDelays.length && (!error.status || error.status >= 500)) {
        retry = setTimeout(() => void sync({attempt: attempt + 1}), retryDelays[attempt]);
      }
      publish(error);
      return;
    }
    publish();
    if (operation === controller && enabled && status.epoch) void sync({watch: true});
  }

  function submit({id, gameId, score}) {
    if (disposed || !enabled) return;
    start({id, gameId});
    if (active.epoch === null || active.epoch && active.epoch !== status?.epoch ||
        status?.id === id && status.score >= score || pending?.id === id && pending.score >= score) return;
    pending = {...active, score};
    save();
    publish();
    return sync({send: true});
  }

  function configure(scope) {
    if (disposed) return;
    enabled = scope === 'local' || scope === 'dsh';
    if (!initialized) {
      initialized = true;
      try {
        const raw = view.sessionStorage.getItem(key);
        if (raw) ({active, pending} = JSON.parse(raw));
      } catch (error) {
        console.error('BrainGames challenge checkpoint read failed', error);
      }
    }
    if (!enabled) {
      stop();
      if (active || pending) {
        pending = null;
        if (active) active.epoch = null;
        save();
      }
      // The settings page needs the Windows capability even when disabled.
      if (status) {
        status = {scope: 'off', locked: false, localAvailable: status.localAvailable};
        publish();
        return;
      }
    }
    return sync();
  }

  function refresh() {
    if (enabled) return sync();
  }
  view.addEventListener('focus', refresh);
  return {configure, start, submit, refresh, dispose() {
    disposed = true;
    stop();
    view.removeEventListener('focus', refresh);
  }};
}
