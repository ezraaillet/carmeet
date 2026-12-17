// Auth identity is independent of cached account data. A stale hydration or
// refresh must not replace the account published after an identity change.
export function createAccountSession() {
  let userId: string | null | undefined;
  let epoch = 0;
  let request = 0;
  return {
    get userId() { return userId; },
    get epoch() { return epoch; },
    setUser(next: string | null) {
      if (next === userId) return false;
      userId = next;
      epoch++;
      request++;
      return true;
    },
    beginRefresh(id: string) {
      if (id !== userId) return null;
      return { userId: id, epoch, request: ++request };
    },
    canPublish(ticket: { userId: string; epoch: number; request: number }) {
      return ticket.userId === userId && ticket.epoch === epoch && ticket.request === request;
    },
  };
}
