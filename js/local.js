// Bot dentro de esta pestaña: habla directamente con Capital.com.
import { CapitalApi } from './api.js';
import { Engine } from './engine.js';
import { Journal } from './journal.js';
import { load, save } from './ui.js';

const PERSISTENT = ['day', 'journal', 'log']; // el resto se olvida al recargar: el bot no arranca solo

export class LocalBackend {
  pollMs = 15000;

  static async connect({ env, apiKey, identifier, password }) {
    const api = new CapitalApi({
      env, apiKey: apiKey.trim(), identifier: identifier.trim(), password,
      fetchOptions: { credentials: 'omit', referrerPolicy: 'no-referrer' },
    });
    await api.syncClock();
    await api.login();
    return new LocalBackend(api);
  }

  constructor(api) {
    const memory = new Map();
    const key = (name) => `capital-bot.${name}.${api.accountId}`;
    const store = {
      get: (name, fallback) => (PERSISTENT.includes(name) ? load(key(name), fallback) : memory.get(name) ?? fallback),
      set: (name, value) => { if (PERSISTENT.includes(name)) save(key(name), value); else memory.set(name, value); },
    };
    this.api = api;
    this.journal = new Journal({ api, store });
    this.engine = new Engine({ api, store, journal: this.journal });
  }

  async connected() {
    await this.engine.refresh();
    this.engine.log('Conectado.');
    return this.engine.snapshot();
  }

  async poll() {
    await this.engine.exclusive(() => this.engine.tick());
    if (!this.engine.running) this.#unlock(); // el motor también puede detenerse solo
    return this.engine.snapshot();
  }

  #unlock() {
    this.release?.();
    this.release = null;
  }

  async start(config) {
    // Impide que dos pestañas dupliquen órdenes en la misma cuenta.
    const locked = await new Promise((resolve) => {
      navigator.locks.request(`capital-bot.${this.api.accountId}`, { ifAvailable: true }, (lock) => {
        if (!lock) return resolve(false);
        return new Promise((release) => { this.release = release; resolve(true); });
      });
    });
    if (!locked) throw new Error('El bot ya está activo en otra pestaña.');
    this.engine.start(config);
    return this.poll();
  }

  async stop() {
    this.engine.stop();
    this.#unlock();
    return this.engine.snapshot();
  }

  async close(dealId) {
    await this.engine.exclusive(() => this.engine.close(dealId));
    return this.engine.snapshot();
  }

  sync(positions) {
    return this.engine.exclusive(() => this.journal.sync(positions));
  }
}
