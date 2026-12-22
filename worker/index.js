// Bot 24/7 en Cloudflare. Un cron despierta cada minuto a un Durable Object por cuenta
// (demo y real): solo existe una instancia de cada uno, así que no puede duplicar órdenes.
import { DurableObject } from 'cloudflare:workers';
import { ApiError, CapitalApi, describe } from '../js/api.js';
import { Engine, MAX_EPICS } from '../js/engine.js';
import { Journal } from '../js/journal.js';

const ENVS = ['demo', 'live'];
const SECRETS = ['CAPITAL_API_KEY', 'CAPITAL_IDENTIFIER', 'CAPITAL_PASSWORD'];
const MIN_PASSWORD = 16;
// La web solo puede leer; las órdenes salen únicamente del motor.
const READABLE = /^\/(accounts|accounts\/preferences|positions|markets|markets\/[\w.%\-]+|prices\/[\w.%\-]+|history\/(activity|transactions))(\?[^#]*)?$/;

const missingSecrets = (env) => SECRETS.filter((name) => !env[name]);

export class Bot extends DurableObject {
  #engine = null;

  #open(name) {
    if (this.#engine) return this.#engine;
    const missing = missingSecrets(this.env);
    if (missing.length) throw new ApiError(400, `Faltan claves en Cloudflare: ${missing.join(', ')}.`);
    const { kv } = this.ctx.storage;
    let api;
    // El saldo del día y el diario son de cada cuenta de Capital.com; el resto, del bot.
    const id = (key) => (['day', 'journal'].includes(key) ? `${key}.${api.accountId}` : key);
    const store = { get: (key, fallback) => kv.get(id(key)) ?? fallback, set: (key, value) => kv.put(id(key), value) };
    api = new CapitalApi({
      env: name, canDelete: true,
      apiKey: this.env.CAPITAL_API_KEY, identifier: this.env.CAPITAL_IDENTIFIER, password: this.env.CAPITAL_PASSWORD,
      session: store.get('session', null), onSession: (session) => store.set('session', session),
    });
    // Una revisión de velas por ejecución: el plan gratuito limita el procesador a 10 ms.
    this.#engine = new Engine({ api, store, journal: new Journal({ api, store }), checksPerTick: 1 });
    return this.#engine;
  }

  // Devuelve true si quedan instrumentos por revisar.
  async tick(name) {
    if (missingSecrets(this.env).length) return false;
    const engine = this.#open(name);
    if (!engine.running && !engine.journal.hasOpen()) return false;
    if (this.ticking) return false;
    this.ticking = true;
    try {
      return await engine.exclusive(() => engine.tick());
    } finally {
      this.ticking = false;
    }
  }

  // Devuelve { status, body } porque los errores pierden sus campos al cruzar de objeto.
  async run(name, action, params) {
    try {
      return { status: 200, body: await this.#run(this.#open(name), action, params) };
    } catch (e) {
      return { status: e.status >= 400 ? e.status : 502, body: JSON.stringify({ errorCode: describe(e) }) };
    }
  }

  async #run(engine, action, params) {
    if (action === 'read') {
      if (typeof params.path !== 'string' || !READABLE.test(params.path)) throw new ApiError(400, 'Ruta no permitida.');
      return engine.api.requestText('GET', params.path);
    }
    if (action === 'stop') { // sin esperar a la tarea en curso ni depender de Capital.com
      engine.stop();
      action = 'state';
    }
    return engine.exclusive(async () => {
      await this.#refresh(engine); // antes de actuar: así no arranca si las claves fallan
      if (action === 'journal') return JSON.stringify(await engine.journal.sync(engine.positions));
      if (action === 'start') {
        try { engine.start(params.config); } catch (e) { throw new ApiError(400, e.message); }
      } else if (action === 'close') {
        if (typeof params.dealId !== 'string') throw new ApiError(400, 'Posición no válida.');
        await engine.close(params.dealId);
      } else if (action !== 'state') {
        throw new ApiError(400, 'Acción no válida.');
      }
      return JSON.stringify({ ...engine.snapshot(), now: engine.api.now() });
    });
  }

  async #refresh(engine) {
    try {
      await engine.refresh();
    } catch (e) {
      // Con el bot parado se acepta la cuenta que esté activa ahora en Capital.com.
      if (e.code !== 'cuenta-cambiada' || engine.running) throw e;
      engine.api.accountId = null;
      await engine.refresh();
    }
  }
}

async function samePassword(given, expected) {
  const hash = (text) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  const [a, b] = await Promise.all([hash(given), hash(expected)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

const bot = (env, name) => env.BOT.getByName(name, { locationHint: 'weur' });

// Cada llamada es una ejecución aparte, con su propio límite de procesador.
async function runDue(stub, name) {
  for (let i = 0; i < MAX_EPICS && await stub.tick(name); i++);
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin');
    const headers = {
      'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN,
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json',
      Vary: 'Origin',
    };
    const reply = (status, errorCode) => new Response(JSON.stringify({ errorCode }), { status, headers });
    if (origin !== env.ALLOWED_ORIGIN) return reply(403, 'origen-no-permitido');
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          ...headers, 'Access-Control-Allow-Methods': 'POST',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '7200',
        },
      });
    }
    if (request.method !== 'POST') return reply(405, 'metodo-no-permitido');
    if (!(env.BOT_PASSWORD?.length >= MIN_PASSWORD)) return reply(503, 'sin-configurar');
    const given = request.headers.get('Authorization')?.replace(/^Bearer /, '') ?? '';
    if (!await samePassword(given, env.BOT_PASSWORD)) return reply(401, 'no-autorizado');
    if (Number(request.headers.get('Content-Length') ?? 0) > 10000) return reply(413, 'peticion-demasiado-grande');
    const { env: name, action, ...params } = await request.json().catch(() => ({}));
    if (!ENVS.includes(name)) return reply(400, 'cuenta-no-valida');
    const { status, body } = await bot(env, name).run(name, action, params);
    return new Response(body, { status, headers });
  },

  async scheduled(controller, env) {
    await Promise.allSettled(ENVS.map((name) => runDue(bot(env, name), name)));
  },
};
