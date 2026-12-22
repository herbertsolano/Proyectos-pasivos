// Cliente de la API REST de Capital.com para navegador.
// CORS solo permite GET y POST: por eso no hay DELETE/PUT (ver README).
export const HOSTS = {
  demo: 'https://demo-api-capital.backend-capital.com',
  live: 'https://api-capital.backend-capital.com',
};

const MIN_GAP_MS = 120; // límite oficial: 10 peticiones/s
const utc = (ms) => new Date(ms).toISOString().slice(0, 19);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class ApiError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export class CapitalApi {
  #credentials;
  #tokens = null;
  #login = null;
  #queue = Promise.resolve();

  constructor({ env, apiKey, identifier, password }) {
    this.env = env;
    this.base = `${HOSTS[env]}/api/v1`;
    this.#credentials = { apiKey, identifier, password };
    this.clockOffset = 0;
    this.accountId = null;
  }

  now() {
    return Date.now() + this.clockOffset;
  }

  async #fetch(method, path, { headers = {}, body } = {}) {
    const turn = this.#queue;
    this.#queue = turn.then(() => sleep(MIN_GAP_MS));
    await turn;
    let res;
    try {
      res = await fetch(this.base + path, {
        method,
        headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      throw new ApiError(0, 'sin-conexion');
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new ApiError(res.status, data?.errorCode ?? `http-${res.status}`);
    return { data, headers: res.headers };
  }

  // Varias peticiones con la sesión caducada comparten un único login.
  login() {
    this.#login ??= this.#doLogin().finally(() => { this.#login = null; });
    return this.#login;
  }

  async #doLogin() {
    const { apiKey, identifier, password } = this.#credentials;
    const { data, headers } = await this.#fetch('POST', '/session', {
      headers: { 'X-CAP-API-KEY': apiKey },
      body: { identifier, password, encryptedPassword: false },
    });
    const cst = headers.get('CST');
    const token = headers.get('X-SECURITY-TOKEN');
    if (!cst || !token) throw new ApiError(0, 'sesion-sin-tokens');
    if (this.accountId && data.currentAccountId !== this.accountId) {
      throw new ApiError(401, 'cuenta-cambiada');
    }
    this.accountId = data.currentAccountId;
    this.#tokens = { CST: cst, 'X-SECURITY-TOKEN': token };
    return data;
  }

  // Un 401 significa que la petición se rechazó: se puede repetir tras el login.
  // Cualquier otro fallo NO se reintenta, para no duplicar órdenes.
  async #request(method, path, body) {
    if (!this.#tokens) await this.login();
    try {
      return (await this.#fetch(method, path, { headers: this.#tokens, body })).data;
    } catch (e) {
      if (e.status !== 401) throw e;
      await this.login();
      return (await this.#fetch(method, path, { headers: this.#tokens, body })).data;
    }
  }

  async syncClock() {
    const { data } = await this.#fetch('GET', '/time');
    this.clockOffset = data.serverTime - Date.now();
  }

  async account() {
    const { accounts } = await this.#request('GET', '/accounts');
    const account = accounts.find((a) => a.accountId === this.accountId);
    if (!account) throw new ApiError(0, 'cuenta-no-encontrada');
    return account;
  }

  preferences() {
    return this.#request('GET', '/accounts/preferences');
  }

  async positions() {
    return (await this.#request('GET', '/positions')).positions;
  }

  market(epic) {
    return this.#request('GET', `/markets/${encodeURIComponent(epic)}`);
  }

  async search(term) {
    return (await this.#request('GET', `/markets?searchTerm=${encodeURIComponent(term)}`)).markets;
  }

  async prices(epic, resolution, max) {
    const { prices } = await this.#request(
      'GET', `/prices/${encodeURIComponent(epic)}?resolution=${resolution}&max=${max}`);
    return prices
      .map((p) => ({
        t: Date.parse(`${p.snapshotTimeUTC}Z`),
        open: p.openPrice, high: p.highPrice, low: p.lowPrice, close: p.closePrice,
      }))
      .filter((c) => [c.open, c.high, c.low, c.close].every(
        (x) => Number.isFinite(x?.bid) && Number.isFinite(x?.ask)))
      .sort((a, b) => a.t - b.t);
  }

  async transactions(from, to) {
    return (await this.#request('GET', `/history/transactions?from=${utc(from)}&to=${utc(to)}`)).transactions;
  }

  // El rango máximo que admite la API es de un día.
  async activity(dealId, from, to) {
    return (await this.#request(
      'GET', `/history/activity?detailed=true&dealId=${encodeURIComponent(dealId)}&from=${utc(from)}&to=${utc(to)}`)).activities;
  }

  // Envía la orden y espera su confirmación. Un 200 en el POST no garantiza la apertura.
  async order(body) {
    const { dealReference } = await this.#request('POST', '/positions', body);
    for (let i = 0; i < 6; i++) {
      await sleep(700);
      try {
        return await this.#request('GET', `/confirms/${encodeURIComponent(dealReference)}`);
      } catch {
        // Aún sin confirmar, o fallo de red: se vuelve a consultar, nunca a enviar.
      }
    }
    return { dealReference, dealStatus: 'UNCONFIRMED' };
  }
}
