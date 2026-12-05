/* ==========================================================================
   SAM PREP — Einkaufsliste · Wochenplan mit Rezepten · Naehrwert-Tracker
   Mehrbenutzer: Login per Magic Link, jedes Konto sieht nur eigene Daten.
   ========================================================================== */

const DEFAULT_CATS = ["Obst & Gemüse", "Gläser & Konserven", "Kräuter & Gewürze", "Getreide", "Milchprodukte", "TK", "Getränke"];

/* ---------- Helfer ---------- */
function uid(p) { return p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
/* Datum immer LOKAL bilden. toISOString() rechnet in UTC um und liefert in
   Zeitzonen oestlich von Greenwich den Vortag - das hat die Wochenleiste verschoben. */
function isoOf(d) { const p = n => String(n).padStart(2, "0"); return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()); }
function todayISO() { return isoOf(new Date()); }
function addDaysISO(iso, n) { const d = new Date(iso + "T00:00:00"); d.setDate(d.getDate() + n); return isoOf(d); }
function shiftMonthISO(iso, n) { const d = new Date(iso + "T00:00:00"); d.setMonth(d.getMonth() + n); return isoOf(d); }
function firstOfMonthISO(iso) { const d = new Date(iso + "T00:00:00"); d.setDate(1); return isoOf(d); }
function mondayOfISO(iso) { const d = new Date(iso + "T00:00:00"); const off = (d.getDay() + 6) % 7; d.setDate(d.getDate() - off); return isoOf(d); }
function formatDayLabel(iso) {
  const d = new Date(iso + "T00:00:00");
  return `${d.toLocaleDateString("de-DE", { weekday: "long" })}, ${d.toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit" })}`;
}
function formatDate(ts) { if (!ts) return ""; return new Date(ts).toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit", year: "numeric" }); }

/* Liste als Textdatei herunterladen (reiner Export, ändert nichts an der DB) */
function exportListText(listId) {
  const list = getList(listId); if (!list) return "";
  let out = list.name + " — " + new Date().toLocaleDateString("de-DE") + "\n" + "=".repeat(24) + "\n\n";
  catsOfList(listId).forEach(cat => {
    const items = itemsOfCat(cat.id);
    if (!items.length) return;
    out += cat.name.toUpperCase() + "\n";
    items.slice().sort((a, b) => (b.flagged ? 1 : 0) - (a.flagged ? 1 : 0)).forEach(it => {
      out += "  [" + (it.checked ? "x" : " ") + "] " + (it.flagged ? "! " : "") + it.text + (it.calories ? " (" + it.calories + " kcal)" : "") + "\n";
    });
    out += "\n";
  });
  return out;
}
function downloadText(filename, text) {
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

/* ==========================================================================
   DATENSCHICHT — Supabase (Echtzeit) mit localStorage-Fallback
   ========================================================================== */
const cfg = window.APP_CONFIG || {};
let sb = null;
if (window.supabase && cfg.SUPABASE_URL && cfg.SUPABASE_ANON_KEY) {
  try { sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY); }
  catch (e) { console.warn("Supabase-Init fehlgeschlagen:", e); }
}
const REMOTE = !!sb;
const FUNCTIONS_BASE = cfg.SUPABASE_URL ? `${cfg.SUPABASE_URL}/functions/v1` : "";
const STORAGE_KEY = "samprep_state_v1";

let state = { lists: [], categories: [], shopping: [], calendar: [], recipes: [], foodLog: [], goals: null, foods: [] };
let trackerDate = null;
let expandedNote = null;
let currentImport = null;
let activeListId = null;
let showHistory = false;
let expandedRecipe = null;
let importMsg = {};

/* Kalender-UI */
let calView = "week";
let calAnchor = todayISO();
let expandedCal = null;

/* View-Navigation (Eltern für Zurück-Button) */
const VIEW_PARENT = { lists: "dashboard", listdetail: "lists", calendar: "dashboard", tracker: "dashboard", prospekte: "dashboard" };
let currentView = "dashboard";

/* ---------- Lokal-Modus ---------- */
function localLoad() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) { state = JSON.parse(raw); }
  } catch (e) { /* ignorieren */ }
  if (!state.lists || !state.lists.length) {
    const id = "list_default";
    state = { lists: [{ id, name: "Wocheneinkauf", sort_order: 1, completed_at: null }], categories: [], shopping: [], calendar: [], recipes: [] };
    DEFAULT_CATS.forEach((name, i) => state.categories.push({ id: uid("cat_"), list_id: id, name, sort_order: i + 1 }));
    localSave();
  }
  ["lists", "categories", "shopping", "calendar", "recipes"].forEach(k => { if (!state[k]) state[k] = []; });
}
function localSave() { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); }

/* ---------- Supabase-Modus ---------- */
let lastSyncProblem = "";
async function remoteFetchAll() {
  const q = [
    ["lists", () => sb.from("shopping_lists").select("*").order("sort_order")],
    ["categories", () => sb.from("categories").select("*").order("sort_order")],
    ["shopping", () => sb.from("shopping_items").select("*").order("created_at")],
    ["calendar", () => sb.from("calendar_entries").select("*").order("plan_date")],
    ["recipes", () => sb.from("recipes").select("*").order("created_at")],
    ["foodLog", () => sb.from("food_log").select("*").order("created_at")],
    ["goals", () => sb.from("nutrition_goals").select("*").eq("id", "default").maybeSingle()],
    ["foods", () => sb.from("foods").select("*").order("created_at", { ascending: false })],
  ];
  const results = await Promise.allSettled(q.map(([, fn]) => fn()));
  const data = {}, failed = [];
  results.forEach((res, i) => {
    const key = q[i][0];
    if (res.status === "fulfilled" && !res.value.error) data[key] = res.value.data;
    else { failed.push(key); console.warn("Sync-Problem bei", key, res.status === "fulfilled" ? res.value.error : res.reason); }
  });
  // Ohne diese drei ist die App nicht brauchbar -> echter Fehler
  const core = ["lists", "categories", "shopping"];
  if (core.some(k => failed.includes(k))) throw new Error("Kerndaten nicht ladbar: " + failed.join(", "));

  state.lists = data.lists || [];
  state.categories = data.categories || [];
  state.shopping = data.shopping || [];
  if (data.calendar) state.calendar = data.calendar;
  if (data.recipes) state.recipes = data.recipes.map(r => ({ ...r, ingredients: r.ingredients || [] }));
  if (data.foodLog) state.foodLog = data.foodLog;
  if ("goals" in data) state.goals = data.goals || null;
  if (data.foods) state.foods = data.foods;
  lastSyncProblem = failed.length ? failed.join(", ") : "";
}

let refreshTimer = null;
function scheduleRemoteRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => { try { await remoteFetchAll(); ensureActiveList(); renderAll(); } catch (e) { console.warn(e); } }, 150);
}
function remoteSubscribe() {
  sb.channel("app-realtime").on("postgres_changes", { event: "*", schema: "public" }, scheduleRemoteRefresh).subscribe();
}

/* ---------- Abgeleitete Daten ---------- */
function activeLists() { return state.lists.filter(l => !l.completed_at).sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0)); }
function historyFor(name, excludeId) {
  return state.lists.filter(l => l.name === name && l.completed_at && l.id !== excludeId)
    .sort((a, b) => (a.completed_at < b.completed_at ? 1 : -1)).slice(0, 2);
}
function catsOfList(listId) { return state.categories.filter(c => c.list_id === listId).sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0)); }
function itemsOfCat(catId) { return state.shopping.filter(i => i.category === catId); }
function itemsOfList(listId) { const ids = new Set(catsOfList(listId).map(c => c.id)); return state.shopping.filter(i => ids.has(i.category)); }
function getList(id) { return state.lists.find(l => l.id === id); }
function ensureActiveList() {
  const act = activeLists();
  if (!act.length) return;
  if (!activeListId || !act.find(l => l.id === activeListId)) activeListId = act[0].id;
}

/* ---------- Mutationen: Listen ---------- */
async function mutAddList(name) {
  const id = uid("list_");
  const sort = state.lists.reduce((m, l) => Math.max(m, l.sort_order || 0), 0) + 1;
  if (REMOTE) {
    await sb.from("shopping_lists").insert({ id, name, sort_order: sort });
    await sb.from("categories").insert(DEFAULT_CATS.map((n, i) => ({ id: uid("cat_"), list_id: id, name: n, sort_order: i + 1 })));
    await remoteFetchAll();
  } else {
    state.lists.push({ id, name, sort_order: sort, completed_at: null });
    DEFAULT_CATS.forEach((n, i) => state.categories.push({ id: uid("cat_"), list_id: id, name: n, sort_order: i + 1 }));
    localSave();
  }
  renderAll();
}
async function mutRenameList(id, name) {
  if (REMOTE) { await sb.from("shopping_lists").update({ name }).eq("id", id); await remoteFetchAll(); }
  else { const l = getList(id); if (l) l.name = name; localSave(); }
  renderAll();
}
async function mutDeleteList(id) {
  if (REMOTE) {
    const catIds = catsOfList(id).map(c => c.id);
    if (catIds.length) await sb.from("shopping_items").delete().in("category", catIds);
    await sb.from("categories").delete().eq("list_id", id);
    await sb.from("shopping_lists").delete().eq("id", id);
    await remoteFetchAll();
  } else {
    const catIds = new Set(catsOfList(id).map(c => c.id));
    state.shopping = state.shopping.filter(i => !catIds.has(i.category));
    state.categories = state.categories.filter(c => c.list_id !== id);
    state.lists = state.lists.filter(l => l.id !== id);
    localSave();
  }
  if (activeListId === id) { activeListId = null; ensureActiveList(); }
  renderAll();
}
async function mutCompleteList(id) {
  const list = getList(id); if (!list) return;
  const newId = uid("list_");
  const cats = catsOfList(id);
  if (REMOTE) {
    await sb.from("shopping_lists").update({ completed_at: new Date().toISOString() }).eq("id", id);
    await sb.from("shopping_lists").insert({ id: newId, name: list.name, sort_order: list.sort_order });
    if (cats.length) await sb.from("categories").insert(cats.map(c => ({ id: uid("cat_"), list_id: newId, name: c.name, sort_order: c.sort_order })));
    await remoteFetchAll();
    // Historie auf 2 begrenzen
    const old = state.lists.filter(l => l.name === list.name && l.completed_at).sort((a, b) => (a.completed_at < b.completed_at ? 1 : -1)).slice(2);
    for (const l of old) {
      const cids = catsOfList(l.id).map(c => c.id);
      if (cids.length) await sb.from("shopping_items").delete().in("category", cids);
      await sb.from("categories").delete().eq("list_id", l.id);
      await sb.from("shopping_lists").delete().eq("id", l.id);
    }
    if (old.length) await remoteFetchAll();
  } else {
    list.completed_at = new Date().toISOString();
    state.lists.push({ id: newId, name: list.name, sort_order: list.sort_order, completed_at: null });
    cats.forEach(c => state.categories.push({ id: uid("cat_"), list_id: newId, name: c.name, sort_order: c.sort_order }));
    const old = state.lists.filter(l => l.name === list.name && l.completed_at).sort((a, b) => (a.completed_at < b.completed_at ? 1 : -1)).slice(2);
    old.forEach(l => {
      const cids = new Set(catsOfList(l.id).map(c => c.id));
      state.shopping = state.shopping.filter(i => !cids.has(i.category));
      state.categories = state.categories.filter(c => c.list_id !== l.id);
      state.lists = state.lists.filter(x => x.id !== l.id);
    });
    localSave();
  }
  activeListId = newId;
  renderAll();
}
async function mutCopyFromList(sourceId, targetId) {
  const items = itemsOfList(sourceId);
  let targetCats = catsOfList(targetId);
  for (const it of items) {
    const srcCat = state.categories.find(c => c.id === it.category);
    const name = srcCat ? srcCat.name : "Sonstiges";
    let tcat = targetCats.find(c => c.name === name);
    if (!tcat) {
      const nid = uid("cat_");
      const order = targetCats.reduce((m, c) => Math.max(m, c.sort_order || 0), 0) + 1;
      tcat = { id: nid, list_id: targetId, name, sort_order: order };
      if (REMOTE) await sb.from("categories").insert({ id: nid, list_id: targetId, name, sort_order: order });
      else state.categories.push(tcat);
      targetCats.push(tcat);
    }
    if (REMOTE) await sb.from("shopping_items").insert({ list_id: targetId, category: tcat.id, text: it.text, calories: it.calories ?? null });
    else state.shopping.push({ id: uid("s"), list_id: targetId, category: tcat.id, text: it.text, calories: it.calories ?? null, checked: false });
  }
  if (REMOTE) await remoteFetchAll(); else localSave();
  renderAll();
}

/* ---------- Mutationen: Artikel ---------- */
/* ---- Mengen zusammenfassen: 400g + 200g Tomaten = 600g Tomaten ---- */
const MERGE_UNITS = {
  g:["g",1], gr:["g",1], gramm:["g",1], kg:["g",1000], kilo:["g",1000],
  ml:["ml",1], cl:["ml",10], dl:["ml",100], l:["ml",1000], liter:["ml",1000],
  el:["el",1], tl:["tl",1], stk:["stk",1], "stück":["stk",1], stueck:["stk",1],
  dose:["dose",1], dosen:["dose",1], packung:["pack",1], packungen:["pack",1],
  pck:["pack",1], pkg:["pack",1], bund:["bund",1], prise:["prise",1], zehe:["zehe",1], zehen:["zehe",1]
};
function mNum(s) { return parseFloat(String(s).replace(",", ".")); }
function mFmt(n) { const r = Math.round(n * 100) / 100; return String(r).replace(".", ","); }
function mUnitKey(u) { return String(u || "").toLowerCase().replace(/\.$/, ""); }
function mKeyName(n) {
  let s = String(n || "").toLowerCase().trim().replace(/[^a-zäöüß\s]/g, "").replace(/\s+/g, " ").trim();
  if (s.length > 4) { if (s.endsWith("en")) s = s.slice(0, -2); else if (s.endsWith("n") || s.endsWith("s") || s.endsWith("e")) s = s.slice(0, -1); }
  return s;
}
function parseItemText(raw) {
  const s = String(raw || "").trim();
  let m = s.match(/^(\d+(?:[.,]\d+)?)\s*[x×]\s*(.+)$/i);
  if (m) return { qty: mNum(m[1]), unit: null, name: m[2].trim() };
  m = s.match(/^(\d+(?:[.,]\d+)?)\s*([a-zA-ZäöüÄÖÜß]+\.?)\s+(.+)$/);
  if (m && MERGE_UNITS[mUnitKey(m[2])]) return { qty: mNum(m[1]), unit: mUnitKey(m[2]), unitRaw: m[2].replace(/\.$/, ""), name: m[3].trim() };
  m = s.match(/^(.+?)\s+(\d+(?:[.,]\d+)?)\s*([a-zA-ZäöüÄÖÜß]+\.?)$/);
  if (m && MERGE_UNITS[mUnitKey(m[3])]) return { qty: mNum(m[2]), unit: mUnitKey(m[3]), unitRaw: m[3].replace(/\.$/, ""), name: m[1].trim() };
  m = s.match(/^(\d+(?:[.,]\d+)?)\s+(.+)$/);
  if (m) return { qty: mNum(m[1]), unit: null, name: m[2].trim() };
  return { qty: 1, unit: null, name: s };
}
function mergedText(a, b) {
  if (!a.name || mKeyName(a.name) !== mKeyName(b.name)) return null;
  if (!a.unit && !b.unit) {
    const t = a.qty + b.qty;
    return t > 1 ? mFmt(t) + "× " + a.name : a.name;
  }
  if (a.unit && b.unit) {
    const ua = MERGE_UNITS[a.unit], ub = MERGE_UNITS[b.unit];
    if (!ua || !ub || ua[0] !== ub[0]) return null;
    const base = a.qty * ua[1] + b.qty * ub[1];
    let unit = a.unitRaw || a.unit, total = base / ua[1];
    if (ua[0] === "g" && base >= 1000) { unit = "kg"; total = base / 1000; }
    else if (ua[0] === "g") { unit = "g"; total = base; }
    else if (ua[0] === "ml" && base >= 1000) { unit = "l"; total = base / 1000; }
    else if (ua[0] === "ml") { unit = "ml"; total = base; }
    return mFmt(total) + " " + unit + " " + a.name;
  }
  return null;
}
function findMergeTarget(text, listId) {
  const incoming = parseItemText(text);
  const items = itemsOfList(listId).filter(i => !i.checked);
  for (const it of items) {
    const merged = mergedText(parseItemText(it.text), incoming);
    if (merged) return { id: it.id, text: merged };
  }
  return null;
}
async function mutAddShopping(category, text, listId) {
  const hit = findMergeTarget(text, listId);
  if (hit) { await mutUpdateShopping(hit.id, hit.text); return; }
  if (REMOTE) { await sb.from("shopping_items").insert({ category, text, list_id: listId, calories: null }); await remoteFetchAll(); }
  else { state.shopping.push({ id: uid("s"), category, text, list_id: listId, calories: null, checked: false }); localSave(); }
  renderAll();
}
async function mutToggleShopping(id, checked) {
  if (REMOTE) { await sb.from("shopping_items").update({ checked }).eq("id", id); }
  else { const it = state.shopping.find(i => i.id === id); if (it) it.checked = checked; localSave(); }
}
async function mutToggleFlag(id, flagged) {
  if (REMOTE) { await sb.from("shopping_items").update({ flagged }).eq("id", id); }
  else { const it = state.shopping.find(i => i.id === id); if (it) it.flagged = flagged; localSave(); }
}
async function mutUpdateShopping(id, text) {
  if (REMOTE) { await sb.from("shopping_items").update({ text }).eq("id", id); await remoteFetchAll(); }
  else { const it = state.shopping.find(i => i.id === id); if (it) it.text = text; localSave(); }
  renderAll();
}
async function mutDeleteShopping(id) {
  if (REMOTE) { await sb.from("shopping_items").delete().eq("id", id); await remoteFetchAll(); }
  else { state.shopping = state.shopping.filter(i => i.id !== id); localSave(); }
  renderAll();
}

