// Bot 24/7 en Cloudflare: esta página solo lo controla y consulta. No recibe las claves.
import { ApiError, CapitalApi } from './api.js';

const WORKER_URL = /^https:\/\/capital-bot\.[a-z0-9-]+\.workers\.dev$/;

const ERRORS = {
  'no-autorizado': 'Contraseña del bot incorrecta.',
  'sin-configurar': 'Falta BOT_PASSWORD en Cloudflare, o tiene menos de 16 caracteres.',
};

// Mismos métodos de lectura que CapitalApi, pero a través del Worker.
class RemoteApi extends CapitalApi {
  constructor(env, call) {
    super({ env });
    this.call = call;
  }

  request(method, path) {
    return this.call('read', { path });
  }
}

export class RemoteBackend {
  pollMs = 30000;
  remote = true;

  static async connect({ env, url, password }) {
    const host = url.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    const address = `https://${host}`;
    if (!WORKER_URL.test(address)) throw new Error('La dirección debe ser como capital-bot.tu-subdominio.workers.dev');
    const backend = new RemoteBackend(env, address, password);
    await backend.poll(); // comprueba contraseña y claves
    return backend;
  }

  constructor(env, address, password) {
    this.address = address;
    this.call = async (action, params = {}) => {
      let res;
      try {
        res = await fetch(address, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${password}` },
          body: JSON.stringify({ env, action, ...params }),
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          signal: AbortSignal.timeout(60000),
        });
      } catch {
        throw new Error('Sin conexión con el bot en Cloudflare.');
      }
      const data = await res.json().catch(() => null);
      if (!res.ok || !data) {
        const code = data?.errorCode ?? `http-${res.status}`;
        throw ERRORS[code] ? new Error(ERRORS[code]) : new ApiError(res.status, code);
      }
      return data;
    };
    this.api = new RemoteApi(env, this.call);
  }

  #view(data) {
    this.api.accountId = data.account.accountId;
    this.api.clockOffset = data.now - Date.now();
    return data;
  }

  connected() { return this.poll(); }

  async poll() { return this.#view(await this.call('state')); }

  async start(config) { return this.#view(await this.call('start', { config })); }

  async stop() { return this.#view(await this.call('stop')); }

  async close(dealId) { return this.#view(await this.call('close', { dealId })); }

  sync() { return this.call('journal'); }
}
