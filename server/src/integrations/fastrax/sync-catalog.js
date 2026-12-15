/**
 * Sincronización automática de catálogo Fastrax (ÚNICO flujo oficial).
 *
 * Reutiliza el cliente (ope=4 listado, ope=98 saldos, ope=99 cambios-desde), el
 * mapper y el upsert existentes. Dos modos:
 *  - `full`: recorre todo el catálogo (ope=4) + saldos (ope=98) y refresca
 *    stock/precio de los productos ya importados. Se usa en el arranque inicial.
 *    NO desactiva por ausencia en el escaneo (evita apagar productos por un ope=4
 *    incompleto); la baja se maneja solo por señal explícita de Fastrax.
 *  - `incremental`: solo los productos modificados desde la última corrida
 *    exitosa (ope=99) + saldos (ope=98) de esos SKU. Se usa cada N minutos.
 *
 * La actualización automática toca stock, disponibilidad, cost/price (cuando
 * Fastrax informa precio), external_last_sync_at y CRC. Los productos que
 * Fastrax agrega DESPUÉS del punto de partida se dan de alta solos, completos
 * (ver `autoImportNewSkus` y `fastrax_known_skus`); los que ya existían y no se
 * importaron siguen siendo alta curada (lista/panel). No pisa nombre/
 * categoría/imagen/descripción en el UPDATE (ver `upsertFastraxStockOnly`). Cada
 * corrida queda auditada en
 * `tradexpar.fastrax_sync_runs`. Una falla de la API no deja el catálogo a medias
 * sin poder auditarlo: el run queda en estado `failed`/`partial` con el detalle.
 */

import {
  fastraxConfigured,
  fastraxEnabled,
  fastraxOpe4PageSize,
  listBalancesOpe98,
  listChangedProductsOpe99,
  listProductsOpe1,
  listProductsPage,
} from "./client.js";
import { loadFastraxStockIndex, upsertFastraxStockOnly } from "./fastraxProductUpsert.js";
import { extractProductRows, fastraxRowHasStock, mapFastraxRowToProduct } from "./mapper.js";
import { importFastraxSkusToProducts } from "./controlledCatalog.js";

const DEFAULT_MAX_PAGES = 200;
const RUNS_TABLE = "fastrax_sync_runs";
const KNOWN_TABLE = "fastrax_known_skus";
/** Tope de altas automáticas por corrida (el resto entra en la siguiente). */
const AUTO_IMPORT_MAX_PER_RUN = 100;
/** Reintentos de un alta que falló (p. ej. ope=2 sin respuesta). */
const AUTO_IMPORT_MAX_ATTEMPTS = 3;

/** Candado en memoria: un solo proceso Node, evita que auto + manual se solapen. */
let SYNC_IN_PROGRESS = false;

/** ¿Hay una sincronización en curso ahora mismo? */
export function isFastraxSyncRunning() {
  return SYNC_IN_PROGRESS;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reintenta una llamada que devuelve `{ ok }` (el cliente Fastrax no lanza, ya
 * captura timeouts). Backoff exponencial. Devuelve el último resultado.
 * @template {{ ok?: boolean }} R
 * @param {() => Promise<R>} fn
 * @param {{ retries?: number, baseDelayMs?: number }} [opts]
 * @returns {Promise<R>}
 */
async function withRetries(fn, opts = {}) {
  const retries = opts.retries ?? 2;
  const baseDelayMs = opts.baseDelayMs ?? 800;
  let last;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    last = await fn();
    if (last && last.ok) return last;
    if (attempt < retries) await sleep(baseDelayMs * 2 ** attempt);
  }
  return /** @type {R} */ (last);
}

/**
 * Mezcla los saldos de ope=98 sobre el mapa `seen`. Solo pisa el stock cuando la
 * fila ope=98 informó saldo (no borra un saldo bueno con un 0 fantasma). Si
 * `onlyKnown`, ignora SKU que no estaban en `seen` (modo incremental).
 * @param {Map<string, any>} seen
 * @param {unknown} parsed98
 * @param {boolean} onlyKnown
 */