/* ---------- Mutationen: Backlog ---------- */

/* ---------- Mutationen: Kategorien ---------- */
async function mutAddCategory(name, listId) {
  const id = uid("cat_");
  const order = catsOfList(listId).reduce((m, c) => Math.max(m, c.sort_order || 0), 0) + 1;
  if (REMOTE) { await sb.from("categories").insert({ id, name, sort_order: order, list_id: listId }); await remoteFetchAll(); }
  else { state.categories.push({ id, name, sort_order: order, list_id: listId }); localSave(); }
  renderAll();
}
async function mutRenameCategory(id, name) {
  if (REMOTE) { await sb.from("categories").update({ name }).eq("id", id); await remoteFetchAll(); }
  else { const c = state.categories.find(c => c.id === id); if (c) c.name = name; localSave(); }
  renderAll();
}
async function mutReorderCategories(orderedIds) {
  orderedIds.forEach((id, i) => { const c = state.categories.find(c => c.id === id); if (c) c.sort_order = i + 1; });
  if (REMOTE) { await Promise.all(orderedIds.map((id, i) => sb.from("categories").update({ sort_order: i + 1 }).eq("id", id))); await remoteFetchAll(); }
  else localSave();
  renderAll();
}
async function mutClearCategory(catId) {
  const items = itemsOfCat(catId);
  if (!items.length) return;
  if (REMOTE) { await sb.from("shopping_items").delete().eq("category", catId); await remoteFetchAll(); }
  else { state.shopping = state.shopping.filter(i => i.category !== catId); localSave(); }
  renderAll();
}
async function mutDeleteCategory(id) {
  if (REMOTE) { await sb.from("shopping_items").delete().eq("category", id); await sb.from("categories").delete().eq("id", id); await remoteFetchAll(); }
  else { state.shopping = state.shopping.filter(i => i.category !== id); state.categories = state.categories.filter(c => c.id !== id); localSave(); }
  renderAll();
}

/* ---------- Mutationen: Kalender (mehrere Rezepte/Tag) ---------- */
function calEntriesOn(iso) { return state.calendar.filter(e => e.plan_date === iso); }
async function mutAddCalendarEntry(planDate, recipeId, meal) {
  if (REMOTE) { await sb.from("calendar_entries").insert({ plan_date: planDate, recipe_id: recipeId, meal }); await remoteFetchAll(); }
  else { state.calendar.push({ id: uid("c"), plan_date: planDate, recipe_id: recipeId, meal, time: "", tag: "" }); localSave(); }
  renderAll();
}
async function mutDeleteCalendarEntry(id) {
  if (REMOTE) { await sb.from("calendar_entries").delete().eq("id", id); await remoteFetchAll(); }
  else { state.calendar = state.calendar.filter(e => e.id !== id); localSave(); }
  renderAll();
}

/* ---------- Mutationen: Rezepte (ohne Zutaten-Import in die Liste) ---------- */
async function mutSetRecipeThumb(id, thumbnail) {
  if (REMOTE) { await sb.from("recipes").update({ thumbnail }).eq("id", id); await remoteFetchAll(); }
  else { const r = state.recipes.find(x => x.id === id); if (r) r.thumbnail = thumbnail; localSave(); }
  renderAll();
}
async function mutSetRecipeSteps(id, steps, source) {
  if (REMOTE) { await sb.from("recipes").update({ steps, steps_source: source }).eq("id", id); await remoteFetchAll(); }
  else { const r = state.recipes.find(x => x.id === id); if (r) { r.steps = steps; r.steps_source = source; } localSave(); }
  renderAll();
}
async function mutAddRecipe(recipe, ingredients, planDate) {
  if (REMOTE) {
    const { data, error } = await sb.from("recipes").insert({ ...recipe, ingredients }).select().single();
    if (error) throw error;
    if (planDate) await sb.from("calendar_entries").insert({ plan_date: planDate, meal: recipe.title, recipe_id: data.id });
    await remoteFetchAll();
  } else {
    const id = uid("r");
    state.recipes.push({ id, ...recipe, ingredients });
    if (planDate) state.calendar.push({ id: uid("c"), plan_date: planDate, meal: recipe.title, recipe_id: id, time: "", tag: "" });
    localSave();
  }
  renderAll();
}
async function mutSetRecipeIngredients(id, ingredients) {
  const total = ingredients.reduce((s, i) => s + (i.calories || 0), 0) || null;
  if (REMOTE) { await sb.from("recipes").update({ ingredients, calories: total }).eq("id", id); await remoteFetchAll(); }
  else { const r = state.recipes.find(x => x.id === id); if (r) { r.ingredients = ingredients; r.calories = total; } localSave(); }
  renderAll();
}
async function mutDeleteRecipe(id) {
  if (REMOTE) { await sb.from("calendar_entries").delete().eq("recipe_id", id); await sb.from("recipes").delete().eq("id", id); await remoteFetchAll(); }
  else { state.recipes = state.recipes.filter(r => r.id !== id); state.calendar = state.calendar.filter(e => e.recipe_id !== id); localSave(); }
  renderAll();
}

/* ==========================================================================
   KI-FUNKTIONEN (via Claude, als Supabase Edge Functions)
   ========================================================================== */
/* Edge Functions laufen mit verify_jwt: true und brauchen ein gueltiges
   Token des angemeldeten Kontos. Das wird bei JEDEM Aufruf frisch aus der
   Sitzung geholt - eine einmal gemerkte Kopie laeuft nach einer Stunde ab
   und fuehrt dann zu "Serverfehler 401". */
let fnToken = null;
async function fnHeaders() {
  let token = fnToken;
  try {
    const { data } = await sb.auth.getSession();
    if (data && data.session && data.session.access_token) {
      token = data.session.access_token;
      fnToken = token;
    }
  } catch (e) { /* dann eben das gemerkte Token */ }
  return {
    "Content-Type": "application/json",
    "apikey": cfg.SUPABASE_ANON_KEY,
    "Authorization": "Bearer " + (token || cfg.SUPABASE_ANON_KEY)
  };
}

/* Verstaendliche Meldung statt nackter Statuszahl. */
function fnError(status, detail) {
  if (status === 401 || status === 403)
    return "Deine Anmeldung ist abgelaufen. Lade die Seite neu und melde dich nochmal an.";
  if (status === 404)
    return "Diese Serverfunktion gibt es im Projekt nicht.";
  return detail || ("Serverfehler " + status);
}
function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve((reader.result.split(",")[1]) || "");
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}
async function callEstimateCalories(items) {
  const res = await fetch(`${FUNCTIONS_BASE}/estimate-calories`, {
    method: "POST",
    headers: await fnHeaders(),
    body: JSON.stringify({ items }),
  });
  if (!res.ok) throw new Error(fnError(res.status));
  return res.json();
}
async function callExtractIngredients(text, image, mimeType) {
  const res = await fetch(`${FUNCTIONS_BASE}/extract-ingredients`, {
    method: "POST",
    headers: await fnHeaders(),
    body: JSON.stringify(image ? { text, image, mimeType } : { text }),
  });
  if (!res.ok) {
    let detail = "";
    try { const j = await res.json(); detail = j.error || ""; } catch (e) {}
    throw new Error(fnError(res.status, detail));
  }
  return res.json();
}
async function callSortItem(text, categories) {
  const res = await fetch(`${FUNCTIONS_BASE}/sort-item`, {
    method: "POST",
    headers: await fnHeaders(),
    body: JSON.stringify({ text, categories }),
  });
  if (!res.ok) throw new Error(fnError(res.status));
  return res.json();
}
async function callSuggestRecipes(ingredients) {
  const res = await fetch(`${FUNCTIONS_BASE}/suggest-recipes`, {
    method: "POST",
    headers: await fnHeaders(),
    body: JSON.stringify({ ingredients }),
  });
  if (!res.ok) throw new Error(fnError(res.status));
  return res.json();
}
async function callSortItems(items, categories) {
  const res = await fetch(`${FUNCTIONS_BASE}/sort-items`, {
    method: "POST",
    headers: await fnHeaders(),
    body: JSON.stringify({ items, categories }),
  });
  if (!res.ok) throw new Error(fnError(res.status));
  return res.json();
}
/* Rezept-Zutaten (sortiert) in eine gewählte Liste übernehmen */
async function mutImportToList(listId, ingredients, assignments) {
  const norm = s => (s || "").trim().toLowerCase();
  const catByName = {};
  catsOfList(listId).forEach(c => { catByName[norm(c.name)] = c; });
  let order = catsOfList(listId).reduce((m, c) => Math.max(m, c.sort_order || 0), 0);
  const assignFor = t => { const a = assignments.find(x => norm(x.text) === norm(t)); return a && a.category ? a.category.trim() : "Sonstiges"; };

  if (REMOTE) {
    const newCats = [];
    ingredients.forEach(ing => {
      const name = assignFor(ing.text);
      if (!catByName[norm(name)] && !newCats.find(c => norm(c.name) === norm(name))) {
        const c = { id: uid("cat_"), list_id: listId, name, sort_order: ++order };
        newCats.push(c); catByName[norm(name)] = c;
      }
    });
    if (newCats.length) await sb.from("categories").insert(newCats);
    const rows = ingredients.map(ing => {
      const cat = catByName[norm(assignFor(ing.text))];
      return cat ? { list_id: listId, category: cat.id, text: ing.text, calories: ing.calories ?? null } : null;
    }).filter(Boolean);
    if (rows.length) await sb.from("shopping_items").insert(rows);
    await remoteFetchAll();
  } else {
    ingredients.forEach(ing => {
      const name = assignFor(ing.text);
      let cat = catByName[norm(name)];
      if (!cat) { cat = { id: uid("cat_"), list_id: listId, name, sort_order: ++order }; state.categories.push(cat); catByName[norm(name)] = cat; }
      state.shopping.push({ id: uid("s"), list_id: listId, category: cat.id, text: ing.text, calories: ing.calories ?? null, checked: false });
    });
    localSave();
  }
  renderAll();
}

/* ==========================================================================
   SWIPE-TO-DELETE (Touch)
   ========================================================================== */
function makeSwipeToDelete(rowEl, contentEl, onDelete) {
  const THRESHOLD = 70;
  let startX = 0, startY = 0, dx = 0, isSwiping = false;
  rowEl.addEventListener("touchstart", e => { const t = e.touches[0]; startX = t.clientX; startY = t.clientY; dx = 0; isSwiping = false; contentEl.style.transition = "none"; }, { passive: true });
  rowEl.addEventListener("touchmove", e => {
    const t = e.touches[0], diffX = t.clientX - startX, diffY = t.clientY - startY;
    if (!isSwiping && Math.abs(diffX) > 8 && Math.abs(diffX) > Math.abs(diffY)) isSwiping = true;
    if (isSwiping) { dx = Math.min(0, diffX); contentEl.style.transform = `translateX(${dx}px)`; if (e.cancelable) e.preventDefault(); }
  }, { passive: false });
  rowEl.addEventListener("touchend", e => {
    if (!isSwiping) return;
    if (e.cancelable) e.preventDefault();
    if (dx < -THRESHOLD) {
      contentEl.style.transition = "transform .18s ease-in"; contentEl.style.transform = "translateX(-110%)";
      rowEl.style.overflow = "hidden"; rowEl.style.transition = "max-height .2s ease, opacity .2s ease"; rowEl.style.maxHeight = rowEl.offsetHeight + "px";
      requestAnimationFrame(() => { rowEl.style.maxHeight = "0px"; rowEl.style.opacity = "0"; });
      setTimeout(onDelete, 190);
    } else { contentEl.style.transition = "transform .18s ease"; contentEl.style.transform = "translateX(0)"; }
    isSwiping = false;
  });
}

/* Pointer-Drag zum Umsortieren (Maus + Touch) */
function initCategoryDragSort(grid) {
  grid.querySelectorAll("[data-drag-handle]").forEach(handle => {
    handle.addEventListener("pointerdown", e => {
      e.preventDefault();
      const row = handle.closest(".category-card-row"); if (!row) return;
      row.classList.add("is-dragging");
      const onMove = ev => {
        const el = document.elementFromPoint(ev.clientX, ev.clientY);
        const over = el && el.closest(".category-card-row");
        if (over && over !== row && over.parentElement === grid) {
          const rect = over.getBoundingClientRect();
          grid.insertBefore(row, ev.clientY > rect.top + rect.height / 2 ? over.nextSibling : over);
        }
      };
      const onUp = () => {
        document.removeEventListener("pointermove", onMove); document.removeEventListener("pointerup", onUp);
        row.classList.remove("is-dragging");
        mutReorderCategories([...grid.querySelectorAll("[data-cat-row]")].map(r => r.dataset.catRow));
      };
      document.addEventListener("pointermove", onMove); document.addEventListener("pointerup", onUp);
    });
  });
}

/* ==========================================================================
   VIEW-ROUTING
   ========================================================================== */
function openView(name) {
  currentView = name;
  document.querySelectorAll(".view").forEach(v => v.classList.remove("is-active"));
  const target = document.getElementById("view-" + name);
  if (target) {
    target.classList.add("is-active");
    target.querySelectorAll(".reveal").forEach(el => el.classList.add("is-visible"));
    const bg = target.querySelector(".bg"); if (bg) bg.style.transform = "translate3d(0,0,0)";
  }
  const back = document.getElementById("backBtn");
  back.hidden = name === "dashboard";
  back.textContent = name === "listdetail" ? "← Listen" : "← Übersicht";
  window.scrollTo({ top: 0 });
}
function openList(id) { activeListId = id; showHistory = false; renderListDetail(); openView("listdetail"); }
document.querySelectorAll("[data-open-view]").forEach(el => el.addEventListener("click", () => openView(el.dataset.openView)));
document.getElementById("backBtn").addEventListener("click", () => openView(VIEW_PARENT[currentView] || "dashboard"));

/* ==========================================================================
   RENDER-HELFER
   ========================================================================== */
function checkIconSVG() { return `<svg viewBox="0 0 12 12" fill="none"><path d="M2 6.2 4.8 9 10 3" stroke="#FFFFFF" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`; }
function esc(s) { const d = document.createElement("div"); d.textContent = s == null ? "" : String(s); return d.innerHTML; }
function platformLabel(p) { return { youtube: "YouTube", tiktok: "TikTok", instagram: "Instagram", sonstige: "Link" }[p] || "Link"; }
function calBadge(cal) { return (cal || cal === 0) ? `<span class="item__calories">${cal} kcal</span>` : ""; }

function renderDashboardTiles() {
  const act = activeLists();
  document.getElementById("tileListMeta").textContent = act.length ? `${act.length} Liste${act.length > 1 ? "n" : ""}` : "Keine Liste";
  const upcoming = state.calendar.filter(e => e.plan_date >= todayISO() && e.meal).sort((a, b) => a.plan_date < b.plan_date ? -1 : 1)[0];
  document.getElementById("tileCalendarMeta").textContent = upcoming ? `${formatDayLabel(upcoming.plan_date)}: ${shortTitle(upcoming.meal)}` : "Noch nichts geplant";
  const tt = document.getElementById("tileTrackerMeta");
  if (tt) { const s = foodTotals(todayISO()), g = goalValues(); tt.textContent = `${s.kcal} / ${g.kcal} kcal heute`; }
}

/* ==========================================================================
   EINKAUFSLISTEN-ÜBERSICHT
   ========================================================================== */
