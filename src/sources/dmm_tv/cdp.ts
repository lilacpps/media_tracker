import { SafeError } from '../../core/model.js';
type Listener = (params: any) => void;
export class Cdp {
  private seq = 0;
  private pending = new Map<number, { resolve: (x: any) => void; reject: (e: unknown) => void; timer: NodeJS.Timeout }>();
  private listeners = new Map<string, Set<Listener>>();
  constructor(private socket: WebSocket) {
    socket.addEventListener('message', event => {
      let m: any; try { m = JSON.parse(String(event.data)); } catch { return; }
      if (m.id) {
        const p = this.pending.get(m.id); if (!p) return;
        clearTimeout(p.timer); this.pending.delete(m.id);
        if (m.error) p.reject(new SafeError('CDP_COMMAND_FAILED')); else p.resolve(m.result);
      } else for (const listener of this.listeners.get(m.method) ?? []) listener(m.params);
    });
    socket.addEventListener('close', () => this.fail());
    socket.addEventListener('error', () => this.fail());
  }
  static async connect(url: string): Promise<Cdp> {
    const u = new URL(url);
    if (u.protocol !== 'ws:' || !['localhost', '127.0.0.1'].includes(u.hostname)) throw new SafeError('CDP_LOOPBACK_REQUIRED');
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { ws.close(); reject(new SafeError('CDP_TIMEOUT')); }, 10000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new SafeError('CDP_UNAVAILABLE')); }, { once: true });
    });
    return new Cdp(ws);
  }
  on(method: string, listener: Listener): () => void {
    const set = this.listeners.get(method) ?? new Set(); set.add(listener); this.listeners.set(method, set);
    return () => { set.delete(listener); };
  }
  send(method: string, params: unknown = {}): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new SafeError('CDP_TIMEOUT')); }, 25000);
      this.pending.set(id, { resolve, reject, timer });
      try { this.socket.send(JSON.stringify({ id, method, params })); } catch { clearTimeout(timer); this.pending.delete(id); reject(new SafeError('CDP_DISCONNECTED')); }
    });
  }
  private fail(): void {
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new SafeError('CDP_DISCONNECTED')); }
    this.pending.clear();
  }
  close(): void { this.fail(); this.listeners.clear(); this.socket.close(); }
}
