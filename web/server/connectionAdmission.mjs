// Only validated routes can reach admission. Bound each independently so a
// stalled host or harness cannot consume another host's interactive capacity.
export function bridgeConnectionLane(coordinator, path, hostId) {
  if (!coordinator) return { key: path === '/peer/dsh' ? 'dsh' : 'codex', limit: 12 };
  if (path === '/api/notifications') return { key: 'notifications', limit: 16 };
  return { key: JSON.stringify([hostId, path === '/api/dsh' ? 'dsh' : 'codex']), limit: 8 };
}

export class ConnectionAdmission {
  #counts = new Map();
  available({key, limit}) { return (this.#counts.get(key) ?? 0) < limit; }
  acquire(lane) {
    if (!this.available(lane)) return null;
    const {key} = lane;
    this.#counts.set(key, (this.#counts.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = this.#counts.get(key) - 1;
      if (count) this.#counts.set(key, count);
      else this.#counts.delete(key);
    };
  }
}

// A TCP half-open socket need not emit close on its own. Native WS pong is
// handled by browsers and peer relays without changing the application RPC.
export function bridgeHeartbeat(intervalMs = 30_000) {
  const sockets = new Map();
  const timer = setInterval(() => {
    for (const [socket, missed] of sockets) {
      if (missed >= 2) { socket.terminate(); continue; }
      sockets.set(socket, missed + 1);
      try { socket.ping(); } catch { socket.terminate(); }
    }
  }, intervalMs);
  timer.unref();
  return {
    track(socket, release) {
      sockets.set(socket, 0);
      socket.on('pong', () => { if (sockets.has(socket)) sockets.set(socket, 0); });
      socket.once('close', () => { sockets.delete(socket); release(); });
    },
    stop() { clearInterval(timer); }
  };
}