function renderListsOverview() {
  const grid = document.getElementById("listsGrid");
  const lists = activeLists();
  grid.innerHTML = lists.map(l => {
    const items = itemsOfList(l.id);
    const open = items.filter(i => !i.checked).length;
    const hist = historyFor(l.name, l.id)[0];
    return `
    <div class="list-card" data-open-list="${l.id}">
      <div class="list-card__actions">
        <button type="button" class="item-icon-btn" data-edit-list="${l.id}" aria-label="Umbenennen">✎</button>
        <button type="button" class="item-delete-btn" data-del-list="${l.id}" aria-label="Liste löschen">×</button>
      </div>
      <span class="list-card__icon">🛒</span>
      <span class="list-card__name" spellcheck="false" data-list-name="${l.id}">${esc(l.name)}</span>
      <span class="list-card__meta">${items.length} Artikel${open ? ` · ${open} offen` : ""}</span>
      ${hist ? `<span class="list-card__hist">Zuletzt abgeschlossen: ${formatDate(hist.completed_at)}</span>` : `<span class="list-card__hist">Noch nicht abgeschlossen</span>`}
    </div>`;
  }).join("") || `<p class="section__desc">Noch keine Liste — leg unten eine an.</p>`;

  grid.querySelectorAll("[data-open-list]").forEach(card => {
    card.addEventListener("click", e => {
      if (e.target.closest("[data-edit-list]") || e.target.closest("[data-del-list]") || e.target.isContentEditable) return;
      openList(card.dataset.openList);
    });
  });
  grid.querySelectorAll("[data-edit-list]").forEach(btn => {
    btn.addEventListener("click", e => {
      e.stopPropagation();
      const id = btn.dataset.editList, span = grid.querySelector(`[data-list-name="${id}"]`); if (!span) return;
      span.setAttribute("contenteditable", "true"); span.focus();
      const r = document.createRange(); r.selectNodeContents(span); r.collapse(false);
      const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
      const save = () => { span.removeAttribute("contenteditable"); const v = span.textContent.trim(); if (v) mutRenameList(id, v); span.removeEventListener("blur", save); };
      span.addEventListener("blur", save);
      span.addEventListener("keydown", ev => { if (ev.key === "Enter") { ev.preventDefault(); span.blur(); } });
    });
  });
  grid.querySelectorAll("[data-del-list]").forEach(btn => {
    btn.addEventListener("click", e => { e.stopPropagation(); if (confirm("Diese Liste inkl. Artikel wirklich löschen?")) mutDeleteList(btn.dataset.delList); });
  });
}

/* ==========================================================================
   LISTEN-DETAIL (eine Liste)
   ========================================================================== */
function renderListDetail() {
  const list = getList(activeListId);
  const titleEl = document.getElementById("listDetailTitle");
  const grid = document.getElementById("listGrid");
  const histBox = document.getElementById("historyBox");
  if (!list) { if (titleEl) titleEl.textContent = "—"; if (grid) grid.innerHTML = ""; return; }
  titleEl.textContent = list.name;

  const cats = catsOfList(activeListId);
  grid.innerHTML = cats.map(cat => {
    const items = itemsOfCat(cat.id);
    return `
    <div class="category-card-row" data-cat-row="${cat.id}">
      <div class="category-card reveal is-visible" data-cat="${cat.id}">
        <div class="category-card__head" data-cat-head="${cat.id}">
          <button type="button" class="cat-drag-handle" data-drag-handle aria-label="Verschieben">⠿</button>
          <span class="category-card__tag" contenteditable="true" spellcheck="false" data-cat-name="${cat.id}">${esc(cat.name)}</span>
          ${items.length ? `<button type="button" class="item-icon-btn cat-clear" data-clear-category="${cat.id}" title="Alle Artikel dieser Kategorie löschen" aria-label="Kategorie leeren">🧹</button>` : ""}
          <button type="button" class="item-delete-btn category-delete-btn" data-delete-category="${cat.id}" aria-label="Kategorie löschen">×</button>
        </div>
        <ul>
          ${items.map(it => `
            <li class="item-row" data-row-id="${it.id}">
              <div class="item ${it.checked ? "is-checked" : ""} ${it.flagged ? "is-flagged" : ""}" data-id="${it.id}">
                <span class="check" data-check="${it.id}">${checkIconSVG()}</span>
                <span class="item__text" data-text="${it.id}">${esc(it.text)}</span>
                ${calBadge(it.calories)}
                <button type="button" class="item-icon-btn item-flag ${it.flagged ? "is-on" : ""}" data-flag="${it.id}" aria-label="Zum Prüfen markieren" title="Zum Prüfen markieren – zuhause nachschauen, ob neue nötig">${it.flagged ? "⚑" : "⚐"}</button>
                <button type="button" class="item-icon-btn" data-edit="${it.id}" aria-label="Bearbeiten">✎</button>
                <button type="button" class="item-delete-btn" data-delete-shopping="${it.id}" aria-label="Löschen">×</button>
              </div>
            </li>`).join("")}
        </ul>
        <div class="add-row">
          <input type="text" placeholder="Artikel hinzufügen…" aria-label="Neuen Artikel hinzufügen" data-add="${cat.id}">
          <button type="button" data-add-btn="${cat.id}" aria-label="Hinzufügen">+</button>
        </div>
      </div>
    </div>`;
  }).join("") || `<p class="section__desc">Noch keine Kategorien — leg oben eine an.</p>`;

  // Abhaken (Klick auf Kreis)
  grid.querySelectorAll("[data-check]").forEach(el => {
    el.addEventListener("click", e => {
      e.stopPropagation();
      const id = el.dataset.check, it = state.shopping.find(i => String(i.id) === id); if (!it) return;
      it.checked = !it.checked; el.closest(".item").classList.toggle("is-checked", it.checked); mutToggleShopping(it.id, it.checked);
    });
  });
  // Bearbeiten
  grid.querySelectorAll("[data-edit]").forEach(btn => {
    btn.addEventListener("click", e => {
      e.stopPropagation();
      const id = btn.dataset.edit, span = grid.querySelector(`[data-text="${id}"]`); if (!span) return;
      span.setAttribute("contenteditable", "true"); span.focus();
      const r = document.createRange(); r.selectNodeContents(span); r.collapse(false);
      const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
      const save = () => { span.removeAttribute("contenteditable"); const v = span.textContent.trim(); if (v) mutUpdateShopping(id, v); span.removeEventListener("blur", save); };
      span.addEventListener("blur", save);
      span.addEventListener("keydown", ev => { if (ev.key === "Enter") { ev.preventDefault(); span.blur(); } });
    });
  });
  // Löschen (nur × — kein Wischen mehr)
  grid.querySelectorAll("[data-delete-shopping]").forEach(btn => btn.addEventListener("click", e => { e.stopPropagation(); mutDeleteShopping(btn.dataset.deleteShopping); }));
  // Flagge (wichtig markieren)
  grid.querySelectorAll("[data-flag]").forEach(btn => btn.addEventListener("click", e => {
    e.stopPropagation();
    const it = state.shopping.find(i => String(i.id) === btn.dataset.flag); if (!it) return;
    it.flagged = !it.flagged;
    btn.classList.toggle("is-on", it.flagged);
    btn.textContent = it.flagged ? "⚑" : "⚐";
    const item = btn.closest(".item"); if (item) item.classList.toggle("is-flagged", it.flagged);
    mutToggleFlag(it.id, it.flagged);
  }));
  // Kategorie löschen / umbenennen
  grid.querySelectorAll("[data-clear-category]").forEach(btn => btn.addEventListener("click", e => {
    e.stopPropagation();
    const cat = state.categories.find(c => String(c.id) === btn.dataset.clearCategory);
    const n = itemsOfCat(btn.dataset.clearCategory).length;
    if (confirm(`Alle ${n} Artikel aus „${cat ? cat.name : "dieser Kategorie"}" löschen?`)) mutClearCategory(btn.dataset.clearCategory);
  }));
  grid.querySelectorAll("[data-delete-category]").forEach(btn => btn.addEventListener("click", e => { e.stopPropagation(); mutDeleteCategory(btn.dataset.deleteCategory); }));
  grid.querySelectorAll("[data-cat-name]").forEach(tag => {
    tag.addEventListener("blur", () => { const v = tag.textContent.trim(); if (v) mutRenameCategory(tag.dataset.catName, v); });
    tag.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); tag.blur(); } });
  });
  // Artikel hinzufügen
  grid.querySelectorAll("[data-add-btn]").forEach(btn => {
    const catId = btn.dataset.addBtn, input = grid.querySelector(`[data-add="${catId}"]`);
    const commit = () => { const v = input.value.trim(); if (!v) return; input.value = ""; mutAddShopping(catId, v, activeListId); };
    btn.addEventListener("click", commit);
    input.addEventListener("keydown", e => { if (e.key === "Enter") commit(); });
  });
  initCategoryDragSort(grid);

  // Historie
  const hist = historyFor(list.name, list.id);
  document.getElementById("copyFromLast").hidden = !hist.length;
  document.getElementById("toggleHistory").hidden = !hist.length;
  if (showHistory && hist.length) {
    histBox.hidden = false;
    histBox.innerHTML = `<p class="hist-title">Historie (letzte ${hist.length})</p>` + hist.map(h => {
      const n = itemsOfList(h.id).length;
      return `<div class="hist-row"><span>Abgeschlossen ${formatDate(h.completed_at)} · ${n} Artikel</span><button type="button" class="btn btn--outline btn--small" data-copy-hist="${h.id}">Übernehmen</button></div>`;
    }).join("");
    histBox.querySelectorAll("[data-copy-hist]").forEach(b => b.addEventListener("click", () => mutCopyFromList(b.dataset.copyHist, activeListId)));
  } else { histBox.hidden = true; histBox.innerHTML = ""; }
}

/* ==========================================================================
   KALENDER
   ========================================================================== */
function recipeAddSelect(iso) {
  if (!state.recipes.length) return "";
  return `<select data-add-recipe="${iso}" aria-label="Rezept hinzufügen"><option value="">+ Rezept…</option>${state.recipes.map(r => `<option value="${r.id}">${esc(shortTitle(r.title))}</option>`).join("")}</select>`;
}
function shortTitle(s) {
  // Titel nur bis zum ersten Sonderzeichen / Emoji / Satzende verwenden
  const raw = (s || "").replace(/\r/g, "");
  let out = "";
  for (const ch of raw) {
    if ("!?.,:;#|/\n\t".indexOf(ch) !== -1) break;
    if (ch.codePointAt(0) >= 0x2190) break; // Pfeile, Symbole, Emojis
    out += ch;
  }
  out = out.trim();
  if (!out) out = raw.split("\n")[0].trim();
  if (out.length > 60) out = out.slice(0, 60).trim() + "…";
  return out || "Rezept";
}
function dayEntriesHTML(iso) {
  return calEntriesOn(iso).map(e => `
    <span class="cal-chip ${e.id === expandedCal ? "is-open" : ""}">
      <button type="button" class="cal-chip__label" data-cal-toggle="${e.id}">${esc(shortTitle(e.meal))}</button>
      <button type="button" class="cal-chip__x" data-del-cal="${e.id}" aria-label="Entfernen">×</button>
    </span>`).join("");
}
function calDetailHTML(iso) {
  const e = calEntriesOn(iso).find(x => x.id === expandedCal);
  if (!e) return "";
  const r = e.recipe_id ? state.recipes.find(x => x.id === e.recipe_id) : null;
  const total = r ? ((r.ingredients || []).reduce((s, ing) => s + (ing.calories || 0), 0) || r.calories || 0) : 0;
  return `
    <div class="cal-detail">
      <p class="cal-detail__title">${esc(e.meal)}</p>
      ${r && r.url ? `<a href="${esc(r.url)}" target="_blank" rel="noopener" class="day-card__link">Rezept öffnen ↗</a>` : ""}
      ${(r && r.ingredients && r.ingredients.length) ? `<ul class="recipe-ings">${r.ingredients.map(ing => `<li><span>${esc(ing.text)}</span>${ing.calories ? `<span class="item__calories">${ing.calories} kcal</span>` : ""}</li>`).join("")}</ul>` : `<p class="recipe-noings">Keine Zutaten hinterlegt.</p>`}
      ${total ? `<p class="recipe-total-calories">Gesamt: ${total} kcal</p>` : ""}
    </div>`;
}
function dayRowHTML(iso) {
  const d = new Date(iso + "T00:00:00");
  return `
    <div class="cal-day-row ${iso === todayISO() ? "is-today" : ""}">
      <div class="cal-day-row__date"><span class="cal-dow">${d.toLocaleDateString("de-DE", { weekday: "short" })}</span><span class="cal-dom">${d.toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit" })}</span></div>
      <div class="cal-day-row__body">
        <div class="cal-chips">${dayEntriesHTML(iso) || `<span class="cal-empty">—</span>`}</div>
        ${calDetailHTML(iso)}
        ${recipeAddSelect(iso)}
      </div>
    </div>`;
}
function wireCalBody(container) {
  container.querySelectorAll("[data-add-recipe]").forEach(sel => sel.addEventListener("change", () => {
    if (sel.value === "") return;
    const r = state.recipes.find(x => String(x.id) === sel.value);
    if (r) mutAddCalendarEntry(sel.dataset.addRecipe, r.id, r.title);
  }));
  container.querySelectorAll("[data-del-cal]").forEach(b => b.addEventListener("click", () => mutDeleteCalendarEntry(b.dataset.delCal)));
  container.querySelectorAll("[data-cal-toggle]").forEach(b => b.addEventListener("click", () => { expandedCal = expandedCal === b.dataset.calToggle ? null : b.dataset.calToggle; renderCalendar(); }));
}
function renderCalWeek(body, title) {
  const start = mondayOfISO(calAnchor);
  const days = Array.from({ length: 7 }, (_, i) => addDaysISO(start, i));
  const s = new Date(start + "T00:00:00"), e = new Date(addDaysISO(start, 6) + "T00:00:00");
  title.textContent = `${s.toLocaleDateString("de-DE", { day: "2-digit", month: "short" })} – ${e.toLocaleDateString("de-DE", { day: "2-digit", month: "short", year: "numeric" })}`;
  body.className = "cal-body cal-week"; body.innerHTML = days.map(dayRowHTML).join(""); wireCalBody(body);
}
function renderCalDay(body, title) {
  title.textContent = new Date(calAnchor + "T00:00:00").toLocaleDateString("de-DE", { weekday: "long", day: "2-digit", month: "long", year: "numeric" });
  body.className = "cal-body cal-day"; body.innerHTML = dayRowHTML(calAnchor); wireCalBody(body);
}
function renderCalMonth(body, title) {
  const fom = firstOfMonthISO(calAnchor), gridStart = mondayOfISO(fom), anchorMonth = new Date(fom + "T00:00:00").getMonth();
  title.textContent = new Date(fom + "T00:00:00").toLocaleDateString("de-DE", { month: "long", year: "numeric" });
  body.className = "cal-body cal-month";
  let html = `<div class="cal-month__head">${["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"].map(x => `<span>${x}</span>`).join("")}</div><div class="cal-month__grid">`;
  for (let i = 0; i < 42; i++) {
    const iso = addDaysISO(gridStart, i), dd = new Date(iso + "T00:00:00"), meals = calEntriesOn(iso);
    html += `<button type="button" class="cal-cell ${dd.getMonth() === anchorMonth ? "" : "is-out"} ${iso === todayISO() ? "is-today" : ""}" data-cal-day="${iso}">
      <span class="cal-cell__num">${dd.getDate()}</span>${meals.slice(0, 2).map(m => `<span class="cal-cell__meal">${esc(shortTitle(m.meal))}</span>`).join("")}</button>`;
  }
  html += `</div>`; body.innerHTML = html;
  body.querySelectorAll("[data-cal-day]").forEach(c => c.addEventListener("click", () => { calAnchor = c.dataset.calDay; calView = "day"; renderCalendar(); }));
}
function renderCalendar() {
  const body = document.getElementById("calBody"), title = document.getElementById("calTitle");
  if (!body || !title) return;
  document.querySelectorAll("[data-cal-view]").forEach(b => b.classList.toggle("is-active", b.dataset.calView === calView));
  if (calView === "day") renderCalDay(body, title);
  else if (calView === "month") renderCalMonth(body, title);
  else renderCalWeek(body, title);
}
function shiftAnchor(dir) { if (calView === "day") return addDaysISO(calAnchor, dir); if (calView === "month") return shiftMonthISO(calAnchor, dir); return addDaysISO(calAnchor, dir * 7); }
document.getElementById("calPrev").addEventListener("click", () => { calAnchor = shiftAnchor(-1); renderCalendar(); });
document.getElementById("calNext").addEventListener("click", () => { calAnchor = shiftAnchor(1); renderCalendar(); });
document.getElementById("calToday").addEventListener("click", () => { calAnchor = todayISO(); renderCalendar(); });
document.querySelectorAll("[data-cal-view]").forEach(b => b.addEventListener("click", () => { calView = b.dataset.calView; renderCalendar(); }));

