import { isScopedPeer, shortDeviceRef } from '@cindy/device-link';

const CONTROL_CHECK_MS = 12_000;
const CONTROL_REFRESH_DELAY_MS = 500;

type ControlState = 'enabled' | 'directory-conflict' | 'disabled';
type Source = 'directory' | 'presence' | 'link' | 'timeout' | 'reset';

interface PeerControl {
  state: ControlState;
  changedAt: number;
  pending?: { result: Promise<boolean>; finish: (enabled: boolean) => void };
}

export class ControlRecovery {
  private readonly peers = new Map<string, PeerControl>();
  private readonly logged = new Map<string, number>();

  constructor(private readonly report: (message: string) => void) {}

  private trace(id: string, source: Source, previous: ControlState | undefined, next: ControlState): void {
    if (previous === next || (!previous && next === 'enabled')) return;
    const now = performance.now();
    const key = `${shortDeviceRef(id)}:${source}:${next}`;
    if (now - (this.logged.get(key) ?? -Infinity) < 5_000) return;
    if (this.logged.size >= 256) this.logged.delete(this.logged.keys().next().value!);
    this.logged.set(key, now);
    this.report(`remote control peer=${shortDeviceRef(id)} source=${source} from=${previous ?? 'unknown'} to=${next}`);
  }

  observe(id: string, source: 'directory' | 'presence', enabled: boolean): void {
    if (isScopedPeer(id)) return;
    const previous = this.peers.get(id);
    const next = enabled ? 'enabled'
      : source === 'directory' && previous?.state === 'enabled' ? 'directory-conflict'
      : 'disabled';
    if (next === previous?.state) return;
    this.peers.set(id, { state: next, changedAt: performance.now() });
    this.trace(id, source, previous?.state, next);
    previous?.pending?.finish(enabled);
  }

  recheck(id: string, refresh: (pending: () => boolean) => Promise<void>): Promise<boolean> | undefined {
    const peer = this.peers.get(id);
    if (peer?.state !== 'directory-conflict') return;
    if (peer.pending) return peer.pending.result;
    const remaining = CONTROL_CHECK_MS - (performance.now() - peer.changedAt);
    const expire = () => {
      if (this.peers.get(id) !== peer) return;
      this.peers.delete(id);
      this.trace(id, 'timeout', peer.state, 'disabled');
      peer.pending?.finish(false);
    };
    if (remaining <= 0) {
      expire();
      return;
    }
    let settle!: (enabled: boolean) => void;
    const result = new Promise<boolean>(resolve => { settle = resolve; });
    const deadline = setTimeout(expire, remaining);
    const pending = () => this.peers.get(id) === peer && performance.now() - peer.changedAt < CONTROL_CHECK_MS;
    const request = setTimeout(() => {
      if (pending()) void refresh(pending).catch(() => undefined);
    }, CONTROL_REFRESH_DELAY_MS);
    peer.pending = { result, finish: enabled => {
      clearTimeout(deadline);
      clearTimeout(request);
      settle(enabled && performance.now() - peer.changedAt < CONTROL_CHECK_MS);
    } };
    return result;
  }

  forget(id: string, source: 'link' | 'reset' = 'link'): void {
    const peer = this.peers.get(id);
    if (!peer) return;
    this.peers.delete(id);
    if (peer.pending) this.trace(id, source, peer.state, 'disabled');
    peer.pending?.finish(false);
  }

  reset(): void {
    for (const id of this.peers.keys()) this.forget(id, 'reset');
  }
}