function mergeBalances(seen, parsed98, onlyKnown) {
  for (const raw of extractProductRows(parsed98)) {
    if (!raw || typeof raw !== "object") continue;
    const m = mapFastraxRowToProduct(/** @type {Record<string, unknown>} */ (raw));
    if (!m) continue;
    const prev = seen.get(m.external_sku);
    if (prev) {
      seen.set(m.external_sku, {
        ...prev,
        price: m.price || prev.price,
        stock: fastraxRowHasStock(/** @type {Record<string, unknown>} */ (raw)) ? m.stock : prev.stock,
        external_payload: m.external_payload,
      });
    } else if (!onlyKnown) {
      seen.set(m.external_sku, m);
    }
  }
}

/**
 * Recorre TODO el catálogo por ope=4 (paginado) y mezcla ope=98.
 * @param {{ maxPages?: number }} [opts]
 * @returns {Promise<{ ok: boolean, seen: Map<string, any>, error?: string, meta: Record<string, unknown> }>}
 */
async function collectFull(opts = {}) {
  const maxPages = Math.max(1, Math.min(500, Number(opts.maxPages) || DEFAULT_MAX_PAGES));
  const pageSize = fastraxOpe4PageSize();
  const seen = new Map();
  let pagesScanned = 0;

  for (let page = 1; page <= maxPages; page += 1) {
    const r = await withRetries(() => listProductsPage(page));
    if (!r.ok) {
      return { ok: false, seen, error: r.message || "ope=4 falló", meta: { ope4_page: page } };
    }
    const rows = extractProductRows(r.parsed);
    if (rows.length === 0) break;
    for (const raw of rows) {
      if (!raw || typeof raw !== "object") continue;
      const m = mapFastraxRowToProduct(/** @type {Record<string, unknown>} */ (raw));
      if (m) seen.set(m.external_sku, m);
    }
    pagesScanned = page;
    if (rows.length < pageSize) break;
  }

  const b = await withRetries(() => listBalancesOpe98());
  if (b.ok && b.parsed) mergeBalances(seen, b.parsed, false);

  // ope=1: saldos consolidados por SKU (sal + slj por depósito). Cubre productos
  // que ope=98 no devuelve cuando la cuenta API solo ve un depósito y el stock
  // está repartido en varios (confirmado por soporte Fastrax).
  const one = await withRetries(() => listProductsOpe1());
  if (one.ok && one.parsed) mergeBalances(seen, one.parsed, false);

  return {
    ok: true,
    seen,
    meta: { pages_scanned: pagesScanned, ope98_ok: !!b.ok, ope1_ok: !!one.ok },
  };
}

/**
 * Sincronización incremental. Trae los cambios reportados por ope=99 y SIEMPRE
 * consulta ope=98 + ope=1 para no depender del reporte de cambios de Fastrax
 * (que a veces no informa un cambio de stock que sí ocurrió). Los SKU que no
 * están en el catálogo local se descartan más adelante en upsertFastraxStockOnly
 * (no cuestan escritura); los que ya coinciden por CRC tampoco se reescriben.
 *
 * @param {Date | string | number} since
 * @returns {Promise<{ ok: boolean, seen: Map<string, any>, error?: string, meta: Record<string, unknown> }>}
 */
async function collectChanged(since) {
  const seen = new Map();
  // ope=99: si Fastrax responde con cambios explícitos, arrancan como base
  // (permite ver en el stats.reviewed cuánto "priorizó" Fastrax).
  const r = await withRetries(() => listChangedProductsOpe99(since));
  const ope99Ok = !!r.ok;
  if (ope99Ok) {
    for (const raw of extractProductRows(r.parsed)) {
      if (!raw || typeof raw !== "object") continue;
      const m = mapFastraxRowToProduct(/** @type {Record<string, unknown>} */ (raw));
      if (m) seen.set(m.external_sku, m);
    }
  }
  const ope99Changed = seen.size;

  // Saldos frescos SIEMPRE: agrega todos los SKU que Fastrax lista con stock,
  // aunque ope=99 no los haya reportado. Así el sync de 10 min agarra cambios
  // que Fastrax omite en su feed de cambios.
  const b = await withRetries(() => listBalancesOpe98());
  if (b.ok && b.parsed) mergeBalances(seen, b.parsed, false);
  const one = await withRetries(() => listProductsOpe1());
  if (one.ok && one.parsed) mergeBalances(seen, one.parsed, false);

  return {
    ok: true,
    seen,
    meta: {
      ope99_ok: ope99Ok,
      ope99_changed: ope99Changed,
      ope98_ok: !!b.ok,
      ope1_ok: !!one.ok,
    },
  };
}