/* ---------- Rezept-Galerie (aufklappbar) ---------- */
function renderRecipeGallery() {
  const wrap = document.getElementById("recipeGallery");
  const empty = document.getElementById("recipesEmpty");
  if (!state.recipes.length) { wrap.innerHTML = ""; wrap.hidden = true; if (empty) empty.hidden = false; return; }
  wrap.hidden = false; if (empty) empty.hidden = true;
  wrap.innerHTML = state.recipes.map(r => {
    const open = expandedRecipe === r.id;
    const total = (r.ingredients || []).reduce((s, ing) => s + (ing.calories || 0), 0) || r.calories || 0;
    return `
    <div class="recipe-card ${open ? "is-open" : ""}" data-id="${r.id}">
      <button type="button" class="recipe-card__toggle" data-toggle-recipe="${r.id}">
        ${r.thumbnail ? `<img src="${esc(r.thumbnail)}" alt="" class="recipe-card__thumb" onerror="this.remove()">` : ""}
        <span class="recipe-card__title">${esc(shortTitle(r.title))}</span>
      </button>
      ${open ? `
        <div class="recipe-card__detail">
          <span class="platform-tag">${platformLabel(r.platform)}</span>
          ${r.url ? `<button type="button" class="recipe-card__remove" data-fix-thumb="${r.id}">🖼 Vorschaubild neu laden</button>` : ""}
          ${(r.steps && r.steps.length) ? `
            <button type="button" class="btn btn--gold btn--small cook-start" data-cook="${r.id}">👨‍🍳 Mit Kochen starten</button>
            <p class="cook-hint">${r.steps.length} Schritte${r.steps_source === "vorschlag" ? " · aus den Zutaten vorgeschlagen" : ""}</p>` : `
            <button type="button" class="btn btn--outline btn--small" data-make-steps="${r.id}">👨‍🍳 Kochschritte erstellen</button>`}
          ${r.url ? `<a href="${esc(r.url)}" target="_blank" rel="noopener" class="day-card__link">Rezept öffnen ↗</a>` : ""}
          ${(r.ingredients && r.ingredients.length) ? `<ul class="recipe-ings">${r.ingredients.map(ing => `<li><span>${esc(ing.text)}</span>${ing.calories ? `<span class="item__calories">${ing.calories} kcal</span>` : ""}</li>`).join("")}</ul>` : `<p class="recipe-noings">Noch keine Zutaten.</p><button type="button" class="btn btn--outline btn--small" data-extract-recipe="${r.id}">✨ Zutaten automatisch erkennen</button>`}
          ${total ? `<p class="recipe-total-calories">Gesamt: ${total} kcal</p>` : ""}
          ${(r.ingredients && r.ingredients.length && activeLists().length) ? `
            <div class="recipe-import-row">
              <select data-import-list-for="${r.id}" aria-label="Zielliste wählen">${activeLists().map(l => `<option value="${l.id}">${esc(l.name)}</option>`).join("")}</select>
              <button type="button" class="btn btn--gold btn--small" data-import-ings="${r.id}">→ In Liste übernehmen</button>
            </div>
            ${importMsg[r.id] ? `<p class="modal-note">${esc(importMsg[r.id])}</p>` : ""}` : ""}
          <button type="button" class="recipe-card__remove" data-delete-recipe="${r.id}">Rezept entfernen</button>
        </div>` : ""}
    </div>`;
  }).join("");
  wrap.querySelectorAll("[data-toggle-recipe]").forEach(b => b.addEventListener("click", () => { expandedRecipe = expandedRecipe === b.dataset.toggleRecipe ? null : b.dataset.toggleRecipe; renderRecipeGallery(); }));
  wrap.querySelectorAll("[data-cook]").forEach(b => b.addEventListener("click", () => startCooking(b.dataset.cook)));
  wrap.querySelectorAll("[data-fix-thumb]").forEach(b => b.addEventListener("click", async () => {
    const r = state.recipes.find(x => String(x.id) === b.dataset.fixThumb); if (!r || !r.url) return;
    b.textContent = "Lade Bild…"; b.disabled = true;
    try {
      const meta = await fetchLinkMeta(r.url);
      if (meta && meta.thumbnail) { await mutSetRecipeThumb(r.id, meta.thumbnail); }
      else { b.textContent = "Kein Bild gefunden"; b.disabled = false; }
    } catch (e) { b.textContent = "Fehlgeschlagen — nochmal tippen"; b.disabled = false; console.warn(e); }
  }));
  wrap.querySelectorAll("[data-make-steps]").forEach(b => b.addEventListener("click", async () => {
    const r = state.recipes.find(x => x.id === b.dataset.makeSteps); if (!r) return;
    b.textContent = "Erstelle Schritte…"; b.disabled = true;
    try {
      const quelle = [r.title, (r.ingredients || []).map(i => i.text).join(", ")].filter(Boolean).join("\n");
      const result = await callExtractIngredients(quelle);
      await mutSetRecipeSteps(r.id, result.steps || [], result.steps_source || "vorschlag");
    } catch (e) { b.textContent = "Fehlgeschlagen — nochmal tippen"; b.disabled = false; console.warn(e); }
  }));
  wrap.querySelectorAll("[data-delete-recipe]").forEach(b => b.addEventListener("click", () => mutDeleteRecipe(b.dataset.deleteRecipe)));
  wrap.querySelectorAll("[data-extract-recipe]").forEach(b => b.addEventListener("click", async () => {
    const r = state.recipes.find(x => x.id === b.dataset.extractRecipe); if (!r) return;
    b.textContent = "Erkenne Zutaten…"; b.disabled = true;
    try { const result = await callExtractIngredients(r.title || r.url || ""); await mutSetRecipeIngredients(r.id, result.items || []); }
    catch (e) { b.textContent = "Fehlgeschlagen — nochmal tippen"; b.disabled = false; console.warn(e); }
  }));
  wrap.querySelectorAll("[data-import-ings]").forEach(b => b.addEventListener("click", async () => {
    const r = state.recipes.find(x => x.id === b.dataset.importIngs);
    if (!r || !(r.ingredients && r.ingredients.length)) return;
    const sel = wrap.querySelector(`[data-import-list-for="${r.id}"]`);
    const listId = sel ? sel.value : null;
    if (!listId) return;
    const listName = (getList(listId) || {}).name || "";
    importMsg[r.id] = "Sortiere Zutaten ein…"; renderRecipeGallery();
    try {
      const texts = r.ingredients.map(i => i.text);
      let assignments = [];
      if (FUNCTIONS_BASE) { const result = await callSortItems(texts, catsOfList(listId).map(c => c.name)); assignments = result.assignments || []; }
      await mutImportToList(listId, r.ingredients, assignments);
      importMsg[r.id] = `${r.ingredients.length} Zutaten in „${listName}" übernommen.`;
      renderRecipeGallery();
    } catch (e) { importMsg[r.id] = "Übernehmen fehlgeschlagen — bitte nochmal."; renderRecipeGallery(); console.warn(e); }
  }));
}

function renderAll() {
  renderDashboardTiles();
  renderListsOverview();
  renderListDetail();
  renderCalendar();
  renderRecipeGallery();
  renderTracker();
}
function renderSyncBadge(ok, detail) {
  const b = document.getElementById("syncBadge");
  if (!b) return;
  b.style.cursor = "pointer";
  b.title = "Antippen, um neu zu verbinden";
  if (REMOTE && ok) {
    b.textContent = lastSyncProblem ? "● Sync aktiv (ohne " + lastSyncProblem + ")" : "● Live-Sync aktiv";
    b.classList.add("is-live"); b.style.color = "";
  } else if (REMOTE && !ok) {
    b.textContent = "⚠ Kein Sync — " + (detail || "unbekannt") + " · antippen";
    b.classList.remove("is-live"); b.style.color = "#FFB4A2";
  } else if (!window.supabase) {
    b.textContent = "⚠ Sync-Bibliothek blockiert · antippen";
    b.classList.remove("is-live"); b.style.color = "#FFB4A2";
  } else {
    b.textContent = "○ Lokal — config.js fehlt";
    b.classList.remove("is-live"); b.style.color = "#FFB4A2";
  }
}
function shortErr(e) {
  const m = (e && (e.message || e.error_description || e.details)) || String(e || "");
  return m.length > 60 ? m.slice(0, 60) + "…" : m;
}
/* Unerwartete Fehler sichtbar machen statt stumm haengen zu bleiben */
window.addEventListener("error", ev => {
  const b = document.getElementById("syncBadge");
  if (b && /verbinde/i.test(b.textContent)) {
    b.textContent = "⚠ Skriptfehler: " + shortErr(ev.message || ev.error);
    b.style.color = "#FFB4A2";
  }
});
window.addEventListener("unhandledrejection", ev => {
  const b = document.getElementById("syncBadge");
  if (b && /verbinde/i.test(b.textContent)) {
    b.textContent = "⚠ Fehler: " + shortErr(ev.reason);
    b.style.color = "#FFB4A2";
  }
});

/* ==========================================================================
   AKTIONEN: neue Liste, Kategorie, Liste abschließen, Übernehmen, Historie
   ========================================================================== */
(function initListActions() {
  const nl = document.getElementById("newListInput"), nlb = document.getElementById("addListBtn");
  const commitL = () => { const v = nl.value.trim(); if (!v) return; nl.value = ""; mutAddList(v); };
  nlb.addEventListener("click", commitL);
  nl.addEventListener("keydown", e => { if (e.key === "Enter") commitL(); });

  const nc = document.getElementById("newCategoryInput"), ncb = document.getElementById("addCategoryBtn");
  const commitC = () => { const v = nc.value.trim(); if (!v || !activeListId) return; nc.value = ""; mutAddCategory(v, activeListId); };
  ncb.addEventListener("click", commitC);
  nc.addEventListener("keydown", e => { if (e.key === "Enter") commitC(); });

  document.getElementById("completeList").addEventListener("click", () => {
    if (activeListId && confirm("Liste abschließen? Sie wird mit heutigem Datum archiviert und eine frische Liste startet.")) mutCompleteList(activeListId);
  });
  document.getElementById("copyFromLast").addEventListener("click", () => {
    const list = getList(activeListId); if (!list) return;
    const h = historyFor(list.name, list.id)[0];
    if (h) mutCopyFromList(h.id, activeListId);
  });
  document.getElementById("toggleHistory").addEventListener("click", () => { showHistory = !showHistory; renderListDetail(); });
  const dlBtn = document.getElementById("downloadListBtn");
  if (dlBtn) dlBtn.addEventListener("click", () => {
    if (!activeListId) return;
    const list = getList(activeListId);
    const safeName = (list && list.name ? list.name : "Liste").replace(/[^\wÄÖÜäöüß -]/g, "").trim() || "Liste";
    downloadText(safeName + "_" + todayISO() + ".txt", exportListText(activeListId));
  });
})();

/* ---------- Zutat automatisch in die richtige Kategorie einsortieren ---------- */
(function initQuickSort() {
  const input = document.getElementById("quickSortInput");
  const btn = document.getElementById("quickSortBtn");
  const note = document.getElementById("quickSortNote");
  if (!input || !btn) return;
  const commit = async () => {
    const text = input.value.trim();
    if (!text) return;
    if (!activeListId) { note.textContent = "Keine Liste geöffnet."; return; }
    const cats = catsOfList(activeListId);
    if (!cats.length) { note.textContent = "Leg zuerst eine Kategorie an."; return; }
    btn.disabled = true; input.disabled = true; note.textContent = "Sortiere ein…";
    try {
      let catId = cats[0].id, catName = cats[0].name;
      if (FUNCTIONS_BASE) {
        const result = await callSortItem(text, cats.map(c => c.name));
        const chosen = (result.category || "").trim();
        let match = cats.find(c => c.name.trim().toLowerCase() === chosen.toLowerCase());
        if (!match && chosen) {
          await mutAddCategory(chosen, activeListId);
          match = catsOfList(activeListId).find(c => c.name.trim().toLowerCase() === chosen.toLowerCase());
        }
        if (match) { catId = match.id; catName = match.name; }
      }
      await mutAddShopping(catId, text, activeListId);
      note.textContent = `„${text}" → ${catName}`;
      input.value = "";
    } catch (e) {
      note.textContent = "Konnte nicht automatisch einsortieren — bitte manuell.";
      console.warn(e);
    } finally { btn.disabled = false; input.disabled = false; input.focus(); }
  };
  btn.addEventListener("click", commit);
  input.addEventListener("keydown", e => { if (e.key === "Enter") commit(); });
})();

/* ==========================================================================
   MODAL: REZEPT IMPORTIEREN (ohne Zutaten-Übernahme in die Liste)
   ========================================================================== */
const importModal = document.getElementById("importModal");
function openModal(el) { el.hidden = false; document.documentElement.style.overflow = "hidden"; }
function closeModal(el) { el.hidden = true; document.documentElement.style.overflow = ""; }

function detectPlatform(url) {
  if (/tiktok\.com/i.test(url)) return "tiktok";
  if (/youtube\.com|youtu\.be/i.test(url)) return "youtube";
  if (/instagram\.com/i.test(url)) return "instagram";
  return "sonstige";
}
function normalizeYouTube(url) {
  let m, id = "";
  if ((m = url.match(/youtube\.com\/shorts\/([A-Za-z0-9_-]{6,})/))) id = m[1];
  else if ((m = url.match(/youtu\.be\/([A-Za-z0-9_-]{6,})/))) id = m[1];
  else if ((m = url.match(/[?&]v=([A-Za-z0-9_-]{6,})/))) id = m[1];
  else if ((m = url.match(/youtube\.com\/embed\/([A-Za-z0-9_-]{6,})/))) id = m[1];
  return id ? `https://www.youtube.com/watch?v=${id}` : url;
}
/* Holt Titel + Beschreibung eines Links. Probiert mehrere Wege, bis einer klappt. */
const CORS_PROXIES = [
  u => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`,
  u => `https://corsproxy.io/?url=${encodeURIComponent(u)}`,
];
function oembedUrlFor(url, platform) {
  if (platform === "tiktok") return `https://www.tiktok.com/oembed?url=${encodeURIComponent(url)}`;
  if (platform === "youtube") return `https://www.youtube.com/oembed?url=${encodeURIComponent(normalizeYouTube(url))}&format=json`;
  return "";
}
function metaFromHTML(html) {
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const pick = sel => { const el = doc.querySelector(sel); return el ? (el.getAttribute("content") || "").trim() : ""; };
    const title = pick('meta[property="og:title"]') || pick('meta[name="twitter:title"]') ||
      (doc.querySelector("title") ? doc.querySelector("title").textContent.trim() : "");
    const description = pick('meta[property="og:description"]') || pick('meta[name="twitter:description"]') || pick('meta[name="description"]');
    const thumbnail = pick('meta[property="og:image"]') || pick('meta[name="twitter:image"]');
    if (!title && !description) return null;
    return { title, description, thumbnail };
  } catch (e) { return null; }
}
async function resolveLink(url) {
  const platform = detectPlatform(url);

  // 1) Eigene Server-Funktion (falls angelegt) - sauberster Weg
  try {
    const m = await fetchLinkMeta(url);
    if (m && m.ok && (m.title || m.description)) {
      return { platform: m.platform || platform, title: m.title || "", description: m.description || "", thumbnail: m.thumbnail || "" };
    }
  } catch (e) { /* weiter */ }

  const oe = oembedUrlFor(url, platform);

  // 2) Direkt im Browser
  if (oe) {
    try {
      const r = await fetch(oe);
      if (r.ok) {
        const j = await r.json();
        if (j && (j.title || j.thumbnail_url)) {
          return { platform, title: j.title || "", description: "", thumbnail: j.thumbnail_url || "" };
        }
      }
    } catch (e) { /* weiter */ }
  }

  // 3) Über einen öffentlichen Umleitungsdienst (umgeht die Browser-Sperre)
  if (oe) {
    for (const prox of CORS_PROXIES) {
      try {
        const r = await fetch(prox(oe));
        if (!r.ok) continue;
        const txt = await r.text();
        const j = JSON.parse(txt);
        if (j && (j.title || j.thumbnail_url)) {
          return { platform, title: j.title || "", description: "", thumbnail: j.thumbnail_url || "" };
        }
      } catch (e) { /* weiter */ }
    }
  }

  // 4) Seite selbst holen und Beschreibung auslesen
  for (const prox of CORS_PROXIES) {
    try {
      const r = await fetch(prox(url));
      if (!r.ok) continue;
      const html = await r.text();
      const m = metaFromHTML(html);
      if (m) return { platform, title: m.title || "", description: m.description || "", thumbnail: m.thumbnail || "" };
    } catch (e) { /* weiter */ }
  }

  return null;
}
async function fetchLinkMeta(url) {
  if (!FUNCTIONS_BASE) throw new Error("keine Verbindung");
  const res = await fetch(`${FUNCTIONS_BASE}/fetch-link`, {
    method: "POST",
    headers: await fnHeaders(),
    body: JSON.stringify({ url }),
  });
  if (!res.ok) throw new Error(fnError(res.status));
  return res.json();
}
async function fetchOEmbed(url, platform) {
  let endpoint;
  if (platform === "youtube") endpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(normalizeYouTube(url))}&format=json`;
  else if (platform === "tiktok") endpoint = `https://www.tiktok.com/oembed?url=${encodeURIComponent(url)}`;
  else throw new Error("unsupported");
  const res = await fetch(endpoint); if (!res.ok) throw new Error("failed"); return res.json();
}
function populateImportDays() {
  const days = Array.from({ length: 14 }, (_, i) => addDaysISO(todayISO(), i));
  document.getElementById("importDay").innerHTML = `<option value="">— keinem Tag —</option>` + days.map(d => `<option value="${d}">${esc(formatDayLabel(d))}</option>`).join("");
}
function resetImportForm() {
  currentImport = null;
  ["importUrl", "importIngredients", "previewTitle", "importCaption"].forEach(id => { const el = document.getElementById(id); if (el) el.value = ""; });
  lastSteps = null; lastStepsSource = null; lastServings = null;
  const th = document.getElementById("previewThumb"); if (th) { th.hidden = false; th.src = ""; }
  document.getElementById("platformNote").textContent = "";
  document.getElementById("importPreview").hidden = true;
  document.getElementById("extractNote").textContent = "";
  document.getElementById("ingredientCalories").innerHTML = "";
  document.getElementById("recipeTotalCalories").hidden = true;
}
document.getElementById("openImportModal").addEventListener("click", () => { populateImportDays(); resetImportForm(); openModal(importModal); });
document.getElementById("closeImportModal").addEventListener("click", () => closeModal(importModal));
importModal.addEventListener("click", e => { if (e.target === importModal) closeModal(importModal); });

