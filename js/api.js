// Cliente de la API REST de Capital.com para navegador y para el Worker.
const HOSTS = {
  demo: 'https://demo-api-capital.backend-capital.com',
  live: 'https://api-capital.backend-capital.com',
};

const MIN_GAP_MS = 120; // límite oficial: 10 peticiones/s
const parse = (text) => {
  try { return JSON.parse(text); } catch { return null; }
};
const utc = (ms) => new Date(ms).toISOString().slice(0, 19);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ERRORS = {
  'error.invalid.api.key': 'API key no válida o inactiva.',
  'error.invalid.details': 'Correo o contraseña de la API key incorrectos.',
  'error.too-many.requests': 'Capital.com pide ir más despacio; se reintentará.',
  'error.not-found.epic': 'Instrumento no encontrado.',
  'sin-conexion': 'Sin conexión con Capital.com.',
  'cuenta-cambiada': 'La cuenta activa en Capital.com ha cambiado.',
};
export const describe = (e) => ERRORS[e.code] ?? e.message;

export class ApiError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export class CapitalApi {
  #credentials;
  #tokens;
  #login = null;
  #queue = Promise.resolve();

  // session y onSession permiten al Worker reutilizar la sesión entre ejecuciones.
  // canDelete: los navegadores no pueden usar DELETE porque la API lo bloquea por CORS.
  constructor({ env, apiKey, identifier, password, fetchOptions = {}, canDelete = false, session, onSession }) {
    this.env = env;
    this.base = `${HOSTS[env]}/api/v1`;
    this.#credentials = { apiKey, identifier, password };
    this.fetchOptions = fetchOptions;
    this.canDelete = canDelete;
    this.#tokens = session?.tokens ?? null;
    this.accountId = session?.accountId ?? null;
    this.onSession = onSession;
    this.clockOffset = 0;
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
        signal: AbortSignal.timeout(20000),
        ...this.fetchOptions,
      });
    } catch {
      throw new ApiError(0, 'sin-conexion');
    }
    const text = await res.text().catch(() => '');
    if (!res.ok) throw new ApiError(res.status, parse(text)?.errorCode ?? `http-${res.status}`);
    return { text, headers: res.headers };
  }

  // Varias peticiones con la sesión caducada comparten un único login.
  login() {
    this.#login ??= this.#doLogin().finally(() => { this.#login = null; });
    return this.#login;
  }

  async #doLogin() {
    const { apiKey, identifier, password } = this.#credentials;
    const { text, headers } = await this.#fetch('POST', '/session', {
      headers: { 'X-CAP-API-KEY': apiKey },
      body: { identifier, password, encryptedPassword: false },
    });
    const data = parse(text);
    const cst = headers.get('CST');
    const token = headers.get('X-SECURITY-TOKEN');
    if (!cst || !token) throw new ApiError(0, 'sesion-sin-tokens');
    if (data?.accountType !== 'CFD') throw new ApiError(0, `Tipo de cuenta no admitido: ${data?.accountType}.`);
    if (this.accountId && data.currentAccountId !== this.accountId) {
      throw new ApiError(401, 'cuenta-cambiada');
    }
    this.accountId = data.currentAccountId;
    this.#tokens = { CST: cst, 'X-SECURITY-TOKEN': token };
    this.onSession?.({ tokens: this.#tokens, accountId: this.accountId });
  }

  // Un 401 significa que la petición se rechazó: se puede repetir tras el login.
  // Cualquier otro fallo NO se reintenta, para no duplicar órdenes.
  async requestText(method, path, body) {
    if (!this.#tokens) await this.login();
    const used = this.#tokens;
    try {
      return (await this.#fetch(method, path, { headers: used, body })).text;
    } catch (e) {
      if (e.status !== 401) throw e;
      if (used === this.#tokens) await this.login(); // si no, otra petición ya renovó la sesión
      return (await this.#fetch(method, path, { headers: this.#tokens, body })).text;
    }
  }

  async request(method, path, body) {
    const data = parse(await this.requestText(method, path, body));
    if (!data) throw new ApiError(0, 'respuesta-no-valida');
    return data;
  }

  async syncClock() {
    const { text } = await this.#fetch('GET', '/time');
    this.clockOffset = parse(text).serverTime - Date.now();
  }

  async account() {
    const { accounts } = await this.request('GET', '/accounts');
    const account = accounts.find((a) => a.accountId === this.accountId);
    if (!account) throw new ApiError(0, 'cuenta-no-encontrada');
    return account;
  }

  preferences() {
    return this.request('GET', '/accounts/preferences');
  }

  async positions() {
    return (await this.request('GET', '/positions')).positions;
  }

  market(epic) {
    return this.request('GET', `/markets/${encodeURIComponent(epic)}`);
  }

  // Ficha y precio de una lista (máximo 50). Omite los que no existen en esta cuenta.
  async markets(epics) {
    return (await this.request('GET', `/markets?epics=${epics.map(encodeURIComponent).join(',')}`)).marketDetails ?? [];
  }

  async search(term) {
    return (await this.request('GET', `/markets?searchTerm=${encodeURIComponent(term)}`)).markets;
  }

  // Las últimas `max` velas (máximo 1000), o las últimas hasta el momento `to`.
  async prices(epic, resolution, max, to) {
    const { prices } = await this.request(
      'GET', `/prices/${encodeURIComponent(epic)}?resolution=${resolution}&max=${max}${to ? `&to=${utc(to)}` : ''}`);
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
    return (await this.request('GET', `/history/transactions?from=${utc(from)}&to=${utc(to)}`)).transactions;
  }

  // El rango máximo que admite la API es de un día.
  async activity(dealId, from, to) {
    return (await this.request(
      'GET', `/history/activity?detailed=true&dealId=${encodeURIComponent(dealId)}&from=${utc(from)}&to=${utc(to)}`)).activities;
  }

  // Un 200 al enviar no garantiza el resultado: hay que consultar la confirmación.
  async #confirm({ dealReference }) {
    for (let i = 0; i < 6; i++) {
      await sleep(700);
      try {
        return await this.request('GET', `/confirms/${encodeURIComponent(dealReference)}`);
      } catch {
        // Aún sin confirmar, o fallo de red: se vuelve a consultar, nunca a enviar.
      }
    }
    return { dealReference, dealStatus: 'UNCONFIRMED' };
  }

  async order(body) {
    return this.#confirm(await this.request('POST', '/positions', body));
  }

  async closeDeal(dealId) {
    return this.#confirm(await this.request('DELETE', `/positions/${encodeURIComponent(dealId)}`));
  }
}
