// Rutinista · puente entre la app y Claude (Cloudflare Worker)
//
// Se instala con el botón «Deploy to Cloudflare» del README de esta carpeta, que crea solo el espacio KV
// (binding «KV») para el catálogo compartido y los límites diarios. Después, en Settings → Variables and Secrets:
//   ANTHROPIC_API_KEY  (secreto)  tu clave de la API de Claude. Nunca va en el código ni en el repositorio.
// Opcionales (Settings → Variables and Secrets): ORIGEN (webs que pueden usarlo, separadas por comas),
//   LIMITE_DIA (análisis por persona y día, 20), LIMITE_TOTAL (análisis al día entre todos, 150),
//   MODELO (claude-sonnet-5-5), WORKSPACE_ID (solo si la clave no es de un espacio de trabajo).
//
// El puente no deja usar Claude para cualquier cosa: las instrucciones están aquí dentro y la app solo manda fotos o un nombre de producto.

const MODELO = 'claude-sonnet-5-5';
const ORIGEN = 'https://bejaranomarketin.github.io';
const ACT = ['retinoide', 'aha', 'bha', 'pha', 'vitc', 'niacinamida', 'ha', 'ceramidas', 'peptidos', 'azelaico', 'txa', 'arbutina', 'cica', 'pantenol', 'urea', 'zinc', 'peroxido', 'bakuchiol', 'caracol', 'pdrn', 'escualano', 'cafeina', 'espiculas', 'fisico'];
const CATS = ['limpiador', 'desmaquillante', 'tonico', 'serum', 'tratamiento', 'retinoide', 'exfoliante', 'crema', 'protector', 'contorno', 'aparato', 'espiculas', 'otro'];

const FORMATO = `Devuelve SOLO un objeto JSON con esta forma exacta:
{"found": true, "needsIngredients": false, "brand": "", "name": "", "category": "", "actives": [], "flags": {"perfume": false, "alcohol": false, "aceites": false}, "strength": 1, "spf": 0, "que_es": "", "para_que": "", "bueno": [], "malo": [], "confidence": 0.0}
Reglas:
- category: una de limpiador, desmaquillante, tonico, serum, tratamiento, retinoide, exfoliante, crema, protector, contorno, aparato, espiculas u otro. "serum" es un sérum hidratante; "tratamiento", un sérum o crema con activos como niacinamida, vitamina C o ácido azelaico; "exfoliante", lo que lleva ácidos AHA o BHA para exfoliar; "retinoide", si lleva retinol o retinal.
- actives: solo claves de esta lista, y solo si el producto las lleva: ${ACT.join(', ')}.
- flags.perfume: lleva parfum o fragrance. flags.alcohol: lleva alcohol denat. o alcohol etílico entre los primeros ingredientes. flags.aceites: lleva aceites esenciales (limonene o linalool solos no cuentan).
- strength: 1 suave, 2 media, 3 fuerte (por ejemplo, retinal al 0,1 % o ácidos por encima del 10 %).
- spf: el número de protección solar, o 0.
- que_es y para_que: una frase corta cada uno, en español de España, cercana y sin tecnicismos. bueno y malo: hasta 3 frases cortas cada uno.
- confidence: de 0 a 1, cuánto te fías de haber identificado bien el producto.
- No inventes. Si dudas de los ingredientes, baja confidence.`;
const PROMPT_FOTO = n => `Eres el analizador de productos de Rutinista, una app española de cuidado de la piel. Te paso ${n > 1 ? 'dos fotos de un producto cosmético facial: la primera, el producto; la segunda, su lista de ingredientes' : 'una foto de un producto cosmético facial'}.
Identifica el producto (marca y nombre) y lo que lleva.
- Si la foto no es de un producto de cuidado de la piel, pon "found": false.
- Si no ves la lista de ingredientes y no conoces el producto con seguridad, pon "needsIngredients": true y rellena lo que sepas.
${FORMATO}`;
const PROMPT_TEXTO = q => `Eres el buscador de productos de Rutinista, una app española de cuidado de la piel. Alguien busca este producto facial: «${q}».
Si sabes qué producto es, identifícalo (marca y nombre exactos) y di lo que lleva. Si no sabes cuál es o no es un producto de cuidado de la piel, pon "found": false. Pon siempre "needsIngredients": false.
${FORMATO}`;

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const allowed = String(env.ORIGEN || ORIGEN).split(',').map(s => s.trim()).filter(Boolean);
    const cors = { 'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0], 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400', 'Vary': 'Origin' };
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' } });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const url = new URL(req.url);
    if (url.pathname === '/') return json({ ok: true, app: 'rutinista', clave: !!env.ANTHROPIC_API_KEY, kv: !!env.KV });
    if (!allowed.includes(origin)) return json({ error: 'origen' }, 403);
    try {
      if (url.pathname === '/analizar' && req.method === 'POST') return await analizar(req, env, json);
      if (url.pathname === '/catalogo' && req.method === 'GET') return json({ productos: (await kvGet(env, 'catalogo')) || [] });
      if (url.pathname === '/catalogo' && req.method === 'POST') return await anadir(req, env, json);
      return json({ error: 'ruta' }, 404);
    } catch (e) {
      return json({ error: 'interno' }, 500);
    }
  }
};