function showImportCard(platform, title, thumbUrl, url) {
  const preview = document.getElementById("importPreview");
  const thumb = document.getElementById("previewThumb");
  const t = document.getElementById("previewTitle");
  if (title) t.value = title;
  document.getElementById("previewPlatform").textContent = platformLabel(platform);
  if (thumbUrl) { thumb.src = thumbUrl; thumb.hidden = false; } else { thumb.hidden = true; }
  preview.hidden = false;
  currentImport = { platform, url, thumbnail: thumbUrl || "" };
}
async function loadLinkIntoForm(url, note) {
  const meta = await resolveLink(url);
  const platform = (meta && meta.platform) || detectPlatform(url);
  if (!meta || (!meta.title && !meta.description)) {
    showImportCard(platform, "", "", url);
    if (note) note.textContent = "Konnte nicht automatisch gelesen werden — Titel bitte selbst eintragen.";
    const t = document.getElementById("previewTitle"); if (t) t.focus();
    return null;
  }
  showImportCard(platform, meta.title, meta.thumbnail, url);
  const capEl = document.getElementById("importCaption");
  if (capEl && meta.description && !capEl.value.trim()) capEl.value = meta.description;
  return meta;
}

document.getElementById("loadPreview").addEventListener("click", async () => {
  const url = document.getElementById("importUrl").value.trim();
  const note = document.getElementById("platformNote");
  if (!url) { note.textContent = "Bitte zuerst einen Link einfügen."; return; }
  note.textContent = "Lade Vorschau…";
  const meta = await loadLinkIntoForm(url, note);
  if (meta) note.textContent = "Vorschau geladen.";
});

function applyExtraction(result, note) {
  const items = result.items || [];
  if (!items.length) { if (note) note.textContent = "Keine Zutaten erkannt — bitte manuell eintragen."; return false; }
  document.getElementById("importIngredients").value = items.map(i => i.text).join("\n");
  lastEstimatedCalories = items;
  lastSteps = result.steps || null;
  lastStepsSource = result.steps_source || null;
  lastServings = result.servings || null;
  const t = document.getElementById("previewTitle");
  if (t && !t.value.trim() && result.title) {
    t.value = result.title;
    document.getElementById("importPreview").hidden = false;
  }
  document.getElementById("ingredientCalories").innerHTML = items.map(it =>
    `<div class="ingredient-calories__row"><span>${esc(it.text)}</span><span>${it.calories ?? "–"} kcal</span></div>`).join("");
  const totalEl = document.getElementById("recipeTotalCalories");
  totalEl.textContent = `Gesamt: ${result.total ?? 0} kcal`; totalEl.hidden = false;
  const s = (result.steps || []).length;
  if (note) note.textContent = `${items.length} Zutaten${s ? " und " + s + " Kochschritte" : ""} erkannt.`;
  return true;
}

let lastEstimatedCalories = null;
let lastSteps = null;
let lastStepsSource = null;
let lastServings = null;

document.getElementById("autoExtractBtn").addEventListener("click", async () => {
  const note = document.getElementById("extractNote");
  const pnote = document.getElementById("platformNote");
  const url = document.getElementById("importUrl").value.trim();
  const capEl = document.getElementById("importCaption");
  const titleEl = document.getElementById("previewTitle");
  if (!FUNCTIONS_BASE) { note.textContent = "Braucht eine Supabase-Verbindung."; return; }

  let caption = [
    capEl ? capEl.value.trim() : "",
    titleEl ? titleEl.value.trim() : "",
    document.getElementById("importIngredients").value.trim()
  ].filter(Boolean).join("\n");

  // Nichts da? Dann den Link jetzt selbst laden - ein Klick genügt.
  if (!caption && url) {
    note.textContent = "Lese den Link…";
    const meta = await loadLinkIntoForm(url, pnote);
    if (meta) caption = [meta.title, meta.description].filter(Boolean).join("\n");
  }
  if (!caption) { note.textContent = "Bitte einen Link einfügen oder die Beschreibung eintragen."; return; }

  note.textContent = "Erkenne Zutaten…";
  try {
    const result = await callExtractIngredients(caption);
    const items = result.items || [];
    if (!items.length) { note.textContent = "Keine Zutaten erkannt — bitte manuell eintragen."; return; }
    document.getElementById("importIngredients").value = items.map(i => i.text).join("\n");
    lastEstimatedCalories = items;
    lastSteps = result.steps || null; lastStepsSource = result.steps_source || null; lastServings = result.servings || null;
    document.getElementById("ingredientCalories").innerHTML = items.map(it => `<div class="ingredient-calories__row"><span>${esc(it.text)}</span><span>${it.calories ?? "–"} kcal</span></div>`).join("");
    const totalEl = document.getElementById("recipeTotalCalories");
    totalEl.textContent = `Gesamt: ${result.total ?? 0} kcal`; totalEl.hidden = false;
    note.textContent = `${items.length} Zutaten erkannt.`;
  } catch (e) { note.textContent = (e && e.message) ? e.message : "Fehlgeschlagen — bitte nochmal versuchen."; console.warn(e); }
});

document.getElementById("saveImport").addEventListener("click", async () => {
  const url = document.getElementById("importUrl").value.trim();
  const title = document.getElementById("previewTitle").value.trim() || "Importiertes Rezept";
  const rawLines = document.getElementById("importIngredients").value.split("\n").map(s => s.trim()).filter(Boolean);
  const planDate = document.getElementById("importDay").value;
  if (!url) { document.getElementById("platformNote").textContent = "Ohne Link kein Rezept."; return; }
  const ingredients = rawLines.map(text => {
    const m = lastEstimatedCalories && lastEstimatedCalories.find(i => i.text === text);
    return { text, calories: m ? m.calories : null };
  });
  const totalCalories = ingredients.reduce((s, i) => s + (i.calories || 0), 0) || null;
  const platform = (currentImport && currentImport.platform) || detectPlatform(url);
  const thumbnail = (currentImport && currentImport.thumbnail) || "";
  try {
    await mutAddRecipe({
      title, url, platform, thumbnail, calories: totalCalories,
      steps: lastSteps || [], steps_source: lastStepsSource || null,
      servings: lastServings || 1
    }, ingredients, planDate || null);
    lastEstimatedCalories = null; lastSteps = null; lastStepsSource = null; lastServings = null;
    closeModal(importModal);
  } catch (e) { document.getElementById("platformNote").textContent = "Speichern fehlgeschlagen."; console.warn(e); }
});

/* ==========================================================================
   KOCHMODUS - Schritt fuer Schritt mit Timer
   ========================================================================== */
let cookState = null;
let cookTick = null;
let cookWakeLock = null;

async function keepAwake(on) {
  try {
    if (on && "wakeLock" in navigator) { cookWakeLock = await navigator.wakeLock.request("screen"); }
    else if (!on && cookWakeLock) { await cookWakeLock.release(); cookWakeLock = null; }
  } catch (e) { /* nicht kritisch */ }
}

function startCooking(recipeId) {
  const r = state.recipes.find(x => String(x.id) === String(recipeId));
  if (!r || !(r.steps && r.steps.length)) return;
  cookState = { recipe: r, i: 0, secondsLeft: null, running: false };
  document.getElementById("cookOverlay").hidden = false;
  document.body.style.overflow = "hidden";
  keepAwake(true);
  renderCook();
}
function stopCooking() {
  clearInterval(cookTick); cookTick = null;
  cookState = null;
  document.getElementById("cookOverlay").hidden = true;
  document.body.style.overflow = "";
  keepAwake(false);
}
function cookGo(delta) {
  if (!cookState) return;
  const n = cookState.recipe.steps.length;
  const next = cookState.i + delta;
  if (next < 0 || next >= n) return;
  clearInterval(cookTick); cookTick = null;
  cookState.i = next; cookState.secondsLeft = null; cookState.running = false;
  renderCook();
}
function fmtTime(s) {
  const m = Math.floor(s / 60), r = s % 60;
  return m + ":" + String(r).padStart(2, "0");
}
function cookToggleTimer() {
  if (!cookState) return;
  const step = cookState.recipe.steps[cookState.i];
  if (!step || !step.minutes) return;
  if (cookState.running) {
    clearInterval(cookTick); cookTick = null; cookState.running = false; renderCook(); return;
  }
  if (cookState.secondsLeft == null) cookState.secondsLeft = step.minutes * 60;
  cookState.running = true;
  cookTick = setInterval(() => {
    if (!cookState) { clearInterval(cookTick); return; }
    cookState.secondsLeft--;
    if (cookState.secondsLeft <= 0) {
      clearInterval(cookTick); cookTick = null;
      cookState.running = false; cookState.secondsLeft = 0;
      try { if (navigator.vibrate) navigator.vibrate([400, 200, 400]); } catch (e) {}
      renderCook(true);
      return;
    }
    const el = document.getElementById("cookTimerValue");
    if (el) el.textContent = fmtTime(cookState.secondsLeft);
  }, 1000);
  renderCook();
}
function renderCook(done) {
  if (!cookState) return;
  const { recipe, i } = cookState;
  const steps = recipe.steps || [];
  const step = steps[i] || { text: "", minutes: null };
  const n = steps.length;

  document.getElementById("cookTitle").textContent = shortTitle(recipe.title);
  document.getElementById("cookCount").textContent = "Schritt " + (i + 1) + " von " + n;
  document.getElementById("cookBar").style.width = ((i + 1) / n * 100) + "%";
  document.getElementById("cookStep").textContent = step.text;

  const tWrap = document.getElementById("cookTimer");
  if (step.minutes) {
    tWrap.hidden = false;
    const secs = cookState.secondsLeft == null ? step.minutes * 60 : cookState.secondsLeft;
    document.getElementById("cookTimerValue").textContent = fmtTime(secs);
    const btn = document.getElementById("cookTimerBtn");
    btn.textContent = done ? "✓ Fertig" : (cookState.running ? "Pause" : (cookState.secondsLeft == null ? "Timer starten" : "Weiter"));
    tWrap.classList.toggle("is-done", !!done);
  } else { tWrap.hidden = true; }

  document.getElementById("cookPrev").disabled = i === 0;
  const nextBtn = document.getElementById("cookNext");
  nextBtn.textContent = i === n - 1 ? "Fertig ✓" : "Weiter →";

  const ingBox = document.getElementById("cookIngs");
  ingBox.innerHTML = (recipe.ingredients || []).map(ing =>
    `<li><span>${esc(ing.text)}</span>${ing.calories ? `<span class="item__calories">${ing.calories} kcal</span>` : ""}</li>`).join("")
    || `<li><span>Keine Zutaten hinterlegt.</span></li>`;
}

(function initCook() {
  const ov = document.getElementById("cookOverlay");
  if (!ov) return;
  document.getElementById("cookClose").addEventListener("click", stopCooking);
  document.getElementById("cookPrev").addEventListener("click", () => cookGo(-1));
  document.getElementById("cookNext").addEventListener("click", () => {
    if (!cookState) return;
    if (cookState.i === cookState.recipe.steps.length - 1) stopCooking(); else cookGo(1);
  });
  document.getElementById("cookTimerBtn").addEventListener("click", cookToggleTimer);
  document.getElementById("cookIngsToggle").addEventListener("click", () => {
    const b = document.getElementById("cookIngsBox");
    b.hidden = !b.hidden;
    document.getElementById("cookIngsToggle").textContent = b.hidden ? "Zutaten zeigen" : "Zutaten ausblenden";
  });
  document.addEventListener("keydown", e => {
    if (!cookState) return;
    if (e.key === "Escape") stopCooking();
    if (e.key === "ArrowRight") cookGo(1);
    if (e.key === "ArrowLeft") cookGo(-1);
  });
})();

/* ==========================================================================
   PROSPEKTE (Direkt-Links, DE/CH)
   ========================================================================== */
const PROSPEKTE = {
  de: {
    maerkte: [
      { name: "Edeka", url: "https://www.edeka.de/angebote/angebote.jsp" },
      { name: "Rewe", url: "https://www.rewe.de/angebote/" },
      { name: "Lidl", url: "https://www.lidl.de/c/online-prospekte/s10007366" },
      { name: "Aldi Süd", url: "https://www.aldi-sued.de/de/angebote.html" },
      { name: "Aldi Nord", url: "https://www.aldi-nord.de/angebote.html" },
      { name: "Penny", url: "https://www.penny.de/angebote" },
      { name: "Kaufland", url: "https://www.kaufland.de/angebote/aktuelle-woche.html" },
      { name: "Netto", url: "https://www.netto-online.de/filialangebote" },
    ],
    aggregatoren: [
      { name: "Marktguru — alle Märkte, per PLZ", url: "https://www.marktguru.de/prospekte" },
      { name: "kaufDA — Prospekte per PLZ", url: "https://www.kaufda.de/" },
    ],
  },
  ch: {
    maerkte: [
      { name: "Migros", url: "https://www.migros.ch/de/aktionen" },
      { name: "Coop", url: "https://www.coop.ch/de/angebote.html" },
      { name: "Aldi Suisse", url: "https://www.aldi-suisse.ch/de/aktionen.html" },
      { name: "Lidl Schweiz", url: "https://www.lidl.ch/c/prospekte/s10020843" },
      { name: "Denner", url: "https://www.denner.ch/de/aktionen/" },
    ],
    aggregatoren: [
      { name: "Marktguru CH — alle Märkte, per PLZ", url: "https://www.marktguru.ch/prospekte" },
      { name: "Profital — Prospekte per Ort", url: "https://www.profital.ch/de" },
    ],
  },
};
let prospekteLand = localStorage.getItem("samprep_prospekte_land") || "de";
function renderProspekte() {
  const grid = document.getElementById("prospekteGrid");
  const aggr = document.getElementById("prospekteAggr");
  if (!grid) return;
  document.querySelectorAll("[data-land]").forEach(b => b.classList.toggle("is-active", b.dataset.land === prospekteLand));
  const data = PROSPEKTE[prospekteLand];
  grid.innerHTML = data.maerkte.map(m => `<a class="prospekt-card" href="${m.url}" target="_blank" rel="noopener"><span class="prospekt-card__name">${esc(m.name)}</span><span class="prospekt-card__go">Prospekt ansehen ↗</span></a>`).join("");
  if (aggr) aggr.innerHTML = data.aggregatoren.map(m => `<a class="prospekt-link" href="${m.url}" target="_blank" rel="noopener">${esc(m.name)} ↗</a>`).join("");
}
document.querySelectorAll("[data-land]").forEach(b => b.addEventListener("click", () => {
  prospekteLand = b.dataset.land; localStorage.setItem("samprep_prospekte_land", prospekteLand); renderProspekte();
  const input = document.getElementById("angebotInput");
  if (input && input.value.trim()) renderOfferResults(input.value);
}));

