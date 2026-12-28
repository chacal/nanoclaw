/**
 * Channel recovery module — brings back channels that failed to start.
 *
 * initChannelAdapters gives each adapter a bounded number of setup attempts,
 * then the host runs without that channel until someone restarts it. After a
 * boot with no internet that means no channel at all. This module keeps
 * calling the registry's hot-start for every channel that is down, with no
 * time limit.
 *
 * It retries every error, not only NetworkError: Signal reports a daemon that
 * could not reach the server as a plain Error (upstream #4125). A bad token
 * therefore logs one failure per round instead of failing once.
 *
 * Adapters that did start reconnect on their own and are not watched here.
 */
import {
  getChannelAdapterExact,
  getRegisteredChannelNames,
  startChannelAdapter,
} from '../../channels/channel-registry.js';
import { onHostShutdown, onHostStart } from '../../host-lifecycle.js';
import { log } from '../../log.js';

export const RETRY_INTERVAL_MS = 60_000;
/** How long shutdown waits for a running attempt, so that a signal-cli daemon
 *  it has just spawned gets registered and torn down instead of orphaned. */
export const SHUTDOWN_WAIT_MS = 10_000;

/** Resolves after `ms`, or at once when the signal aborts. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done);
  });
}

async function recoverChannel(channel: string, signal: AbortSignal): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    await pause(RETRY_INTERVAL_MS, signal);
    if (signal.aborted) return;
    /* eslint-disable no-catch-all/no-catch-all -- any setup failure may be the outage; the next round retries */
    try {
      const result = await startChannelAdapter(channel);
      if (result === 'started') log.info('Channel recovered', { channel, attempt });
      return;
    } catch (err) {
      log.warn('Channel still down, will retry', { channel, attempt, delayMs: RETRY_INTERVAL_MS, err });
    }
    /* eslint-enable no-catch-all/no-catch-all */
  }
}

let running: Promise<unknown> = Promise.resolve();

onHostStart(({ signal }) => {
  // Every channel retries on its own: one Telegram attempt takes minutes while
  // the network is down and must not hold up Signal. A channel without
  // credentials ends its loop at the first attempt.
  const down = getRegisteredChannelNames().filter((name) => !getChannelAdapterExact(name));
  running = Promise.all(down.map((name) => recoverChannel(name, signal)));
});

onHostShutdown(async () => {
  await Promise.race([running, pause(SHUTDOWN_WAIT_MS)]);
});
