// Lee las métricas de @hallazgo.lat con la API oficial de Meta y las guarda en metricas/.
// Corre en GitHub Actions una vez por día (workflow "Métricas de Instagram").
//
//   metricas/datos.json → todo lo leído (se acumula día a día)
//   metricas/README.md  → resumen para leer en GitHub: seguidores, qué publicación anduvo mejor, etc.
//
// Los seguidores, los "me gusta" y los comentarios se leen con el permiso básico. El alcance, las vistas,
// los guardados y los compartidos necesitan además el permiso instagram_manage_insights en el token:
// si falta, el resto se guarda igual y queda un aviso (::error::) con lo que hay que hacer.

import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const API_IG = 'https://graph.instagram.com';
const API_FB = 'https://graph.facebook.com';
let API = API_IG;
const IG_ID = (process.env.IG_ID || '17841423521488647').trim(); // id de @hallazgo.lat
const TOKEN = (process.env.IG_TOKEN || '').trim();
const ZONA = 'America/Argentina/Buenos_Aires';
const RAIZ = process.cwd();
const DIR = path.join(RAIZ, 'metricas');
const DATOS = path.join(DIR, 'datos.json');

const anotar = (tipo, msg) => console.log(`::${tipo}::${String(msg).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`);
function fail(msg) {
  console.error(`ERROR: ${msg}`);
  anotar('error', msg);
  process.exit(1);
}
if (!TOKEN) fail('Falta el secreto IG_TOKEN.');

const hoy = () => new Intl.DateTimeFormat('en-CA', { timeZone: ZONA }).format(new Date()); // AAAA-MM-DD
const fechaLocal = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: ZONA }).format(new Date(iso));
const ddmm = (f) => `${f.slice(8, 10)}/${f.slice(5, 7)}`;