/* ---- Angebotssuche pro Anbieter + Merkliste (gerätelokal) ---- */
const OFFER_WATCH_KEY = "samprep_watch_offers";
function getWatch() { try { return JSON.parse(localStorage.getItem(OFFER_WATCH_KEY) || "[]"); } catch (e) { return []; } }
function saveWatch(arr) { localStorage.setItem(OFFER_WATCH_KEY, JSON.stringify(arr)); }
function offerProviders(q) {
  const g = prospekteLand === "ch" ? "https://www.google.ch/search?q=" : "https://www.google.de/search?q=";
  const e = s => encodeURIComponent(s);
  if (prospekteLand === "ch") {
    return [
      { label: "Marktguru", url: g + e("site:marktguru.ch " + q + " angebot") },
      { label: "Profital", url: g + e("site:profital.ch " + q) },
      { label: "Google Angebote", url: g + e(q + " angebot prospekt schweiz") },
    ];
  }
  return [
    { label: "Marktguru", url: g + e("site:marktguru.de " + q + " angebot") },
    { label: "kaufDA", url: g + e("site:kaufda.de " + q + " angebot") },
    { label: "Google Angebote", url: g + e(q + " angebot prospekt supermarkt") },
  ];
}
function renderOfferResults(q) {
  const box = document.getElementById("angebotResults");
  if (!box) return;
  q = (q || "").trim();
  if (!q) { box.hidden = true; box.innerHTML = ""; return; }
  const links = offerProviders(q).map(p => `<a href="${p.url}" target="_blank" rel="noopener noreferrer">${esc(p.label)} ↗</a>`).join("");
  box.hidden = false;
  box.innerHTML = `<span class="ar-label">Angebote für „${esc(q)}" öffnen:</span>` + links;
}
function renderOfferWatch() {
  const box = document.getElementById("angebotWatch");
  if (!box) return;
  const arr = getWatch();
  if (!arr.length) { box.innerHTML = ""; return; }
  box.innerHTML = `<span class="ar-label">Beobachtete Zutaten (auf diesem Gerät):</span>` + arr.map((q, i) =>
    `<span class="watch-chip"><span class="wc-name" data-watch-idx="${i}">${esc(q)}</span><button type="button" data-watch-del="${i}" aria-label="Entfernen">×</button></span>`
  ).join("");
  box.querySelectorAll("[data-watch-idx]").forEach(el => el.addEventListener("click", () => {
    const q = getWatch()[+el.dataset.watchIdx]; if (q == null) return;
    const input = document.getElementById("angebotInput"); if (input) input.value = q;
    renderOfferResults(q);
  }));
  box.querySelectorAll("[data-watch-del]").forEach(el => el.addEventListener("click", () => {
    const arr2 = getWatch(); arr2.splice(+el.dataset.watchDel, 1); saveWatch(arr2); renderOfferWatch();
  }));
}
(function initAngebotSearch() {
  const input = document.getElementById("angebotInput");
  const btn = document.getElementById("angebotBtn");
  const watchBtn = document.getElementById("angebotWatchBtn");
  if (!input || !btn) return;
  const search = () => { const q = input.value.trim(); if (!q) return; renderOfferResults(q); };
  const remember = () => {
    const q = input.value.trim(); if (!q) return;
    const arr = getWatch();
    if (!arr.some(x => x.toLowerCase() === q.toLowerCase())) { arr.push(q); saveWatch(arr); }
    renderOfferWatch(); renderOfferResults(q);
  };
  btn.addEventListener("click", search);
  input.addEventListener("keydown", e => { if (e.key === "Enter") search(); });
  if (watchBtn) watchBtn.addEventListener("click", remember);
  renderOfferWatch();
})();

/* ==========================================================================
   PREIS-DATENBANK + KOSTENSCHÄTZUNG
   ========================================================================== */
let currentReceiptStore = "Edeka";


async function loadKnownPrices(texts) {
  // In Sam Prep gibt es keine Kassenzettel und damit keine Preis-Historie.
  return [];
}

async function callEstimateCosts(texts, store, known) {
  const res = await fetch(`${FUNCTIONS_BASE}/estimate-costs`, {
    method: "POST",
    headers: await fnHeaders(),
    body: JSON.stringify({ items: texts, store, known }),
  });
  if (!res.ok) throw new Error(fnError(res.status));
  return res.json();
}

function euro(n) { return (Math.round(Number(n) * 100) / 100).toFixed(2).replace(".", ",") + " €"; }

(function initCostEstimate() {
  const btn = document.getElementById("estimateCostBtn");
  const box = document.getElementById("costBox");
  if (!btn || !box) return;
  btn.addEventListener("click", async () => {
    const items = itemsOfList(activeListId).filter(i => !i.checked);
    if (!items.length) { box.hidden = false; box.innerHTML = '<p class="cost-note">Keine offenen Artikel auf der Liste.</p>'; return; }
    if (!FUNCTIONS_BASE) { box.hidden = false; box.innerHTML = '<p class="cost-note">Braucht eine Supabase-Verbindung.</p>'; return; }
    const texts = items.map(i => i.text);
    box.hidden = false;
    box.innerHTML = '<p class="cost-note">Preise werden geschätzt…</p>';
    try {
      const known = await loadKnownPrices(texts);
      const r = await callEstimateCosts(texts, "Edeka (Deutschland)", known);
      const rows = (r.items || []).map(it =>
        `<div class="cost-row"><span>${esc(it.text)}${it.source === "historie" ? ' <span class="cost-src">Beleg</span>' : ""}</span><span>${euro(it.price)}</span></div>`
      ).join("");
      const total = r.total != null ? r.total : (r.items || []).reduce((s, i) => s + Number(i.price || 0), 0);
      box.innerHTML =
        `<div class="cost-head"><span class="cost-head__label">Geschätzte Kosten · Edeka</span><span class="cost-total">${euro(total)}</span></div>` +
        rows +
        `<p class="cost-note">${known.length ? known.length + " Artikel aus euren Kassenzetteln berücksichtigt. " : ""}Schätzung — echte Preise können abweichen.</p>`;
    } catch (e) {
      box.innerHTML = '<p class="cost-note">Schätzung fehlgeschlagen — bitte nochmal versuchen.</p>';
      console.warn(e);
    }
  });
})();

/* ==========================================================================
   KALORIEN- UND MAKRO-TRACKER
   ========================================================================== */
const MEALS = [["breakfast","Frühstück","☕"],["lunch","Mittagessen","🍽️"],["dinner","Abendessen","🌙"],["snack","Snacks","🍎"]];

function trackerISO() { return trackerDate || todayISO(); }
function goalValues() {
  const g = state.goals || {};
  return { kcal: +(g.kcal ?? 2000), carbs: +(g.carbs ?? 250), fat: +(g.fat ?? 70), protein: +(g.protein ?? 100) };
}
function foodOn(iso) { return (state.foodLog || []).filter(f => f.log_date === iso); }
function foodTotals(iso) {
  return foodOn(iso).reduce((s, f) => ({
    kcal: s.kcal + (+f.kcal || 0), carbs: s.carbs + (+f.carbs || 0),
    fat: s.fat + (+f.fat || 0), protein: s.protein + (+f.protein || 0)
  }), { kcal: 0, carbs: 0, fat: 0, protein: 0 });
}
function r1(n) { return Math.round(n * 10) / 10; }
function pct(v, g) { return g > 0 ? Math.max(0, Math.min(100, (v / g) * 100)) : 0; }
function tidyName(s) {
  const w = String(s || "").trim().split(/\s+/);
  const out = [];
  for (const x of w) { if (!out.length || out[out.length - 1].toLowerCase() !== x.toLowerCase()) out.push(x); }
  return out.join(" ");
}

