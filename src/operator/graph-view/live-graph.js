'use strict';

function watchGraph({ render, connection, notice }) {
  const interval = 1000;
  let delay = interval;
  let timer;
  let loading = false;
  let queued;
  let paused = false;
  let token = '';
  let etag;

  async function refresh() {
    if (loading) {
      queued ??= 'refresh';
      return;
    }
    clearTimeout(timer);
    queued = undefined;
    paused = false;
    loading = true;
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (etag) headers['If-None-Match'] = etag;
    try {
      const response = await fetch('/v1/graph', {
        mode: 'same-origin', redirect: 'error', cache: 'no-store', headers,
        signal: AbortSignal.timeout(10000),
      });
      const snapshot = response.ok ? await response.json() : undefined;
      if (queued === 'authenticate') return;
      if (response.status === 401 || response.status === 403) {
        paused = true;
        etag = undefined;
        const message = token ? 'The operator token was not accepted.' : 'Enter your operator token to view this run.';
        token = '';
        connection('');
        if (response.status === 401) notice(message, true);
        else notice('The daemon refused this request. Check the viewer address and refresh.');
        return;
      }
      if (response.status !== 304) {
        if (!response.ok) throw new Error('HTTP ' + response.status);
        render(snapshot);
        etag = response.headers.get('etag');
      }
      delay = interval;
      connection('Live');
    } catch {
      if (queued === 'authenticate') return;
      connection('Reconnecting…');
      delay = Math.min(delay * 2, 30000);
    } finally {
      loading = false;
      if (!paused && !document.hidden) {
        if (queued) void refresh();
        else timer = setTimeout(refresh, delay);
      }
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(timer);
    else if (!paused) void refresh();
  });
  void refresh();
  return {
    refresh,
    authenticate(value) {
      token = value;
      etag = undefined;
      queued = 'authenticate';
      return refresh();
    },
  };
}