async function api(endpoint, params = {}) {
  const res = await fetch(`${API}/${endpoint}?${new URLSearchParams({ ...params, access_token: TOKEN })}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const e = data.error || {};
    const err = new Error(`${endpoint}: ${e.message || `HTTP ${res.status}`} (code ${e.code ?? '-'})`);
    err.code = e.code;
    throw err;
  }
  return data;
}

// Mismo criterio que publicar.mjs: primero token de Instagram y, si no, de usuario del sistema.
async function conectar() {
  const campos = 'username,followers_count,follows_count,media_count';
  try {
    const me = await api('me', { fields: `user_id,${campos}` });
    return { igId: me.user_id, cuenta: me };
  } catch {
    API = API_FB;
    try {
      const cuenta = await api(IG_ID, { fields: `id,${campos}` });
      return { igId: cuenta.id, cuenta };
    } catch (e) {
      fail(`El token no sirvió con ninguna de las dos APIs: ${e.message}`);
    }
  }
}

// ---------- estadísticas (necesitan instagram_manage_insights) ----------
const METRICAS = {
  REELS: ['views', 'reach', 'saved', 'shares', 'total_interactions', 'ig_reels_avg_watch_time'],
  FEED: ['views', 'reach', 'saved', 'shares', 'total_interactions', 'follows', 'profile_visits'],
  STORY: ['views', 'reach', 'replies', 'shares', 'total_interactions', 'follows', 'profile_visits'],
};
const fallos = []; // mensajes de error de las estadísticas, para el aviso final
const esDePermiso = (e) => [10, 200].includes(e.code) || /permission/i.test(e.message);
let sinPermiso = false; // si falta el permiso, no tiene sentido seguir pidiendo estadísticas

// Pide todas las métricas juntas; si Instagram rechaza alguna, las pide de a una y se queda con las que anden.
async function estadisticas(id, lista) {
  if (sinPermiso) return {};
  const leer = async (metricas) => {
    const { data = [] } = await api(`${id}/insights`, { metric: metricas.join(',') });
    return Object.fromEntries(data.map((m) => [m.name, m.values?.[0]?.value ?? m.total_value?.value ?? null]));
  };
  try {
    return await leer(lista);
  } catch (e) {
    if (esDePermiso(e)) { sinPermiso = true; fallos.push(e); return {}; }
    const valores = {};
    for (const m of lista) {
      try { Object.assign(valores, await leer([m])); } catch (err) { fallos.push(err); }
    }
    return valores;
  }
}

// Totales de la cuenta para el día anterior (hora de Argentina).
async function estadisticasCuenta(igId, dia) {
  const until = Math.floor(Date.parse(`${dia}T00:00:00-03:00`) / 1000);
  const since = until - 86400;
  const nombres = { reach: 'alcance', views: 'vistas', profile_views: 'visitas_perfil', accounts_engaged: 'cuentas_que_interactuaron', total_interactions: 'interacciones' };
  const out = {};
  for (const [m, nombre] of Object.entries(nombres)) {
    if (sinPermiso) break;
    try {
      const { data = [] } = await api(`${igId}/insights`, { metric: m, period: 'day', metric_type: 'total_value', since, until });
      const v = data[0]?.total_value?.value ?? data[0]?.values?.[0]?.value;
      if (v !== undefined) out[nombre] = v;
    } catch (e) {
      fallos.push(e);
      if (esDePermiso(e)) sinPermiso = true;
    }
  }
  return out;
}

// ---------- qué post es cada publicación ----------
async function mapaDeLaCola() {
  const mapa = {}; // id de Instagram → { carpeta, tipo }
  const dirs = await readdir(path.join(RAIZ, 'posts')).catch(() => []);
  for (const d of dirs) {
    for (const [archivo, tipo] of [['publicado.json', 'post'], ['reel-publicado.json', 'reel']]) {
      try {
        const r = JSON.parse(await readFile(path.join(RAIZ, 'posts', d, archivo), 'utf8'));
        if (r.id) mapa[r.id] = { carpeta: d, tipo };
        if (r.historia) mapa[r.historia] = { carpeta: d, tipo: 'historia' };
      } catch { /* esa carpeta no tiene ese archivo */ }
    }
  }
  return mapa;
}

const tema = (caption = '') => {
  const t = caption.split('\n')[0].replace(/[\p{Extended_Pictographic}‍️]/gu, '').replace(/\s+/g, ' ').trim();
  return t.length > 70 ? `${t.slice(0, 67).trim()}…` : t;
};

// ---------- informe ----------
const n = (v) => (v === undefined || v === null ? '—' : typeof v === 'number' ? v.toLocaleString('es-AR') : v);
const signo = (v) => (v > 0 ? `+${v}` : `${v}`);
const tipoDe = (m) => (m.media_product_type === 'REELS' ? 'Reel'
  : { CAROUSEL_ALBUM: 'Carrusel', IMAGE: 'Foto', VIDEO: 'Video' }[m.media_type] || m.media_type);

function informe(d, sinPermiso) {
  const dias = d.dias;
  const ult = dias[dias.length - 1];
  const hace = (k) => dias[dias.length - 1 - k];
  const cambio = (k) => (hace(k) ? signo(ult.seguidores - hace(k).seguidores) : '—');
  const pubs = Object.values(d.publicaciones).sort((a, b) => Date.parse(b.publicado) - Date.parse(a.publicado));
  const L = [];
  L.push('# Métricas de @hallazgo.lat', '');
  L.push(`Actualizado el ${ddmm(d.actualizado.slice(0, 10))} a las ${d.actualizado.slice(11, 16)} (hora de Argentina). Se actualiza solo todos los días a la mañana.`, '');
  if (sinPermiso) {
    L.push('> ⚠️ Por ahora solo se ven seguidores, "me gusta" y comentarios. Para ver alcance, vistas, guardados y compartidos, el token necesita el permiso **instagram_manage_insights**.', '');
  }
  L.push('## Seguidores', '');
  L.push(`**${n(ult.seguidores)}** ${ult.seguidores === 1 ? 'seguidor' : 'seguidores'} · ${cambio(1)} desde ayer · ${cambio(7)} en 7 días · sigue a ${n(ult.seguidos)} · ${n(ult.publicaciones)} publicaciones`, '');
  L.push('| Día | Seguidores | Alcance del día anterior | Visitas al perfil |', '|---|---:|---:|---:|');
  for (const dia of dias.slice(-14).reverse()) L.push(`| ${ddmm(dia.fecha)} | ${n(dia.seguidores)} | ${n(dia.cuenta?.alcance)} | ${n(dia.cuenta?.visitas_perfil)} |`);
  L.push('');

  L.push('## Publicaciones', '', 'Las últimas 21, de la más nueva a la más vieja. Los números son el total desde que se publicó.', '');
  L.push('| Fecha | Tipo | Tema | Alcance | Vistas | Me gusta | Coment. | Guardados | Compartidos | Seguidores nuevos |', '|---|---|---|---:|---:|---:|---:|---:|---:|---:|');
  for (const p of pubs.slice(0, 21)) {
    const m = p.metricas || {};
    L.push(`| ${ddmm(p.fecha)} | ${p.tipo} | [${p.tema.replace(/\|/g, '/')}](${p.permalink}) | ${n(m.reach)} | ${n(m.views)} | ${n(p.me_gusta)} | ${n(p.comentarios)} | ${n(m.saved)} | ${n(m.shares)} | ${n(m.follows)} |`);
  }
  L.push('');

  const promedio = (tipo, campo) => {
    const xs = pubs.filter((p) => p.tipo === tipo).map((p) => (campo === 'me_gusta' ? p.me_gusta : p.metricas?.[campo])).filter((v) => typeof v === 'number');
    return xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null;
  };
  L.push('## Reels vs. carruseles', '', '| Promedio por publicación | Reels | Carruseles |', '|---|---:|---:|');
  for (const [campo, nombre] of [['reach', 'Alcance'], ['views', 'Vistas'], ['me_gusta', 'Me gusta'], ['shares', 'Compartidos']]) {
    L.push(`| ${nombre} | ${n(promedio('Reel', campo))} | ${n(promedio('Carrusel', campo))} |`);
  }
  L.push('');

  const historias = Object.values(d.historias).sort((a, b) => b.fecha.localeCompare(a.fecha)).slice(0, 14);
  if (historias.length) {
    L.push('## Historias', '', 'Instagram solo da estos datos mientras la historia está activa (24 horas).', '');
    L.push('| Fecha | Tema | Alcance | Vistas | Respuestas |', '|---|---|---:|---:|---:|');
    for (const h of historias) L.push(`| ${ddmm(h.fecha)} | ${h.tema.replace(/\|/g, '/')} | ${n(h.metricas?.reach)} | ${n(h.metricas?.views)} | ${n(h.metricas?.replies)} |`);
    L.push('');
  }
  return `${L.join('\n')}\n`;
}

// ---------- principal ----------
async function main() {
  const dia = hoy();
  const { igId, cuenta } = await conectar();
  console.log(`Cuenta: @${cuenta.username} · ${cuenta.followers_count} seguidores · ${API === API_FB ? 'API de Facebook' : 'API de Instagram'}`);

  await mkdir(DIR, { recursive: true });
  const d = JSON.parse(await readFile(DATOS, 'utf8').catch(() => '{}'));
  d.dias ||= []; d.publicaciones ||= {}; d.historias ||= {};
  const mapa = await mapaDeLaCola();

  // Cuenta: una fila por día (si corre dos veces el mismo día, se pisa).
  const fila = { fecha: dia, seguidores: cuenta.followers_count, seguidos: cuenta.follows_count, publicaciones: cuenta.media_count };
  const totales = await estadisticasCuenta(igId, dia);
  if (Object.keys(totales).length) fila.cuenta = totales;
  d.dias = [...d.dias.filter((x) => x.fecha !== dia), fila].sort((a, b) => a.fecha.localeCompare(b.fecha));

  // Publicaciones: los totales se actualizan cada día.
  const { data: medios = [] } = await api(`${igId}/media`, {
    fields: 'id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count', limit: '50',
  });
  for (const m of medios) {
    const producto = m.media_product_type || (m.media_type === 'VIDEO' ? 'REELS' : 'FEED');
    d.publicaciones[m.id] = {
      fecha: fechaLocal(m.timestamp),
      publicado: new Date(m.timestamp).toISOString(),
      tipo: tipoDe(m),
      tema: tema(m.caption),
      carpeta: mapa[m.id]?.carpeta || null,
      permalink: m.permalink,
      me_gusta: m.like_count ?? null,
      comentarios: m.comments_count ?? null,
      metricas: await estadisticas(m.id, METRICAS[producto] || METRICAS.FEED),
    };
  }

  // Historias activas: hay que leerlas antes de que pasen 24 horas.
  try {
    const { data: activas = [] } = await api(`${igId}/stories`, { fields: 'id,timestamp' });
    for (const h of activas) {
      const carpeta = mapa[h.id]?.carpeta;
      const post = Object.values(d.publicaciones).find((p) => p.carpeta && p.carpeta === carpeta);
      d.historias[h.id] = { fecha: fechaLocal(h.timestamp), tema: post?.tema || carpeta || '(historia)', carpeta: carpeta || null, metricas: await estadisticas(h.id, METRICAS.STORY) };
    }
  } catch (e) { fallos.push(e); }

  d.actualizado = new Intl.DateTimeFormat('sv-SE', { timeZone: ZONA, dateStyle: 'short', timeStyle: 'short' }).format(new Date()).replace(' ', 'T');
  const conEstadisticas = Object.values(d.publicaciones).some((p) => Object.keys(p.metricas || {}).length);
  await writeFile(DATOS, `${JSON.stringify(d, null, 2)}\n`);
  await writeFile(path.join(DIR, 'README.md'), informe(d, !conEstadisticas));
  console.log(`Guardado: ${medios.length} publicaciones, ${Object.keys(d.historias).length} historias, ${d.dias.length} días.`);

  if (fallos.length) {
    const permiso = fallos.find(esDePermiso);
    if (!conEstadisticas && permiso) {
      // Aviso y no error: si no, GitHub manda un email de "falló" todos los días hasta que se agregue el permiso.
      anotar('warning', `Se guardaron seguidores, "me gusta" y comentarios, pero no las estadísticas: al token le falta el permiso instagram_manage_insights. Detalle: ${permiso.message}`);
    } else {
      const unicos = [...new Set(fallos.map((e) => e.message.replace(/^\d+\//, '')))].slice(0, 5);
      anotar('warning', `Algunas métricas no se pudieron leer (${fallos.length}):\n${unicos.join('\n')}`);
    }
  }
}

main().catch((e) => fail(e.message));