async function mutAddFood(entry) {
  const row = {
    log_date: entry.log_date || trackerISO(), meal: entry.meal || "snack",
    name: tidyName(entry.name), kcal: Math.round(+entry.kcal || 0),
    carbs: r1(+entry.carbs || 0), fat: r1(+entry.fat || 0), protein: r1(+entry.protein || 0),
    grams: entry.grams != null && entry.grams !== "" ? r1(+entry.grams) : null,
    source: entry.source || "manual"
  };
  if (REMOTE) { await sb.from("food_log").insert(row); await remoteFetchAll(); }
  else { state.foodLog.push({ id: uid("f"), ...row }); localSave(); }
  renderAll();
}
async function mutUpdateFood(id, fields) {
  const row = {};
  if (fields.name) row.name = tidyName(fields.name);
  if (fields.kcal != null) row.kcal = Math.round(+fields.kcal || 0);
  if (fields.carbs != null) row.carbs = r1(+fields.carbs || 0);
  if (fields.fat != null) row.fat = r1(+fields.fat || 0);
  if (fields.protein != null) row.protein = r1(+fields.protein || 0);
  if (!Object.keys(row).length) return;
  if (REMOTE) { await sb.from("food_log").update(row).eq("id", id); await remoteFetchAll(); }
  else { const f = state.foodLog.find(x => String(x.id) === String(id)); if (f) Object.assign(f, row); localSave(); }
  renderAll();
}
async function mutDeleteFood(id) {
  if (REMOTE) { await sb.from("food_log").delete().eq("id", id); await remoteFetchAll(); }
  else { state.foodLog = state.foodLog.filter(f => String(f.id) !== String(id)); localSave(); }
  renderAll();
}
async function mutSaveGoals(g) {
  if (REMOTE) {
    // Primaerschluessel ist (user_id, id) - beide Spalten muessen mit.
    await sb.from("nutrition_goals").upsert(
      { user_id: currentUser && currentUser.id, id: "default", ...g, updated_at: new Date().toISOString() },
      { onConflict: "user_id,id" }
    );
    await remoteFetchAll();
  }
  else { state.goals = { id: "default", ...g }; localSave(); }
  renderAll();
}
function myFoodsPayload() {
  return (state.foods || []).map(f => ({ name: f.name, brand: f.brand, kcal100: +f.kcal100, carbs100: +f.carbs100, fat100: +f.fat100, protein100: +f.protein100 }));
}
async function callAnalyzeFood(payload) {
  if (!payload.mode && !payload.myFoods) payload = { ...payload, myFoods: myFoodsPayload() };
  const res = await fetch(`${FUNCTIONS_BASE}/analyze-food`, {
    method: "POST",
    headers: await fnHeaders(),
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(fnError(res.status));
  return res.json();
}

/* ---- geplante Rezepte des Tages ---- */
function recipeMacros(r) {
  const kcal = ((r.ingredients || []).reduce((s, i) => s + (i.calories || 0), 0)) || r.calories || 0;
  return { kcal, carbs: r.carbs, fat: r.fat, protein: r.protein };
}
function plannedHTML(iso) {
  const entries = (state.calendar || []).filter(e => e.plan_date === iso && e.meal);
  if (!entries.length) return "";
  return `<div class="tr-planned">
    <p class="tr-sub">Geplant für diesen Tag</p>
    ${entries.map(e => {
      const r = e.recipe_id ? state.recipes.find(x => x.id === e.recipe_id) : null;
      const m = r ? recipeMacros(r) : { kcal: 0 };
      const serv = (r && r.servings) || 1;
      return `<div class="tr-plan">
        <div class="tr-plan__top"><span>${esc(shortTitle(e.meal))}</span>${m.kcal ? `<small>${m.kcal} kcal gesamt</small>` : ""}</div>
        <div class="tr-plan__ctl">
          <label>Rezept ergibt<input type="number" min="1" step="1" value="${serv}" data-plan-serv="${e.id}"></label>
          <label>ich esse<input type="number" min="0.25" step="0.25" value="1" data-plan-eat="${e.id}"></label>
          <button type="button" class="btn btn--outline btn--small" data-take-plan="${e.id}">Übernehmen</button>
        </div>
      </div>`;
    }).join("")}
  </div>`;
}
async function takePlannedRecipe(entryId) {
  const e = (state.calendar || []).find(x => String(x.id) === String(entryId));
  if (!e) return;
  const note = document.getElementById("trNote");
  const servEl = document.querySelector(`[data-plan-serv="${entryId}"]`);
  const eatEl = document.querySelector(`[data-plan-eat="${entryId}"]`);
  const servings = Math.max(1, +(servEl && servEl.value) || 1);
  const eaten = Math.max(0.01, +(eatEl && eatEl.value) || 1);
  const r = e.recipe_id ? state.recipes.find(x => x.id === e.recipe_id) : null;
  let m = r ? recipeMacros(r) : { kcal: 0 };

  if (!m.kcal || m.carbs == null || m.fat == null || m.protein == null) {
    if (note) note.textContent = "Nährwerte des Rezepts werden ergänzt…";
    try {
      const ings = r && r.ingredients && r.ingredients.length ? r.ingredients.map(i => i.text).join(", ") : e.meal;
      const res = await callAnalyzeFood({ text: `Gesamtes Rezept "${shortTitle(e.meal)}" mit allen Zutaten: ${ings}. Werte für das GESAMTE Rezept, nicht pro Portion.` });
      const it = (res.items || []).reduce((s, x) => ({
        kcal: s.kcal + (+x.kcal || 0), carbs: s.carbs + (+x.carbs || 0),
        fat: s.fat + (+x.fat || 0), protein: s.protein + (+x.protein || 0)
      }), { kcal: 0, carbs: 0, fat: 0, protein: 0 });
      if (it.kcal) {
        m = { kcal: m.kcal || it.kcal, carbs: it.carbs, fat: it.fat, protein: it.protein };
        if (r && REMOTE) { try { await sb.from("recipes").update({ calories: m.kcal, carbs: m.carbs, fat: m.fat, protein: m.protein }).eq("id", r.id); } catch (err) {} }
      }
    } catch (err) { console.warn(err); }
  }
  if (r && REMOTE && (r.servings || 1) !== servings) { try { await sb.from("recipes").update({ servings }).eq("id", r.id); } catch (err) {} }

  const f = eaten / servings;
  await mutAddFood({
    name: shortTitle(e.meal) + " (" + (eaten === 1 ? "1 Portion" : eaten + " Portionen") + " von " + servings + ")",
    kcal: (m.kcal || 0) * f, carbs: (m.carbs || 0) * f, fat: (m.fat || 0) * f, protein: (m.protein || 0) * f,
    meal: currentMeal(), source: "recipe"
  });
  if (note) note.textContent = "Übernommen: " + Math.round((m.kcal || 0) * f) + " kcal.";
}
function currentMeal() {
  const sel = document.getElementById("trMeal");
  return sel ? sel.value : "snack";
}

/* ---- Eigene Lebensmittel (Stammdaten, Werte je 100 g) ---- */
async function mutAddFoodItem(f) {
  const row = {
    name: tidyName(f.name), name_key: mKeyName(f.name), brand: f.brand || null,
    kcal100: r1(+f.kcal100 || 0), carbs100: r1(+f.carbs100 || 0),
    fat100: r1(+f.fat100 || 0), protein100: r1(+f.protein100 || 0),
    source: f.source || "manual"
  };
  if (REMOTE) { await sb.from("foods").insert(row); await remoteFetchAll(); }
  else { state.foods.unshift({ id: uid("fd"), ...row }); localSave(); }
  renderAll();
}
async function mutDeleteFoodItem(id) {
  if (REMOTE) { await sb.from("foods").delete().eq("id", id); await remoteFetchAll(); }
  else { state.foods = state.foods.filter(f => String(f.id) !== String(id)); localSave(); }
  renderAll();
}
function renderFoods() {
  const box = document.getElementById("foodsList");
  if (!box) return;
  const list = state.foods || [];
  box.innerHTML = list.length ? list.map(f => `
    <div class="food-row">
      <button type="button" class="food-row__use" data-use-food="${f.id}">
        <span class="food-row__name">${esc(f.name)}${f.brand ? ` <small>${esc(f.brand)}</small>` : ""}</span>
        <span class="food-row__vals">je 100 g · ${r1(+f.kcal100)} kcal · K ${r1(+f.carbs100)} · F ${r1(+f.fat100)} · P ${r1(+f.protein100)}</span>
      </button>
      <button type="button" class="item-delete-btn" data-del-food-item="${f.id}" aria-label="Löschen">×</button>
    </div>`).join("") : `<p class="tr-empty">Noch keine eigenen Lebensmittel. Fotografiere eine Nährwerttabelle oder speichere Werte beim Eintragen.</p>`;
  box.querySelectorAll("[data-del-food-item]").forEach(b => b.addEventListener("click", () => mutDeleteFoodItem(b.dataset.delFoodItem)));
  box.querySelectorAll("[data-use-food]").forEach(b => b.addEventListener("click", () => {
    const f = state.foods.find(x => String(x.id) === b.dataset.useFood); if (!f) return;
    const det = document.querySelector(".chat-manual"); if (det) det.open = true;
    document.getElementById("mName").value = f.name;
    document.getElementById("mKcal").value = r1(+f.kcal100);
    document.getElementById("mCarbs").value = r1(+f.carbs100);
    document.getElementById("mFat").value = r1(+f.fat100);
    document.getElementById("mProtein").value = r1(+f.protein100);
    const per = document.getElementById("mPer100"); if (per) per.checked = true;
    const g = document.getElementById("mGrams"); if (g) { g.value = ""; g.focus(); }
    const note = document.getElementById("trNote"); if (note) note.textContent = "Nur noch die Menge in Gramm eintragen.";
  }));
}

/* ---- Anzeige ---- */
function renderTracker() {
  renderFoods();
  const view = document.getElementById("view-tracker");
  if (!view) return;
  const iso = trackerISO(), g = goalValues(), t = foodTotals(iso);

  const strip = document.getElementById("trWeek");
  if (strip) {
    const start = mondayOfISO(iso);
    strip.innerHTML = Array.from({ length: 7 }, (_, i) => {
      const d = addDaysISO(start, i), dd = new Date(d + "T00:00:00");
      const has = foodOn(d).length > 0;
      return `<button type="button" class="tr-day ${d === iso ? "is-sel" : ""} ${d === todayISO() ? "is-today" : ""}" data-tr-day="${d}">
        <span class="tr-day__dow">${dd.toLocaleDateString("de-DE", { weekday: "narrow" })}</span>
        <span class="tr-day__dot ${has ? "is-done" : ""}">${has ? "✓" : ""}</span></button>`;
    }).join("");
    strip.querySelectorAll("[data-tr-day]").forEach(b => b.addEventListener("click", () => { trackerDate = b.dataset.trDay; renderTracker(); }));
  }

  const dl = document.getElementById("trDateLabel");
  if (dl) dl.textContent = iso === todayISO() ? "Heute" : new Date(iso + "T00:00:00").toLocaleDateString("de-DE", { weekday: "long", day: "2-digit", month: "long" });

  const kc = document.getElementById("trKcal");
  if (kc) kc.innerHTML = `
    <div class="tr-kcal__head"><span class="tr-kcal__big">${t.kcal}</span><span class="tr-kcal__goal">/ ${g.kcal} kcal</span>
      <span class="tr-kcal__left">${Math.max(0, g.kcal - t.kcal)} übrig</span></div>
    <div class="tr-bar"><i style="width:${pct(t.kcal, g.kcal)}%"></i></div>`;

  const mac = document.getElementById("trMacros");
  if (mac) mac.innerHTML = [["Kohlenhydrate", t.carbs, g.carbs, "c"], ["Fett", t.fat, g.fat, "f"], ["Protein", t.protein, g.protein, "p"]]
    .map(([label, v, gv, cls]) => `<div class="tr-macro">
      <span class="tr-macro__label">${label}</span>
      <span class="tr-macro__val">${r1(v)} g <small>/ ${gv}</small></span>
      <div class="tr-bar tr-bar--${cls}"><i style="width:${pct(v, gv)}%"></i></div></div>`).join("");

  const diary = document.getElementById("trDiary");
  if (diary) {
    const rows = foodOn(iso);
    diary.innerHTML = MEALS.map(([key, label, icon]) => {
      const list = rows.filter(f => f.meal === key);
      const sum = list.reduce((s, f) => s + (+f.kcal || 0), 0);
      return `<div class="tr-meal">
        <div class="tr-meal__head"><span>${icon} ${label}</span><span class="tr-meal__sum">${sum} kcal</span></div>
        ${list.length ? list.map(f => `<div class="tr-entry">
            <span class="tr-entry__name">${esc(f.name)}</span>
            <span class="tr-entry__macros">${f.kcal} kcal · K ${r1(+f.carbs)} · F ${r1(+f.fat)} · P ${r1(+f.protein)}</span>
            <button type="button" class="item-delete-btn" data-del-food="${f.id}" aria-label="Entfernen">×</button>
          </div>`).join("") : `<p class="tr-empty">Noch nichts eingetragen.</p>`}
      </div>`;
    }).join("") + plannedHTML(iso);
    diary.querySelectorAll("[data-del-food]").forEach(b => b.addEventListener("click", () => mutDeleteFood(b.dataset.delFood)));
    diary.querySelectorAll("[data-take-plan]").forEach(b => b.addEventListener("click", () => takePlannedRecipe(b.dataset.takePlan)));
  }

  const gi = document.getElementById("goalKcal");
  if (gi && document.activeElement !== gi) {
    gi.value = g.kcal; document.getElementById("goalCarbs").value = g.carbs;
    document.getElementById("goalFat").value = g.fat; document.getElementById("goalProtein").value = g.protein;
  }
}

/* ---- Eingabe ---- */
/* ---- Chat ---- */
const CHAT_KEY = "samprep_chat_v1";
let chatMsgs = [];
let chatPending = { items: [], updates: [], deletes: [] };
try { chatMsgs = JSON.parse(localStorage.getItem(CHAT_KEY) || "[]"); } catch (e) { chatMsgs = []; }

function chatSave() { try { localStorage.setItem(CHAT_KEY, JSON.stringify(chatMsgs.slice(-40))); } catch (e) {} }
function renderChat(waiting) {
  const box = document.getElementById("chatBox");
  if (!box) return;
  box.innerHTML = chatMsgs.map(m =>
    `<div class="bub bub--${m.role === "user" ? "me" : "ai"}">${esc(m.content)}</div>`
  ).join("") + (waiting ? `<div class="bub bub--ai bub--wait">denkt nach…</div>` : "");
  box.scrollTop = box.scrollHeight;
}
function pendingCount() {
  return chatPending.items.length + chatPending.updates.length + chatPending.deletes.length;
}
function renderPending() {
  const box = document.getElementById("chatPending");
  const list = document.getElementById("chatPendingList");
  if (!box || !list) return;
  if (!pendingCount()) { box.hidden = true; list.innerHTML = ""; return; }

  const byId = id => (state.foodLog || []).find(f => String(f.id) === String(id));
  let d = { kcal: 0, carbs: 0, fat: 0, protein: 0 };
  const rows = [];

  chatPending.items.forEach(i => {
    rows.push(`<div class="cp-row"><span><b class="cp-tag cp-tag--new">neu</b> ${esc(i.name)}</span><span>+${Math.round(+i.kcal || 0)} kcal</span></div>`);
    d.kcal += +i.kcal || 0; d.carbs += +i.carbs || 0; d.fat += +i.fat || 0; d.protein += +i.protein || 0;
  });
  chatPending.updates.forEach(u => {
    const old = byId(u.id);
    const diff = (+u.kcal || 0) - (old ? +old.kcal || 0 : 0);
    rows.push(`<div class="cp-row"><span><b class="cp-tag cp-tag--edit">ändern</b> ${esc(u.name || (old && old.name) || "Eintrag")}</span><span>${diff >= 0 ? "+" : ""}${Math.round(diff)} kcal → ${Math.round(+u.kcal || 0)}</span></div>`);
    if (old) { d.kcal += diff; d.carbs += (+u.carbs || 0) - (+old.carbs || 0); d.fat += (+u.fat || 0) - (+old.fat || 0); d.protein += (+u.protein || 0) - (+old.protein || 0); }
  });
  chatPending.deletes.forEach(id => {
    const old = byId(id);
    rows.push(`<div class="cp-row"><span><b class="cp-tag cp-tag--del">entfernen</b> ${esc(old ? old.name : "Eintrag")}</span><span>−${Math.round(old ? +old.kcal || 0 : 0)} kcal</span></div>`);
    if (old) { d.kcal -= +old.kcal || 0; d.carbs -= +old.carbs || 0; d.fat -= +old.fat || 0; d.protein -= +old.protein || 0; }
  });

  const sgn = n => (n >= 0 ? "+" : "−") + Math.abs(r1(n));
  list.innerHTML = rows.join("") +
    `<div class="cp-sum"><span>Wirkung auf den Tag</span><span>${sgn(d.kcal)} kcal · K ${sgn(d.carbs)} · F ${sgn(d.fat)} · P ${sgn(d.protein)}</span></div>`;
  box.hidden = false;
}
async function chatSend(text) {
  const note = document.getElementById("trNote");
  if (!FUNCTIONS_BASE) { if (note) note.textContent = "Braucht eine Supabase-Verbindung."; return; }
  chatMsgs.push({ role: "user", content: text });
  chatSave(); renderChat(true);
  try {
    const res = await fetch(`${FUNCTIONS_BASE}/nutrition-chat`, {
      method: "POST",
      headers: await fnHeaders(),
      body: JSON.stringify({
        messages: chatMsgs, myFoods: myFoodsPayload(),
        goals: goalValues(), totals: foodTotals(trackerISO()),
        log: foodOn(trackerISO()).map(f => ({
          id: f.id, meal: f.meal, name: f.name,
          kcal: +f.kcal || 0, carbs: +f.carbs || 0, fat: +f.fat || 0, protein: +f.protein || 0
        }))
      }),
    });
    if (!res.ok) throw new Error(fnError(res.status));
    const r = await res.json();
    chatMsgs.push({ role: "assistant", content: r.reply || "…" });
    chatSave(); renderChat(false);
    chatPending = {
      items: Array.isArray(r.items) ? r.items : [],
      updates: Array.isArray(r.updates) ? r.updates : [],
      deletes: Array.isArray(r.deletes) ? r.deletes : []
    };
    renderPending();
  } catch (e) {
    chatMsgs.push({ role: "assistant", content: "Das hat gerade nicht geklappt — bitte nochmal versuchen." });
    chatSave(); renderChat(false);
    console.warn(e);
  }
}

(function initTracker() {
  const send = document.getElementById("chatSend");
  const input = document.getElementById("chatInput");
  const note = document.getElementById("trNote");
  if (!send || !input) return;

  renderChat(false);
  renderPending();

  const fire = () => { const v = input.value.trim(); if (!v) return; input.value = ""; input.style.height = "auto"; chatSend(v); };
  send.addEventListener("click", fire);
  input.addEventListener("keydown", e => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); fire(); } });
  const grow = () => { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 220) + "px"; };
  input.addEventListener("input", grow); grow();

  const clear = document.getElementById("chatClear");
  if (clear) clear.addEventListener("click", () => {
    chatMsgs = []; chatPending = { items: [], updates: [], deletes: [] }; chatSave(); renderChat(false); renderPending();
    if (note) note.textContent = "Verlauf geleert.";
  });

  const take = document.getElementById("chatTake");
  if (take) take.addEventListener("click", async () => {
    if (!pendingCount()) return;
    const p = chatPending;
    chatPending = { items: [], updates: [], deletes: [] };
    renderPending();
    for (const id of p.deletes) await mutDeleteFood(id);
    for (const u of p.updates) await mutUpdateFood(u.id, u);
    for (const it of p.items) await mutAddFood({ ...it, meal: currentMeal(), source: "chat" });
    const parts = [];
    if (p.items.length) parts.push(p.items.length + " hinzugefügt");
    if (p.updates.length) parts.push(p.updates.length + " geändert");
    if (p.deletes.length) parts.push(p.deletes.length + " entfernt");
    if (note) note.textContent = parts.join(", ") + " — Tagesbalken aktualisiert.";
  });

  /* Foto: Teller, Etikett oder Strichcode -> wandert in den Chat als Vorschlag */
  const photo = document.getElementById("trPhoto");
  if (photo) photo.addEventListener("change", async e => {
    const file = e.target.files[0]; if (!file) return;
    if (!FUNCTIONS_BASE) { if (note) note.textContent = "Braucht eine Supabase-Verbindung."; return; }
    chatMsgs.push({ role: "user", content: "[Foto gesendet]" });
    chatSave(); renderChat(true);
    try {
      const base64 = await fileToBase64(file);
      const res = await callAnalyzeFood({ image: base64, mimeType: file.type || "image/jpeg" });
      const items = res.items || [];
      if (!items.length) {
        chatMsgs.push({ role: "assistant", content: res.note || "Auf dem Foto konnte ich nichts erkennen — bitte näher und schärfer fotografieren." });
      } else {
        const kcal = items.reduce((s, i) => s + (+i.kcal || 0), 0);
        chatMsgs.push({ role: "assistant", content: "Erkannt: " + items.map(i => i.name).join(", ") + " — zusammen rund " + Math.round(kcal) + " kcal." + (res.note ? " " + res.note : "") });
        chatPending = { items: items, updates: [], deletes: [] };
      }
      chatSave(); renderChat(false); renderPending();
    } catch (err) {
      chatMsgs.push({ role: "assistant", content: "Die Foto-Auswertung hat nicht geklappt." });
      chatSave(); renderChat(false);
      console.warn(err);
    } finally { photo.value = ""; }
  });

  /* Eigeneingabe: Gramm + "je 100 g" + optional als Lebensmittel merken */
  const mAdd = document.getElementById("mAddBtn");
  if (mAdd) {
    const num = id => { const el = document.getElementById(id); return el && el.value !== "" ? +el.value : 0; };
    const addManual = async () => {
      const nameEl = document.getElementById("mName");
      const name = (nameEl.value || "").trim();
      if (!name) { note.textContent = "Bitte einen Namen eingeben."; return; }
      const grams = num("mGrams");
      const per100 = !!(document.getElementById("mPer100") || {}).checked;
      const kcal = num("mKcal"), carbs = num("mCarbs"), fat = num("mFat"), protein = num("mProtein");
      if (!kcal && !carbs && !fat && !protein) { note.textContent = "Bitte mindestens kcal oder einen Makro-Wert eingeben."; return; }
      const factor = per100 ? (grams > 0 ? grams / 100 : 1) : 1;
      const label = grams > 0 ? name + " (" + r1(grams) + " g)" : name;
      await mutAddFood({ name: label, kcal: kcal * factor, carbs: carbs * factor, fat: fat * factor, protein: protein * factor,
        grams: grams || null, meal: currentMeal(), source: "manual" });

      const saveEl = document.getElementById("mSaveFood");
      if (saveEl && saveEl.checked) {
        let p100 = null;
        if (per100) p100 = { kcal100: kcal, carbs100: carbs, fat100: fat, protein100: protein };
        else if (grams > 0) { const k = 100 / grams; p100 = { kcal100: kcal * k, carbs100: carbs * k, fat100: fat * k, protein100: protein * k }; }
        if (p100) { await mutAddFoodItem({ name, ...p100, source: "manual" }); note.textContent = "Eingetragen und als eigenes Lebensmittel gespeichert."; }
        else { note.textContent = "Eingetragen. Zum Speichern als Lebensmittel bitte Gramm angeben oder je 100 g ankreuzen."; }
        saveEl.checked = false;
      } else { note.textContent = "Eingetragen."; }

      nameEl.value = "";
      ["mGrams", "mKcal", "mCarbs", "mFat", "mProtein"].forEach(id => { const el = document.getElementById(id); if (el) el.value = ""; });
      nameEl.focus();
    };
    mAdd.addEventListener("click", addManual);
    ["mName", "mGrams", "mKcal", "mCarbs", "mFat", "mProtein"].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.addEventListener("keydown", e => { if (e.key === "Enter") addManual(); });
    });
  }

  /* Nährwerttabelle abfotografieren -> eigenes Lebensmittel */
  const shot = document.getElementById("importShot");
  if (shot) shot.addEventListener("change", async e => {
    const file = e.target.files[0]; if (!file) return;
    const n = document.getElementById("extractNote");
    if (!FUNCTIONS_BASE) { n.textContent = "Braucht eine Supabase-Verbindung."; return; }
    n.textContent = "Lese das Bildschirmfoto…";
    try {
      const base64 = await fileToBase64(file);
      const extra = (document.getElementById("importCaption") || {}).value || "";
      const result = await callExtractIngredients(extra.trim(), base64, file.type || "image/jpeg");
      applyExtraction(result, n);
    } catch (err) { n.textContent = (err && err.message) ? err.message : "Bild konnte nicht gelesen werden."; console.warn(err); }
    finally { shot.value = ""; }
  });

  const lbl = document.getElementById("foodLabelPhoto");
  if (lbl) lbl.addEventListener("change", async e => {
    const file = e.target.files[0]; if (!file) return;
    const fnote = document.getElementById("foodsNote");
    if (!FUNCTIONS_BASE) { if (fnote) fnote.textContent = "Braucht eine Supabase-Verbindung."; return; }
    if (fnote) fnote.textContent = "Etikett wird gelesen…";
    try {
      const base64 = await fileToBase64(file);
      const res = await callAnalyzeFood({ image: base64, mimeType: file.type || "image/jpeg", mode: "label" });
      if (!res || (!res.kcal100 && !res.protein100 && !res.carbs100 && !res.fat100)) {
        if (fnote) fnote.textContent = res && res.note ? res.note : "Nährwerttabelle nicht lesbar — bitte formatfüllend und scharf fotografieren.";
        return;
      }
      await mutAddFoodItem({ name: res.name || "Eigenes Lebensmittel", brand: res.brand || null,
        kcal100: res.kcal100, carbs100: res.carbs100, fat100: res.fat100, protein100: res.protein100,
        source: res.source || "label" });
      if (fnote) fnote.textContent = (res.name || "Lebensmittel") + " gespeichert — wird ab jetzt automatisch verwendet.";
    } catch (err) { if (fnote) fnote.textContent = "Etikett konnte nicht gelesen werden."; console.warn(err); }
    finally { lbl.value = ""; }
  });

  const gb = document.getElementById("saveGoalsBtn");
  if (gb) gb.addEventListener("click", () => {
    mutSaveGoals({
      kcal: +document.getElementById("goalKcal").value || 2000,
      carbs: +document.getElementById("goalCarbs").value || 250,
      fat: +document.getElementById("goalFat").value || 70,
      protein: +document.getElementById("goalProtein").value || 100,
    });
    const n = document.getElementById("goalsNote"); if (n) n.textContent = "Ziele gespeichert.";
  });

  const td = document.getElementById("trToday");
  if (td) td.addEventListener("click", () => { trackerDate = todayISO(); renderTracker(); });
})();

