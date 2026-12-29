// Diario de las operaciones abiertas por el bot, con su precio, hora y motivo de cierre.
const DAY = 86400e3;
const MAX_SEARCHES = 5;

export class Journal {
  constructor({ api, store }) {
    this.api = api;
    this.store = store;
  }

  all() {
    return this.store.get('journal', []);
  }

  record(trade) {
    this.store.set('journal', [...this.all().filter((j) => j.dealId !== trade.dealId), trade]);
  }

  #unresolved() {
    return this.all().filter((j) => !j.closedAt && !(j.searches >= MAX_SEARCHES));
  }

  hasOpen() {
    return this.#unresolved().length > 0;
  }

  // Fin del descanso de 24 h tras `max` pérdidas seguidas, o 0. Lo que se cierra durante el descanso no cuenta.
  pausedUntil(max) {
    let streak = 0;
    let until = 0;
    const closed = this.all().filter((j) => j.closedAt).sort((a, b) => a.closedAt - b.closedAt);
    for (const { closedAt, side, entry, exit } of closed) {
      if (closedAt < until) continue;
      streak = (exit - entry) * (side === 'BUY' ? 1 : -1) < 0 ? streak + 1 : 0;
      if (streak === max) [streak, until] = [0, closedAt + DAY];
    }
    return until;
  }

  // La API solo admite rangos de un día: se busca hacia atrás desde que falta la posición.
  // `budget` limita las peticiones por llamada; lo pendiente continúa en la siguiente.
  async resolve(positions, budget = 10) {
    const open = new Set(positions.map((x) => x.position.dealId));
    const now = this.api.now();
    for (const entry of this.#unresolved()) {
      if (open.has(entry.dealId) || entry.retryAt > now) continue;
      const missingSince = entry.missingSince ?? now;
      const start = entry.openedAt - 60e3;
      let cursor = entry.cursor ?? missingSince + 60e3;
      let found = null;
      while (!found && cursor > start) {
        if (budget-- <= 0) {
          this.record({ ...entry, missingSince, cursor });
          return;
        }
        const from = Math.max(start, cursor - DAY);
        const to = Math.min(cursor, this.api.now());
        found = (await this.api.activity(entry.dealId, from, to)).find(
          (a) => a.type === 'POSITION' && a.status !== 'REJECTED'
            && a.details?.direction && a.details.direction !== entry.side);
        cursor = from;
      }
      const { missingSince: _, cursor: __, retryAt: ___, ...clean } = entry;
      if (found) {
        this.record({
          ...clean, closedAt: Date.parse(`${found.dateUTC}Z`), exit: found.details.level, closedBy: found.source,
        });
      } else {
        const searches = (entry.searches ?? 0) + 1;
        this.record({ ...clean, missingSince, searches, retryAt: now + searches * 60e3 });
      }
    }
  }

  async sync(positions) {
    await this.resolve(positions).catch(() => {}); // se reintenta; queda avisado como pendiente
    const open = new Set(positions.map((x) => x.position.dealId));
    const entries = this.all();
    return { entries, pending: entries.filter((j) => !j.closedAt && !open.has(j.dealId)).length };
  }
}