async function analizar(req, env, json) {
  if (!env.ANTHROPIC_API_KEY) return json({ error: 'sin_clave' }, 503);
  const body = await req.json().catch(() => null);
  if (!body || (body.modo !== 'foto' && body.modo !== 'texto')) return json({ error: 'peticion' }, 400);
  const content = [];
  if (body.modo === 'foto') {
    const imgs = Array.isArray(body.imagenes) ? body.imagenes.slice(0, 2) : [];
    if (!imgs.length) return json({ error: 'peticion' }, 400);
    for (const im of imgs) {
      const type = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(im && im.type) ? im.type : null;
      const data = im && typeof im.data === 'string' ? im.data : '';
      if (!type || !data || data.length > 4000000 || !/^[A-Za-z0-9+/=]+$/.test(data.slice(0, 200))) return json({ error: 'imagen' }, 400);
      content.push({ type: 'image', source: { type: 'base64', media_type: type, data } });
    }
    content.push({ type: 'text', text: PROMPT_FOTO(imgs.length) });
  } else {
    const q = String(body.q || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 120);
    if (!q) return json({ error: 'peticion' }, 400);
    content.push({ type: 'text', text: PROMPT_TEXTO(q) });
  }
  const ip = req.headers.get('CF-Connecting-IP') || 'desconocida';
  const tope = await contar(env, [['ip:' + ip, Number(env.LIMITE_DIA) || 20, 'limite'], ['total', Number(env.LIMITE_TOTAL) || 150, 'limite_total']]);
  if (tope) return json({ error: tope }, 429);
  const headers = { 'content-type': 'application/json', 'anthropic-version': '2026-10-21', 'authorization': 'Bearer ' + env.ANTHROPIC_API_KEY };
  if (env.WORKSPACE_ID) headers['anthropic-workspace-id'] = env.WORKSPACE_ID;
  const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers, body: JSON.stringify({ model: env.MODELO || MODELO, max_tokens: 900, messages: [{ role: 'user', content }] }) });
  const out = await r.json().catch(() => null);
  if (!r.ok) {
    const msg = String((out && out.error && out.error.message) || '');
    if (/credit balance|billing|saldo/i.test(msg)) return json({ error: 'saldo' }, 402);
    if (r.status === 429 || r.status === 529 || r.status >= 500) return json({ error: 'ocupado' }, 503);
    if (r.status === 401 || r.status === 403) return json({ error: 'clave' }, 503);
    return json({ error: 'claude', estado: r.status }, 502);
  }
  const text = ((out && out.content) || []).filter(c => c.type === 'text').map(c => c.text).join('');
  const resultado = leerJSON(text);
  if (!resultado) return json({ error: 'formato' }, 502);
  return json({ resultado });
}

async function anadir(req, env, json) {
  if (!env.KV) return json({ error: 'sin_kv' }, 503);
  const p = limpiar(await req.json().catch(() => null));
  if (!p) return json({ error: 'peticion' }, 400);
  const ip = req.headers.get('CF-Connecting-IP') || 'desconocida';
  const tope = await contar(env, [['cat:' + ip, 20, 'limite']]);
  if (tope) return json({ error: tope }, 429);
  const lista = (await kvGet(env, 'catalogo')) || [];
  if (lista.some(x => x.id === p.id)) return json({ ok: true });
  lista.unshift(p);
  try { await env.KV.put('catalogo', JSON.stringify(lista.slice(0, 400))); } catch (e) { return json({ error: 'ocupado' }, 503); }
  return json({ ok: true });
}

function limpiar(x) {
  if (!x || typeof x !== 'object' || !/^u-[a-z0-9]{1,16}$/.test(String(x.id))) return null;
  const s = (v, n) => typeof v === 'string' ? v.replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, n) : '';
  const num = (v, a, b, d) => { const n = Number(v); return Number.isFinite(n) ? Math.max(a, Math.min(b, Math.round(n))) : d; };
  return {
    id: x.id, b: s(x.b, 40) || 'Sin marca', n: s(x.n, 90) || 'Producto', c: CATS.includes(x.c) ? x.c : 'otro',
    a: Array.isArray(x.a) ? [...new Set(x.a.filter(k => ACT.includes(k)))] : [], f: typeof x.f === 'string' ? x.f.replace(/[^ple]/g, '').slice(0, 3) : '',
    lvl: num(x.lvl, 1, 3, 1), spf: num(x.spf, 0, 100, 0), mild: x.mild ? 1 : 0, at: new Date().toISOString().slice(0, 10)
  };
}

// Cuenta usos del día. Lee todos los contadores y solo suma si ninguno ha llegado a su máximo.
// Devuelve el código del límite alcanzado, o null si se puede seguir. Si KV falla, deja pasar:
// el tope de verdad es el saldo prepagado. KV solo admite una escritura por segundo en la misma clave,
// así que un fallo al guardar el contador no debe romper el análisis.
async function contar(env, checks) {
  if (!env.KV) return null;
  const dia = new Date().toISOString().slice(0, 10);
  const claves = checks.map(c => 'n:' + c[0] + ':' + dia);
  let n;
  try { n = (await Promise.all(claves.map(k => env.KV.get(k)))).map(v => Number(v) || 0); } catch (e) { return null; }
  for (let i = 0; i < checks.length; i++) if (n[i] >= checks[i][1]) return checks[i][2];
  await Promise.all(claves.map((k, i) => env.KV.put(k, String(n[i] + 1), { expirationTtl: 172800 }).catch(() => null)));
  return null;
}

async function kvGet(env, k) {
  if (!env.KV) return null;
  try { const v = await env.KV.get(k); return v ? JSON.parse(v) : null; } catch (e) { return null; }
}

function leerJSON(t) {
  try { return JSON.parse(t); } catch (e) { /* sigue */ }
  const m = String(t).match(/```(?:json)?\s*([\s\S]*?)```/);
  if (m) { try { return JSON.parse(m[1]); } catch (e) { /* sigue */ } }
  const i = t.indexOf('{'), j = t.lastIndexOf('}');
  if (i >= 0 && j > i) { try { return JSON.parse(t.slice(i, j + 1)); } catch (e) { /* nada */ } }
  return null;
}
