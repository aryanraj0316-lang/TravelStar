type Room = { id: string; tripId?: string | null; unreadCount: number };
type Ticket = { generation: number; revision: number; request: number };

/** One unread source for the tab dot. Stale REST responses cannot undo live events. */
export class ChatUnreadTracker {
  private counts = new Map<string, number>();
  private aliases = new Map<string, string>();
  private pendingReads = new Set<string>();
  private generation = 0;
  private revision = 0;
  private request = 0;
  reset() { this.counts.clear(); this.aliases.clear(); this.pendingReads.clear(); this.generation++; this.revision++; }
  private key(id: string) { const key = id.replace(/^room-/, ''); return this.aliases.get(key) ?? key; }
  matches(a: string | null, b: string | null) { return Boolean(a && b && this.key(a) === this.key(b)); }
  get hasUnread() { return [...this.counts.values()].some(count => count > 0); }
  beginSnapshot(): Ticket { return { generation: this.generation, revision: this.revision, request: ++this.request }; }
  applySnapshot(rooms: Room[], ticket: Ticket) {
    if (ticket.generation !== this.generation || ticket.revision !== this.revision || ticket.request !== this.request) return false;
    for (const room of rooms) {
      this.aliases.set(room.id, room.id);
      if (room.tripId) this.aliases.set(room.tripId, room.id);
    }
    const next = new Map<string, number>();
    for (const room of rooms) if (room.unreadCount > 0 && !this.pendingReads.has(this.key(room.id))) next.set(room.id, room.unreadCount);
    for (const id of this.pendingReads) if (this.counts.has(id)) next.set(id, this.counts.get(id)!);
    this.counts = next;
    return true;
  }
  receive(id: string) { const key = this.key(id); this.counts.set(key, (this.counts.get(key) ?? 0) + 1); this.revision++; }
  read(id: string) { this.counts.delete(this.key(id)); this.revision++; }
  beginRead(id: string) { this.pendingReads.add(this.key(id)); this.read(id); }
  finishRead(id: string) { this.pendingReads.delete(this.key(id)); this.revision++; }
}