/**
 * Aplica los upserts stock-only. Nunca lanza: acumula fallos por fila.
 * @param {import('@supabase/supabase-js').SupabaseClient} sb
 * @param {Map<string, any>} seen
 */
async function applyUpserts(sb, seen) {
  // skipped = SKU de Fastrax que no está importado en el catálogo local (el alta
  // es curada, no automática), o cuyo origen ya no es 'fastrax'.
  const stats = { reviewed: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0, new_detected: 0 };
  const errors = [];
  // SKU de Fastrax que NO están en el catálogo local (candidatos a importar con
  // confirmación; no se dan de alta solos). Se guardan hasta 200 en meta.
  const newSkus = [];
  // Índice del catálogo local en una sola lectura (ver loadFastraxStockIndex). Si
  // falla, se sigue como antes (consulta por SKU): la sync nunca se frena por esto.
  let index;
  try {
    index = await loadFastraxStockIndex(sb);
  } catch (e) {
    console.warn("[fastrax/sync] indice local no disponible, consulta por SKU:", e instanceof Error ? e.message : e);
  }
  for (const m of seen.values()) {
    stats.reviewed += 1;
    const u = await upsertFastraxStockOnly(sb, m, { skipUnchanged: true, index });
    if (!u.ok) {
      stats.failed += 1;
      if (errors.length < 20) errors.push(`${m.external_sku}: ${String(u.error || "upsert")}`);
    } else if (u.action === "updated") stats.updated += 1;
    else if (u.action === "skipped") {
      stats.skipped += 1;
      if (u.new_sku) {
        stats.new_detected += 1;
        newSkus.push(String(m.external_sku));
      }
    } else stats.unchanged += 1;
  }
  return { stats, errors, newSkus };
}

/**
 * Marca de la última sincronización exitosa (o parcial) para el modo incremental.
 * @param {import('@supabase/supabase-js').SupabaseClient} sb
 * @returns {Promise<Date | null>}
 */
export async function getLastSuccessfulSyncAt(sb) {
  const { data, error } = await sb
    .from(RUNS_TABLE)
    .select("finished_at")
    .in("status", ["success", "partial"])
    .not("finished_at", "is", null)
    .order("finished_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error || !data?.finished_at) return null;
  const d = new Date(data.finished_at);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Última corrida (para el panel: estado, contadores, fecha/hora). */
export async function getLastSyncRun(sb) {
  const { data, error } = await sb
    .from(RUNS_TABLE)
    .select("*")
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) return { ok: false, error: error.message };
  return { ok: true, run: data ?? null };
}

/**
 * Cantidad de SKU conocidos (0 = todavía no hay punto de partida).
 * Si la tabla no existe (migración sin aplicar) devuelve -1: no hay alta automática.
 * @param {import('@supabase/supabase-js').SupabaseClient} sb
 */
async function countKnownSkus(sb) {
  const { count, error } = await sb.from(KNOWN_TABLE).select("sku", { count: "exact", head: true });
  if (error) {
    console.warn("[fastrax/sync] sin tabla de SKU conocidos; alta automática apagada:", error.message);
    return -1;
  }
  return count ?? 0;
}

/** @param {import('@supabase/supabase-js').SupabaseClient} sb */
async function loadKnownSkus(sb) {
  /** @type {Map<string, { ok: boolean | null, attempts: number }>} */
  const known = new Map();
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await sb
      .from(KNOWN_TABLE)
      .select("sku, auto_import_ok, auto_import_attempts")
      .order("sku")
      .range(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    for (const r of data ?? []) {
      known.set(String(r.sku), { ok: r.auto_import_ok ?? null, attempts: Number(r.auto_import_attempts) || 0 });
    }
    if (!data || data.length < PAGE) break;
  }
  return known;
}

/**
 * @param {import('@supabase/supabase-js').SupabaseClient} sb
 * @param {Array<Record<string, unknown>>} rows
 */
async function upsertKnown(sb, rows) {
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await sb.from(KNOWN_TABLE).upsert(rows.slice(i, i + 500), { onConflict: "sku" });
    if (error) throw new Error(error.message);
  }
}

