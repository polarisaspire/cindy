import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { providerShareHostPeer } from '@cindy/device-link';
import { ControlRecovery } from '../controlRecovery';
import {
  applyControllerPresenceDirectorySnapshot, createControllerPresenceFreshnessTracker,
  markControllerPresenceFresh, resetControllerPresenceFreshness,
} from '../controllerPresenceDirectory';

function fixture() {
  const log = vi.fn();
  const refresh = vi.fn(async () => undefined);
  const control = new ControlRecovery(log);
  const freshness = createControllerPresenceFreshnessTracker(control);
  const id = 'abcd1234' + 'a'.repeat(56);
  function presence(enabled: boolean) {
    markControllerPresenceFresh(freshness, id);
    control.observe(id, 'presence', enabled);
  }
  function directory(enabled?: boolean, online = true, requestEpoch = freshness.epoch) {
    applyControllerPresenceDirectorySnapshot({
      devices: [{ deviceId: id, online, platform: 'linux', remoteControlEnabled: enabled }],
      freshness, requestEpoch, selfDeviceId: 'local', getOnline: () => true,
      setOnline: vi.fn(), forgetOnline: vi.fn(), setName: vi.fn(), setPlatform: vi.fn(),
      shouldNotifyPeerOnline: () => false, onPeerBecameOnline: vi.fn(),
    });
  }
  return { id, log, refresh, presence, directory, control, freshness, check: () => control.recheck(id, refresh) };
}

describe('directory control evidence during remote reads', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('shares one check and waits for fresh enabled evidence from the affected peer', async () => {
    const h = fixture();
    h.presence(true);
    h.directory(false);
    const pending = h.check();
    expect(h.check()).toBe(pending);
    h.control.observe('other', 'presence', true);
    h.directory(false, false);
    h.directory(undefined);
    await vi.advanceTimersByTimeAsync(550);
    expect(h.refresh).toHaveBeenCalledOnce();
    h.directory(true);
    await expect(pending).resolves.toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.log.mock.calls.flat().join(' ')).toContain('source=directory');
    expect(h.log.mock.calls.flat().join(' ')).not.toContain(h.id);
  });

  it('ignores an older snapshot, never verifies an initial disable or a scoped peer', () => {
    const h = fixture();
    h.directory(false);
    expect(h.check()).toBeUndefined();
    h.presence(true);
    h.directory(false, true, 0);
    expect(h.check()).toBeUndefined();
    const shared = providerShareHostPeer('lease-share', 'executor-m');
    h.control.observe(shared, 'presence', true);
    h.control.observe(shared, 'directory', false);
    expect(h.control.recheck(shared, h.refresh)).toBeUndefined();
  });

  it('accepts an immediate live restoration without a server request', async () => {
    const h = fixture();
    h.presence(true);
    h.directory(false);
    const pending = h.check();
    h.presence(true);
    await expect(pending).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.refresh).not.toHaveBeenCalled();
  });

  it.each(['presence', 'directory', 'close', 'reset'])('fails closed on %s before any retry', async source => {
    const h = fixture();
    h.presence(true);
    h.directory(false);
    const pending = h.check();
    if (source === 'presence') h.presence(false);
    if (source === 'directory') h.directory(false);
    if (source === 'close') h.control.forget(h.id);
    if (source === 'reset') resetControllerPresenceFreshness(h.freshness);
    h.presence(true);
    await expect(pending).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('invalidates an outstanding verification before an old response can affect the next conflict', async () => {
    const h = fixture();
    h.presence(true);
    h.directory(false);
    let valid: (() => boolean) | undefined;
    const check = h.control.recheck(h.id, async pending => { valid = pending; });
    await vi.advanceTimersByTimeAsync(500);
    expect(valid?.()).toBe(true);
    h.presence(false);
    h.presence(true);
    h.directory(false);
    expect(valid?.()).toBe(false);
    await expect(check).resolves.toBe(false);
    const next = h.check();
    h.directory(true);
    await expect(next).resolves.toBe(true);
  });

  it('never upgrades a realtime disable into a directory conflict', () => {
    const h = fixture();
    h.directory(true);
    h.presence(false);
    h.directory(false);
    expect(h.check()).toBeUndefined();
    expect(h.refresh).not.toHaveBeenCalled();
  });

  it('keeps the original deadline even if the verification fails and another reader joins', async () => {
    const h = fixture();
    h.refresh.mockRejectedValueOnce(new Error('offline'));
    h.presence(true);
    h.directory(false);
    await vi.advanceTimersByTimeAsync(1000);
    const pending = h.check();
    await vi.advanceTimersByTimeAsync(10_999);
    expect(h.check()).toBe(pending);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe(false);
    expect(h.check()).toBeUndefined();
    expect(h.refresh).toHaveBeenCalledOnce();
    expect(h.log.mock.calls.flat().join(' ')).toContain('source=timeout');
  });
});
