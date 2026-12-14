import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

const script = readFileSync(new URL('../../src/operator/graph-view/live-graph.js', import.meta.url), 'utf8');
const snapshot = (state: string) => Response.json({ rev: 'same', nodes: [{ id: 'A', state }] }, {
  headers: { etag: '"' + state + '"' },
});
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

function pendingRead() {
  let resolve!: (value: Response) => void;
  const response = new Promise<Response>(done => { resolve = done; });
  return { response, resolve };
}

function start(fetch: typeof globalThis.fetch) {
  vi.useFakeTimers();
  const document = Object.assign(new EventTarget(), { hidden: false });
  const callbacks = { render: vi.fn(), connection: vi.fn(), notice: vi.fn() };
  const watchGraph: (options: typeof callbacks) => {
    refresh(): Promise<void>;
    authenticate(token: string): Promise<void>;
  } = runInNewContext(script + '\nwatchGraph', { fetch, document, setTimeout, clearTimeout, AbortSignal });
  const live = watchGraph(callbacks);
  function hide(hidden: boolean) {
    document.hidden = hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  }
  return { ...callbacks, ...live, hide };
}

afterEach(() => { vi.useRealTimers(); });

describe('live graph viewer', () => {
  it('skips unchanged snapshots and shows a new state at the same graph revision', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(snapshot('running'))
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockResolvedValueOnce(snapshot('done'));
    const view = start(fetch);
    await wait(1000);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenLastCalledWith('/v1/graph', expect.objectContaining({
      headers: { 'If-None-Match': '"running"' }, cache: 'no-store', mode: 'same-origin', redirect: 'error',
    }));
    expect(view.render).toHaveBeenCalledTimes(1);
    await wait(1000);
    expect(view.render).toHaveBeenLastCalledWith({ rev: 'same', nodes: [{ id: 'A', state: 'done' }] });
  });

  it('serializes reads, pauses when hidden and checks immediately on return', async () => {
    const slow = pendingRead();
    const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValueOnce(slow.response).mockResolvedValueOnce(snapshot('done'));
    const view = start(fetch);
    await view.refresh();
    await wait(3000);
    expect(fetch).toHaveBeenCalledTimes(1);
    view.hide(true);
    slow.resolve(snapshot('running'));
    await wait(10000);
    expect(fetch).toHaveBeenCalledTimes(1);
    view.hide(false);
    expect(fetch).toHaveBeenCalledTimes(2);
    await wait(0);
    view.hide(true);
    await wait(10000);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(['foreground', 'refresh'])('checks once after an in-flight read on %s', async (action) => {
    const slow = pendingRead();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(slow.response)
      .mockResolvedValueOnce(snapshot('done'))
      .mockResolvedValueOnce(new Response(null, { status: 304 }));
    const view = start(fetch);
    if (action === 'foreground') {
      view.hide(true);
      view.hide(false);
    } else {
      void view.refresh();
      void view.refresh();
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    slow.resolve(snapshot('running'));
    await wait(0);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(view.render).toHaveBeenLastCalledWith({ rev: 'same', nodes: [{ id: 'A', state: 'done' }] });
    await wait(1000);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('tries only the latest submission after a pending refresh is refused', async () => {
    const slow = pendingRead();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockReturnValueOnce(slow.response)
      .mockResolvedValueOnce(snapshot('running'))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    const view = start(fetch);
    await wait(0);
    expect(view.notice).toHaveBeenCalledTimes(1);
    void view.refresh();
    void view.authenticate('first');
    void view.authenticate('latest');
    void view.refresh();
    expect(fetch).toHaveBeenCalledTimes(2);
    slow.resolve(new Response(null, { status: 401 }));
    await wait(0);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenLastCalledWith('/v1/graph', expect.objectContaining({
      headers: { Authorization: 'Bearer latest' },
    }));
    expect(view.notice).toHaveBeenCalledTimes(1);
    expect(view.render).toHaveBeenCalledTimes(1);
    await wait(5000);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(view.notice).toHaveBeenCalledTimes(2);
  });

  it('retains the last view through an outage, backs off and recovers automatically', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(snapshot('running'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockResolvedValueOnce(snapshot('done'));
    const view = start(fetch);
    await wait(6999);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(view.connection).toHaveBeenLastCalledWith('Reconnecting…');
    expect(view.notice).not.toHaveBeenCalled();
    expect(view.render).toHaveBeenCalledTimes(1);
    await wait(1);
    expect(view.connection).toHaveBeenLastCalledWith('Live');
    await wait(1000);
    expect(view.render).toHaveBeenCalledTimes(2);
  });

  it('waits for authentication after a refusal and clears the stale validator and token', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(snapshot('running'))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(snapshot('done'));
    const view = start(fetch);
    await wait(5000);
    expect(view.notice).toHaveBeenCalledWith(expect.stringContaining('operator token'), true);
    expect(fetch).toHaveBeenCalledTimes(1);
    await view.authenticate('example');
    await wait(5000);
    view.hide(true);
    view.hide(false);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenLastCalledWith('/v1/graph', expect.objectContaining({
      headers: { Authorization: 'Bearer example', 'If-None-Match': '"running"' },
    }));
    await view.refresh();
    expect(fetch).toHaveBeenLastCalledWith('/v1/graph', expect.objectContaining({ headers: {} }));
  });
});