/**
 * Alta automática de productos nuevos de Fastrax.
 *  - `baseline`: primera vez → registra todo lo visto, sin importar nada.
 *  - si no: los SKU sin importar que no estaban registrados (o cuya alta falló
 *    menos de AUTO_IMPORT_MAX_ATTEMPTS veces) se importan con los datos
 *    completos (ope=2), igual que la importación manual del panel.
 *
 * @param {import('@supabase/supabase-js').SupabaseClient} sb
 * @param {{ baseline: boolean, allSeen: string[], newSkus: string[] }} p
 */
async function autoImportNewSkus(sb, p) {
  const stats = { auto_imported: 0, auto_import_failed: 0 };
  if (p.baseline) {
    const now = new Date().toISOString();
    await upsertKnown(sb, p.allSeen.map((sku) => ({ sku, first_seen_at: now })));
    return { stats, meta: { auto_import_baseline: p.allSeen.length } };
  }
  if (p.newSkus.length === 0) return { stats };

  const known = await loadKnownSkus(sb);
  const pending = p.newSkus.filter((sku) => {
    const k = known.get(sku);
    if (!k) return true; // nunca visto: nuevo
    return k.ok === false && k.attempts < AUTO_IMPORT_MAX_ATTEMPTS; // reintento
  });
  if (pending.length === 0) return { stats };

  const batch = pending.slice(0, AUTO_IMPORT_MAX_PER_RUN);
  const r = await importFastraxSkusToProducts(sb, batch);
  const bySku = new Map((r.results || []).map((x) => [String(x.sku), x]));
  const now = new Date().toISOString();
  const rows = batch.map((sku) => {
    const x = bySku.get(sku);
    const ok = !!x?.ok || !!x?.skipped; // skipped = ya hay un producto local con ese SKU
    if (x?.ok) stats.auto_imported += 1;
    else if (!x?.skipped) stats.auto_import_failed += 1;
    return {
      sku,
      auto_import_at: now,
      auto_import_ok: ok,
      auto_import_error: ok ? (x?.skipped ? String(x.error || "omitido") : null) : String(x?.error || "sin resultado"),
      auto_import_attempts: (known.get(sku)?.attempts ?? 0) + 1,
    };
  });
  await upsertKnown(sb, rows);
  return {
    stats,
    meta: {
      auto_imported_skus: batch.filter((sku) => bySku.get(sku)?.ok),
      ...(pending.length > batch.length ? { auto_import_pending: pending.length - batch.length } : {}),
    },
  };
}

/**
 * Ejecuta una sincronización completa del catálogo Fastrax y la audita.
 *
 * @param {import('@supabase/supabase-js').SupabaseClient} sb
 * @param {{
 *   mode?: 'full' | 'incremental',
 *   trigger?: 'auto' | 'manual',
 *   since?: Date | string | number | null,
 *   maxPages?: number,
 * }} [options]
 * @returns {Promise<Record<string, unknown>>}
 */
