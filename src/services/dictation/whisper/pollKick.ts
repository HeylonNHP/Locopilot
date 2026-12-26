/**
 * Works around Firefox bug 1870699: a finished GPU read (`mapAsync`) is only
 * noticed on a 100 ms timer or at the next queue submit, and Whisper does two
 * reads for every word. Submitting nothing while a read is pending makes
 * Firefox look at once. Measured: 25 s of speech took 12.4 s without, 1.5 s with.
 */

export interface PollKickTargets {
  adapter: { requestDevice(...args: unknown[]): Promise<{ queue: { submit(b: []): void } }> };
  buffer: { mapAsync(...args: unknown[]): Promise<unknown> };
}

/** Patches the two prototypes. Call before the device is requested. */
export function installPollKick(
  { adapter, buffer }: PollKickTargets,
  schedule: (fn: () => void) => void = (fn) => void setTimeout(fn, 1)
): void {
  let device: Awaited<ReturnType<PollKickTargets['adapter']['requestDevice']>> | null = null;

  const requestDevice = adapter.requestDevice;
  adapter.requestDevice = async function (this: unknown, ...args) {
    device = await requestDevice.apply(this, args);
    return device;
  };

  const mapAsync = buffer.mapAsync;
  buffer.mapAsync = function (this: unknown, ...args) {
    let settled = false;
    const kick = () => {
      if (settled || !device) return;
      device.queue.submit([]);
      schedule(kick);
    };
    const result = mapAsync.apply(this, args).finally(() => {
      settled = true;
    });
    schedule(kick);
    return result;
  };
}