/* ==========================================================================
   WOCHENREZEPTE IN EINE LISTE UEBERNEHMEN
   ========================================================================== */
function weekDaysShown() {
  if (calView === "day") return [calAnchor];
  if (calView === "month") {
    const fom = firstOfMonthISO(calAnchor);
    return Array.from({ length: 31 }, (_, i) => addDaysISO(fom, i))
      .filter(d => d.slice(0, 7) === fom.slice(0, 7));
  }
  const start = mondayOfISO(calAnchor);
  return Array.from({ length: 7 }, (_, i) => addDaysISO(start, i));
}
function openWeekImport() {
  const days = weekDaysShown();
  const box = document.getElementById("weekDays");
  const sel = document.getElementById("weekList");
  const note = document.getElementById("weekNote");
  if (!box || !sel) return;
  note.textContent = "";

  const rows = days.map(iso => {
    const entries = (state.calendar || []).filter(e => e.plan_date === iso && e.meal);
    if (!entries.length) return "";
    const d = new Date(iso + "T00:00:00");
    return `<label class="week-day">
      <input type="checkbox" data-week-day="${iso}" checked>
      <span class="week-day__name">${d.toLocaleDateString("de-DE", { weekday: "long", day: "2-digit", month: "2-digit" })}</span>
      <span class="week-day__meals">${entries.map(e => esc(shortTitle(e.meal))).join(", ")}</span>
    </label>`;
  }).filter(Boolean).join("");

  box.innerHTML = rows || `<p class="section__desc">In diesem Zeitraum ist nichts geplant.</p>`;
  sel.innerHTML = activeLists().map(l => `<option value="${l.id}">${esc(l.name)}</option>`).join("")
    || `<option value="">Keine aktive Liste</option>`;
  openModal(document.getElementById("weekModal"));
}
async function runWeekImport() {
  const note = document.getElementById("weekNote");
  const listId = document.getElementById("weekList").value;
  if (!listId) { note.textContent = "Bitte eine Liste anlegen."; return; }
  const days = [...document.querySelectorAll("[data-week-day]")].filter(c => c.checked).map(c => c.dataset.weekDay);
  if (!days.length) { note.textContent = "Bitte mindestens einen Tag auswählen."; return; }

  // Zutaten aller geplanten Rezepte dieser Tage sammeln, Doppelte zusammenfassen
  const sammeln = [];
  days.forEach(iso => {
    (state.calendar || []).filter(e => e.plan_date === iso && e.recipe_id).forEach(e => {
      const r = state.recipes.find(x => x.id === e.recipe_id);
      (r && r.ingredients ? r.ingredients : []).forEach(ing => sammeln.push(ing));
    });
  });
  if (!sammeln.length) { note.textContent = "Zu den gewählten Tagen sind keine Rezepte mit Zutaten hinterlegt."; return; }

  const zusammen = [];
  sammeln.forEach(ing => {
    const n = mKeyName(parseItemText(ing.text).name);
    const vorhanden = zusammen.find(x => mKeyName(parseItemText(x.text).name) === n);
    if (vorhanden) {
      const neu = mergedText(parseItemText(vorhanden.text), parseItemText(ing.text));
      if (neu) { vorhanden.text = neu; vorhanden.calories = (vorhanden.calories || 0) + (ing.calories || 0); return; }
    }
    zusammen.push({ text: ing.text, calories: ing.calories || null });
  });

  note.textContent = `Sortiere ${zusammen.length} Zutaten ein…`;
  try {
    let assignments = [];
    if (FUNCTIONS_BASE) {
      const result = await callSortItems(zusammen.map(i => i.text), catsOfList(listId).map(c => c.name));
      assignments = result.assignments || [];
    }
    await mutImportToList(listId, zusammen, assignments);
    const listName = (getList(listId) || {}).name || "";
    note.textContent = `${zusammen.length} Zutaten in „${listName}" übernommen.`;
    setTimeout(() => closeModal(document.getElementById("weekModal")), 1200);
  } catch (e) { note.textContent = "Übernehmen fehlgeschlagen — bitte nochmal."; console.warn(e); }
}
/* Schnellwechsel Kalender <-> Wocheneinkauf */
(function initQuickSwitch() {
  const toShop = document.getElementById("toShoppingBtn");
  if (toShop) toShop.addEventListener("click", () => {
    const current = activeListId && getList(activeListId);
    const target = (current && !current.completed_at) ? activeListId : (activeLists()[0] || {}).id;
    if (target) openList(target);
    else openView("lists");
  });
  const toCal = document.getElementById("toCalendarBtn");
  if (toCal) toCal.addEventListener("click", () => openView("calendar"));
})();

(function initWeekImport() {
  const btn = document.getElementById("weekImportBtn");
  if (!btn) return;
  const modal = document.getElementById("weekModal");
  btn.addEventListener("click", openWeekImport);
  document.getElementById("closeWeekModal").addEventListener("click", () => closeModal(modal));
  modal.addEventListener("click", e => { if (e.target === modal) closeModal(modal); });
  document.getElementById("weekAll").addEventListener("click", () => {
    const boxes = [...document.querySelectorAll("[data-week-day]")];
    const alleAn = boxes.every(b => b.checked);
    boxes.forEach(b => { b.checked = !alleAn; });
    document.getElementById("weekAll").textContent = alleAn ? "Alle auswählen" : "Alle abwählen";
  });
  document.getElementById("weekRun").addEventListener("click", runWeekImport);
})();

/* ==========================================================================
   SCROLL-EFFEKTE
   ========================================================================== */
function initScrollFX() {
  const bar = document.getElementById("scrollBar");
  const prefersReduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let ticking = false;
  function apply() {
    ticking = false;
    const max = document.documentElement.scrollHeight - innerHeight;
    if (bar) bar.style.width = (max > 0 ? (window.scrollY / max) * 100 : 0) + "%";
    if (!prefersReduced) { const a = document.querySelector(".view.is-active .bg"); if (a) a.style.transform = `translate3d(0, ${(window.scrollY * 0.12).toFixed(1)}px, 0)`; }
  }
  window.addEventListener("scroll", () => { if (!ticking) { requestAnimationFrame(apply); ticking = true; } }, { passive: true });
  apply();
}

/* ==========================================================================
   DASHBOARD-KOPF — Uhr, Datum, Wetter
   ========================================================================== */
function updateHomeClock() {
  const t = document.getElementById("homeTime");
  const d = document.getElementById("homeDate");
  if (!t || !d) return;
  const now = new Date();
  t.textContent = now.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
  d.textContent = now.toLocaleDateString("de-DE", { weekday: "long", day: "numeric", month: "long" });
}
const WX_CODES = {
  0: ["☀️", "Klar"], 1: ["🌤️", "Meist klar"], 2: ["⛅", "Teils bewölkt"], 3: ["☁️", "Bewölkt"],
  45: ["🌫️", "Nebel"], 48: ["🌫️", "Reifnebel"],
  51: ["🌦️", "Leichter Niesel"], 53: ["🌦️", "Niesel"], 55: ["🌦️", "Starker Niesel"],
  56: ["🌧️", "Gefrierender Niesel"], 57: ["🌧️", "Gefrierender Niesel"],
  61: ["🌧️", "Leichter Regen"], 63: ["🌧️", "Regen"], 65: ["🌧️", "Starker Regen"],
  66: ["🌧️", "Gefrierender Regen"], 67: ["🌧️", "Gefrierender Regen"],
  71: ["🌨️", "Leichter Schnee"], 73: ["🌨️", "Schnee"], 75: ["🌨️", "Starker Schnee"], 77: ["🌨️", "Schneegriesel"],
  80: ["🌦️", "Regenschauer"], 81: ["🌦️", "Regenschauer"], 82: ["⛈️", "Heftige Schauer"],
  85: ["🌨️", "Schneeschauer"], 86: ["🌨️", "Schneeschauer"],
  95: ["⛈️", "Gewitter"], 96: ["⛈️", "Gewitter, Hagel"], 99: ["⛈️", "Gewitter, Hagel"]
};
async function fetchWeather(lat, lng) {
  const icon = document.getElementById("homeWxIcon");
  const temp = document.getElementById("homeWxTemp");
  const desc = document.getElementById("homeWxDesc");
  if (!temp) return;
  try {
    const r = await fetch("https://api.open-meteo.com/v1/forecast?latitude=" + lat + "&longitude=" + lng + "&current=temperature_2m,weather_code&timezone=auto");
    const j = await r.json();
    const c = j.current || {};
    const info = WX_CODES[c.weather_code] || ["🌡️", "—"];
    if (icon) icon.textContent = info[0];
    if (temp && c.temperature_2m != null) temp.textContent = Math.round(c.temperature_2m) + "°";
    if (desc) desc.textContent = info[1];
  } catch (e) {
    if (desc) desc.textContent = "Wetter nicht verfügbar";
  }
}
function initWeather() {
  let cached = null;
  try { cached = JSON.parse(localStorage.getItem("samprep_wx_coords") || "null"); } catch (e) {}
  if (cached && cached.lat != null) { fetchWeather(cached.lat, cached.lng); return; }
  const c = { lat: 52.52, lng: 13.40 };  // Berlin als Start, bis der Standort kommt
  fetchWeather(c.lat, c.lng);
  if (navigator.geolocation) {
    navigator.geolocation.getCurrentPosition(
      pos => {
        const coords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        localStorage.setItem("samprep_wx_coords", JSON.stringify(coords));
        fetchWeather(coords.lat, coords.lng);
      },
      () => {},
      { enableHighAccuracy: false, maximumAge: 1800000, timeout: 12000 }
    );
  }
}
function initHomeHead() {
  updateHomeClock();
  setInterval(updateHomeClock, 20000);
  initWeather();
}

/* ==========================================================================
   INIT
   ========================================================================== */
async function connect() {
  if (!REMOTE) { localLoad(); renderSyncBadge(false); return; }
  try {
    await remoteFetchAll();
    remoteSubscribe();
    renderSyncBadge(true);
  } catch (e) {
    console.warn("Supabase nicht erreichbar, Lokal-Modus:", e);
    localLoad();
    renderSyncBadge(false, shortErr(e));
  }
}
async function init() {
  try {
    await connect();
  } catch (e) {
    console.warn(e);
    renderSyncBadge(false, shortErr(e));
  }
  try {
    ensureActiveList();
    renderAll();
    renderProspekte();
    openView("dashboard");
    initScrollFX();
    initHomeHead();
    handleSharedLink();
  } catch (e) {
    console.warn("Render-Fehler:", e);
    const b = document.getElementById("syncBadge");
    if (b) { b.textContent = "⚠ Anzeigefehler: " + shortErr(e); b.style.color = "#FFB4A2"; }
  }
  const badge = document.getElementById("syncBadge");
  if (badge) badge.addEventListener("click", async () => {
    badge.textContent = "○ verbinde neu…";
    badge.style.color = "";
    await connect();
    try { renderAll(); } catch (e) { console.warn(e); }
  });
}

/* ==========================================================================
   GETEILTER LINK  (?import=...)
   Ein iPhone-Kurzbefehl kann aus dem Teilen-Menue heraus direkt einen
   Rezept-Link uebergeben, statt Kopieren und Einfuegen.
   Der Link wird gemerkt, bis die Anmeldung steht.
   ========================================================================== */
let pendingShare = "";

function grabSharedLink() {
  try {
    const p = new URLSearchParams(location.search);
    const v = (p.get("import") || p.get("url") || "").trim();
    if (v && /^https?:\/\//i.test(v)) pendingShare = v;
  } catch (e) {}
}

function handleSharedLink() {
  if (!pendingShare) return;
  const shared = pendingShare;
  pendingShare = "";
  openView("calendar");
  const open = document.getElementById("openImportModal");
  if (open) open.click();
  const field = document.getElementById("importUrl");
  if (field) field.value = shared;
  const note = document.getElementById("platformNote");
  if (note) note.textContent = "Link aus dem Teilen-Menü übernommen — lade die Vorschau…";
  const load = document.getElementById("loadPreview");
  if (load) setTimeout(() => load.click(), 150);
}

/* ==========================================================================
   LOGIN (Magic Link)
   ========================================================================== */
let appStarted = false;
let currentUser = null;

function authEl(id) { return document.getElementById(id); }

function showGate(show) {
  const gate = authEl("authGate");
  if (gate) gate.hidden = !show;
  document.body.classList.toggle("is-locked", show);
}
function authBusy(busy, text) {
  const form = authEl("authForm");
  const wait = authEl("authWait");
  if (form) form.hidden = busy;
  if (wait) { wait.hidden = !busy; if (text) wait.textContent = text; }
}
function authNote(text, isError) {
  const n = authEl("authNote");
  if (!n) return;
  n.textContent = text || "";
  n.style.color = isError ? "#FFB4A2" : "";
}
/* Token-Reste aus der Adresszeile raeumen. Der geteilte Link ist da
   schon gesichert, deshalb darf die ganze Suchzeile weg. */
function cleanUrl() {
  try { history.replaceState(null, "", location.origin + location.pathname); } catch (e) {}
}

async function sendMagicLink() {
  const input = authEl("authEmail");
  const btn = authEl("authSend");
  if (!input) return;
  const email = input.value.trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    authNote("Bitte eine gueltige E-Mail-Adresse eingeben.", true);
    return;
  }
  if (btn) { btn.disabled = true; btn.textContent = "Senden…"; }
  authNote("");
  try {
    const { error } = await sb.auth.signInWithOtp({
      email,
      options: { emailRedirectTo: location.origin + location.pathname }
    });
    if (error) throw error;
    authNote("Link verschickt. Oeffne ihn am besten in demselben Browser, in dem du ihn angefordert hast.");
    if (btn) btn.textContent = "Nochmal senden";
  } catch (e) {
    authNote("Hat nicht geklappt: " + shortErr(e), true);
    if (btn) btn.textContent = "Link senden";
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function signOut() {
  try { await sb.auth.signOut(); } catch (e) { console.warn(e); }
  cleanUrl();
  location.reload();
}

async function startApp(session) {
  currentUser = session.user;
  fnToken = session.access_token;
  const who = authEl("authWho");
  if (who) who.textContent = currentUser.email || "angemeldet";
  cleanUrl();
  showGate(false);
  if (appStarted) { handleSharedLink(); return; }
  appStarted = true;
  await init();
}

function errorFromUrl() {
  const h = new URLSearchParams((location.hash || "").replace(/^#/, ""));
  const q = new URLSearchParams(location.search || "");
  const code = h.get("error") || q.get("error");
  if (!code) return "";
  const desc = h.get("error_description") || q.get("error_description") || code;
  return decodeURIComponent(String(desc).replace(/\+/g, " "));
}

async function bootstrap() {
  grabSharedLink();   // vor jedem Aufraeumen der Adresszeile

  if (!REMOTE) { showGate(false); await init(); return; }

  const sendBtn = authEl("authSend");
  if (sendBtn) sendBtn.addEventListener("click", sendMagicLink);
  const mail = authEl("authEmail");
  if (mail) mail.addEventListener("keydown", e => { if (e.key === "Enter") sendMagicLink(); });
  const out = authEl("logoutBtn");
  if (out) out.addEventListener("click", signOut);

  const urlErr = errorFromUrl();
  const hasToken = /access_token=|[?&]code=/.test(location.hash + location.search);
  if (hasToken && !urlErr) { showGate(true); authBusy(true, "Einen Moment, du wirst angemeldet…"); }

  let session = null;
  try {
    const { data } = await sb.auth.getSession();
    session = data && data.session;
  } catch (e) { console.warn(e); }

  if (!session && /[?&]code=/.test(location.search)) {
    try {
      const { data, error } = await sb.auth.exchangeCodeForSession(location.search);
      if (error) throw error;
      session = data && data.session;
    } catch (e) { console.warn("Code-Tausch:", e); }
  }

  if (session) { await startApp(session); return; }

  showGate(true);
  authBusy(false);
  if (pendingShare) authNote("Melde dich kurz an — das geteilte Rezept wird danach automatisch geladen.");
  if (urlErr) {
    cleanUrl();
    authNote("Der Link hat nicht funktioniert (" + urlErr + "). Fordere unten einen neuen an.", true);
  } else if (hasToken) {
    cleanUrl();
    authNote("Der Link konnte hier nicht eingeloest werden. Das passiert, wenn er in einem anderen Browser geoeffnet wird als dem, in dem du ihn angefordert hast. Fordere den Link hier nochmal an.", true);
  }

  sb.auth.onAuthStateChange(async (event, s2) => {
    if (s2) await startApp(s2);
    else if (event === "SIGNED_OUT" && appStarted) location.reload();
  });
}

document.addEventListener("DOMContentLoaded", bootstrap);