export async function runFastraxCatalogSync(sb, options = {}) {
  if (SYNC_IN_PROGRESS) {
    return { ok: false, busy: true, error: "SYNC_IN_PROGRESS" };
  }
  if (!fastraxEnabled()) return { ok: false, error: "FASTRAX_DISABLED" };
  if (!fastraxConfigured()) return { ok: false, error: "Fastrax no configurado (FASTRAX_* en .env)" };

  const trigger = options.trigger === "manual" ? "manual" : "auto";
  let mode = options.mode === "full" ? "full" : "incremental";
  // Sin marca previa no hay "desde": arrancamos con un full.
  let since = options.since ? new Date(options.since) : null;
  if (mode === "incremental" && (!since || Number.isNaN(since.getTime()))) {
    since = await getLastSuccessfulSyncAt(sb);
    if (!since) mode = "full";
  }

  // Sin punto de partida de SKU conocidos: esta corrida tiene que ser full para
  // registrar TODO el catálogo de Fastrax (el incremental solo trae lo que tiene
  // stock y dejaría afuera productos viejos que después parecerían "nuevos").
  const knownCount = await countKnownSkus(sb);
  const knownBaseline = knownCount === 0;
  if (knownBaseline) mode = "full";

  SYNC_IN_PROGRESS = true;
  const startedAt = new Date().toISOString();
  let runId = null;
  const meta = {};

  // Registrar la corrida (best-effort: si falla el insert, igual sincronizamos).
  try {
    const { data, error } = await sb
      .from(RUNS_TABLE)
      .insert([{ started_at: startedAt, status: "running", mode, trigger, since: since ? since.toISOString() : null }])
      .select("id")
      .maybeSingle();
    if (!error && data?.id) runId = data.id;
  } catch (e) {
    console.error("[fastrax/sync] no se pudo registrar el run:", e);
  }

  const finish = async (status, stats, errorMessage) => {
    SYNC_IN_PROGRESS = false;
    if (runId) {
      try {
        await sb
          .from(RUNS_TABLE)
          .update({
            finished_at: new Date().toISOString(),
            status,
            stats: stats || {},
            error_message: errorMessage || null,
            meta,
          })
          .eq("id", runId);
      } catch (e) {
        console.error("[fastrax/sync] no se pudo cerrar el run:", e);
      }
    }
    return { ok: status !== "failed", status, mode, trigger, run_id: runId, stats: stats || {}, error: errorMessage || undefined, meta };
  };

  try {
    // 1) Recolectar. El incremental ahora consulta ope=98/ope=1 directo (no
    // depende solo de ope=99), así que no necesita fallback a full por fallo de 99.
    let collected;
    if (mode === "incremental" && since) {
      collected = await collectChanged(since);
    } else {
      collected = await collectFull({ maxPages: options.maxPages });
    }
    Object.assign(meta, collected.meta || {});

    if (!collected.ok) {
      // La API no respondió: no tocamos el catálogo (sin estado parcial silencioso).
      return finish("failed", { reviewed: 0 }, collected.error || "fallo al leer Fastrax");
    }

    // 2) Aplicar cambios de stock/estado.
    const { stats, errors, newSkus } = await applyUpserts(sb, collected.seen);
    if (errors.length) meta.upsert_errors = errors;

    // 3) Alta automática de productos NUEVOS de Fastrax (ver fastrax_known_skus).
    // Nunca frena la sincronización: si falla, queda en meta y se reintenta.
    if (knownCount >= 0) try {
      const auto = await autoImportNewSkus(sb, {
        baseline: knownBaseline,
        allSeen: [...collected.seen.keys()],
        newSkus,
      });
      Object.assign(stats, auto.stats);
      if (auto.meta) Object.assign(meta, auto.meta);
    } catch (e) {
      meta.auto_import_error = e instanceof Error ? e.message : String(e);
      console.error("[fastrax/sync] alta automática:", e);
    }

    if (newSkus.length) {
      meta.new_skus = newSkus.slice(0, 200);
      meta.new_skus_note = "SKU de Fastrax no importados al catálogo (alta curada, requiere confirmación)";
    }

    // NOTA: NO se desactivan productos por "no aparecer en el escaneo". Un ope=4
    // incompleto (cap de páginas, respuesta parcial) apagaría productos buenos y
    // les pondría stock 0 —justo la "falla temporal" que hay que evitar—. La baja
    // de disponibilidad se maneja SOLO por señal explícita de Fastrax (bloqueo /
    // precio 0), dentro de upsertFastraxStockOnly (external_active).

    const hadFailures = stats.failed > 0;
    const status = hadFailures ? "partial" : "success";
    const errMsg = hadFailures ? (errors[0] || "fallos parciales") : null;
    return finish(status, stats, errMsg);
  } catch (e) {
    console.error("[fastrax/sync] excepción:", e);
    return finish("failed", { reviewed: 0 }, e instanceof Error ? e.message : String(e));
  }
}
