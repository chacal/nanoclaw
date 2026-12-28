import fs from 'fs';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChannelAdapter, ChannelSetup } from '../../channels/adapter.js';
import type { HostStartContext } from '../../host-lifecycle.js';

vi.mock('../../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

const setupFn = (): ChannelSetup => ({ onInbound() {}, onInboundEvent() {}, onMetadata() {}, onAction() {} });

function fakeAdapter(channelType: string, setup: () => Promise<void>): ChannelAdapter {
  return {
    name: channelType,
    channelType,
    supportsThreads: false,
    setup,
    async teardown() {},
    isConnected: () => true,
    deliver: async () => undefined,
  };
}

/** Boot the registry and the module the way src/index.ts does. */
async function boot(factories: Record<string, () => ChannelAdapter | null>) {
  const reg = await import('../../channels/channel-registry.js');
  const host = await import('../../host-lifecycle.js');
  const { RETRY_INTERVAL_MS, SHUTDOWN_WAIT_MS } = await import('./index.js');
  for (const [name, factory] of Object.entries(factories)) reg.registerChannelAdapter(name, { factory });
  await reg.initChannelAdapters(setupFn);
  const abort = new AbortController();
  await host.startHostModules({ signal: abort.signal } as HostStartContext);
  return { reg, host, abort, RETRY_INTERVAL_MS, SHUTDOWN_WAIT_MS };
}

describe('channel recovery', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('retries a plain Error with no time limit until the channel starts', async () => {
    let online = false;
    const setup = vi.fn(async () => {
      if (!online) throw new Error('Signal daemon failed to start');
    });
    const { reg, RETRY_INTERVAL_MS } = await boot({ signal: () => fakeAdapter('signal', setup) });

    await vi.advanceTimersByTimeAsync(5 * 60 * RETRY_INTERVAL_MS); // a five-hour outage
    expect(setup.mock.calls.length).toBeGreaterThan(250);
    expect(reg.getChannelAdapterExact('signal')).toBeUndefined();

    online = true;
    await vi.advanceTimersByTimeAsync(RETRY_INTERVAL_MS);
    expect(reg.getChannelAdapterExact('signal')).toBeDefined();

    const calls = setup.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10 * RETRY_INTERVAL_MS);
    expect(setup).toHaveBeenCalledTimes(calls);
  });

  it('recovers one channel while the attempt of another hangs', async () => {
    let bootDone = false;
    const { reg, RETRY_INTERVAL_MS } = await boot({
      telegram: () =>
        fakeAdapter('telegram', () => (bootDone ? new Promise(() => {}) : Promise.reject(new Error('offline')))),
      signal: () => fakeAdapter('signal', async () => (bootDone ? undefined : Promise.reject(new Error('offline')))),
    });
    bootDone = true;
    await vi.advanceTimersByTimeAsync(RETRY_INTERVAL_MS);
    expect(reg.getChannelAdapterExact('signal')).toBeDefined();
    expect(reg.getChannelAdapterExact('telegram')).toBeUndefined();
  });

  it('leaves running channels alone and drops a channel without credentials', async () => {
    const setup = vi.fn(async () => {});
    const noCreds = vi.fn(() => null);
    const { RETRY_INTERVAL_MS } = await boot({ cli: () => fakeAdapter('cli', setup), slack: noCreds });
    await vi.advanceTimersByTimeAsync(10 * RETRY_INTERVAL_MS);
    expect(setup).toHaveBeenCalledTimes(1);
    expect(noCreds).toHaveBeenCalledTimes(2);
  });

  it('stops retrying on shutdown', async () => {
    const setup = vi.fn(async () => {
      throw new Error('offline');
    });
    const { host, abort, RETRY_INTERVAL_MS } = await boot({ signal: () => fakeAdapter('signal', setup) });
    abort.abort();
    await host.stopHostModules(); // resolves without a timer: nothing is in flight
    await vi.advanceTimersByTimeAsync(10 * RETRY_INTERVAL_MS);
    expect(setup).toHaveBeenCalledTimes(1);
  });

  it('shutdown waits for a running attempt, but not forever', async () => {
    let release: (() => void) | undefined;
    let bootDone = false;
    const { reg, host, abort, RETRY_INTERVAL_MS, SHUTDOWN_WAIT_MS } = await boot({
      signal: () =>
        fakeAdapter('signal', () =>
          bootDone ? new Promise<void>((r) => (release = r)) : Promise.reject(new Error('offline')),
        ),
      telegram: () =>
        fakeAdapter('telegram', () => (bootDone ? new Promise(() => {}) : Promise.reject(new Error('offline')))),
    });
    bootDone = true;
    await vi.advanceTimersByTimeAsync(RETRY_INTERVAL_MS);
    abort.abort();
    let stopped = false;
    const stop = host.stopHostModules().then(() => (stopped = true));
    release!();
    await vi.advanceTimersByTimeAsync(SHUTDOWN_WAIT_MS - 1);
    expect(stopped).toBe(false);
    expect(reg.getChannelAdapterExact('signal')).toBeDefined(); // teardownChannelAdapters will stop it
    await vi.advanceTimersByTimeAsync(1);
    await stop;
  });

  it('is imported by the modules barrel', () => {
    const barrel = fs.readFileSync(path.join(process.cwd(), 'src/modules/index.ts'), 'utf-8');
    expect(barrel).toContain("import './channel-recovery/index.js';");
  });
});
