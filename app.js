/* Savdo Mini App — API'ga ulangan ishchi versiya.
   Barcha hisob-kitob serverda (FastAPI); bu fayl faqat holat (filtrlar, davr, qirqim) va chizishni boshqaradi. */
(() => {
'use strict';

const tg = window.Telegram && window.Telegram.WebApp;
if (tg) {
  try { tg.ready(); tg.expand(); } catch (e) {}
  if (tg.colorScheme) document.documentElement.dataset.theme = tg.colorScheme;
  try { tg.onEvent('themeChanged', () => { document.documentElement.dataset.theme = tg.colorScheme; }); } catch (e) {}
}
const $ = id => document.getElementById(id);

// ---------------------------------------------------------------- formatlar
const nf1 = new Intl.NumberFormat('ru-RU', {maximumFractionDigits: 1, minimumFractionDigits: 1});
const nf2 = new Intl.NumberFormat('ru-RU', {maximumFractionDigits: 2, minimumFractionDigits: 2});
const nf0 = new Intl.NumberFormat('ru-RU', {maximumFractionDigits: 0});
function money(v) {
  if (v == null) return '—';
  const a = Math.abs(v), u = USD() ? ' $' : '';
  if (a >= 1e9) return nf2.format(v / 1e9) + ' mlrd' + u;
  if (a >= 1e6) return nf1.format(v / 1e6) + ' mln' + u;
  if (a >= 1e3) return nf0.format(v / 1e3) + ' ming' + u;
  return nf0.format(v) + u;
}
// $ rejimi: savdo ko'rsatkichlarini server dollarda qaytaradi (har kun o'sha kunning bot kursi bilan);
// qoldiq va matritsadagi so'mdagi qiymatlar (tannarx) — joriy bot kursi bilan (qoldiq — bugungi holat)
const USD = () => typeof st !== 'undefined' && st.cur === 'usd';
const smoney = v => (v == null ? '—' : money(USD() && META && META.fx_rate ? v / META.fx_rate : v));
const pct = v => v == null ? '—' : nf1.format(v) + '%';
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]));
function pill(v, pp) {
  if (v == null || !isFinite(v)) return `<span class="pill flat">—</span>`;
  const cls = Math.abs(v) < 0.05 ? 'flat' : v > 0 ? 'up' : 'down';
  const arrow = cls === 'up' ? '▲' : cls === 'down' ? '▼' : '';
  return `<span class="pill ${cls} num">${arrow}${nf1.format(Math.abs(v))}${pp ? ' pp' : '%'}</span>`;
}

// pp va % — rangli matn (kartalar ichida)
const sgn = v => (Math.abs(v) < 0.05 ? '' : v > 0 ? 'up' : 'dn');
const sg = v => (Math.abs(v) < 0.05 ? '' : v > 0 ? '+' : '−');
const ppTxt = v => (v == null || !isFinite(v)) ? '' : `<span class="pp ${sgn(v)}">${sg(v)}${nf1.format(Math.abs(v))} pp</span>`;
const dTxt = v => (v == null || !isFinite(v)) ? '' : `<span class="pp ${sgn(v)}">${sgn(v) === 'up' ? '▲' : sgn(v) === 'dn' ? '▼' : ''} ${nf1.format(Math.abs(v))}%</span>`;
const ppPlain = v => (v == null || !isFinite(v)) ? '' : `${sg(v)}${nf1.format(Math.abs(v))} pp`;
const cap = t => String(t || '').replace(/^./, x => x.toUpperCase());
const cell = (k, x, y) => `<span><span class="k">${k}</span><span class="x">${x}</span><span class="y">${y || '&nbsp;'}</span></span>`;
const qtyOrAmt = C => (MQ() ? `savdo <b>${money(C.amount)}</b>` : `<b>${nf0.format(C.qty || 0)}</b> dona`);

// ---------------------------------------------------------------- sanalar (ISO, UTC)
const D = s => new Date(s + 'T00:00:00Z');
const iso = d => d.toISOString().slice(0, 10);
const addDays = (s, n) => { const d = D(s); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
const diffDays = (a, b) => Math.round((D(b) - D(a)) / 86400000);
const dm = s => s ? s.slice(8, 10) + '.' + s.slice(5, 7) : '';

// ---------------------------------------------------------------- API
class ApiError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
async function api(path, body) {
  const headers = {'Content-Type': 'application/json'};
  if (tg && tg.initData) headers['Authorization'] = 'tma ' + tg.initData;
  const res = await fetch('/api/' + path, {method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined});
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).detail || msg; } catch (e) {}
    throw new ApiError(res.status, typeof msg === 'string' ? msg : JSON.stringify(msg));
  }
  return res.json();
}

// ---------------------------------------------------------------- holat
let META = null;
const st = {
  cat: null, from: null, to: null, preset: 'month', compare: 'mom', cur: 'uzs',
  f: {},                 // dim -> Set(key)   (kalitlar API'dagidek matn)
  mode: 'tree',          // tree (daraxt) | pivot (kesma)
  rows: 'region', cols: 'attr:0', sort: 'amount',
  chartMetric: 'amount', shareView: 'struct', pvMode: 'amount', metric: 'amount',
  aExpand: {}, aOpen: null, topOpen: false, showAll: false,
  topN: 10, topSort: 'm',   // TOP SKU: 10 | 20 | 50; saralash: m (dona/summa — tanlangan ko'rsatkich) | amount | margin | delta
};
const NAV = [];          // kategoriyaga kirish tarixi: «‹ Orqaga» uchun {cat, f, y}
const labels = {};       // "dim|key" -> nom (chip va breadcrumb uchun)
const remember = (d, k, l) => { labels[d + '|' + k] = l; };
const allScopes = () => [...META.categories, ...(META.scopes || [])];
const cat = () => allScopes().find(c => c.key === st.cat) || META.categories[0];
// ilova ochilganda: Barcha kategoriyalar (bo'lmasa — eng ko'p sotilgan kategoriya)
const defaultScope = () => ((META.scopes || []).find(s => s.kind === 'all') || META.categories[0]).key;
// Savdo | Dona: ulush, tartib va asosiy raqam qaysi ko'rsatkich bo'yicha
const MQ = () => st.metric === 'qty';
const mval = k => (MQ() ? k.qty : k.amount) || 0;
const mfmt = k => (MQ() ? `${nf0.format(k.qty || 0)} dona` : money(k.amount));
const mnum = k => (MQ() ? nf0.format(k.qty || 0) : money(k.amount));
const mdelta = d => (d ? (MQ() ? d.qty : d.amount) : null);
// Kompaniya jamisidagi ulush (maxraj — company_daily, «К»siz; faqat joy filtrlari)
const LOC_WORD = {region: 'hududda', cluster: 'klasterda', branch: 'filialda'};
function compShare(curK, prevK, comp, baseCur, basePrev) {
  // Ulush = bizning savdo / set jami («К»siz) — tepadagi filtr davri bo'yicha, ikkala tomon bir xil kunlar.
  // Set jami (company_daily) yo'q kunlarda jami = bizning savdo deb olinadi (jami bizning savdodan kam bo'lmaydi),
  // ya'ni maxraj = kompaniya jami (bor kunlar) + bizning savdo (kompaniya jami yo'q kunlar).
  comp = comp || {};
  const key = MQ() ? 'qty' : 'amount';
  const unc = (k, f) => Math.max(0, (k[f] || 0) - (k['cov_' + f] != null ? k['cov_' + f] : (k[f] || 0)));
  // baseCur/basePrev — maxrajdagi "set jami yo'q kunlar" uchun bizning JAMI savdo (kategoriya/brend qatorida
  // o'zining savdosi emas, barcha kategoriyalarimiz savdosi olinadi); berilmasa — qatorning o'zi
  const sh = (k, f, cv, b) => { if (!k) return null; const den = (cv || 0) + unc(b || k, f); return den > 0 ? (k[f] || 0) / den * 100 : null; };
  const s = sh(curK, key, comp['c_' + key], baseCur), ps = sh(prevK, key, comp['p_' + key], basePrev);
  const g = sh(curK, 'gross', comp.c_gross, baseCur), pg = sh(prevK, 'gross', comp.p_gross, basePrev);
  return {s, pp: s != null && ps != null ? s - ps : null, g, gpp: g != null && pg != null ? g - pg : null,
          den: (comp['c_' + key] || 0) + unc(baseCur || curK, key)};
}
function locScopeWord() {
  const ids = ['region', 'cluster', 'branch'].filter(d => st.f[d] && st.f[d].size);
  return ids.length ? 'tanlangan joyda' : 'kompaniyada';
}
function compLine(word, cs) {
  if (!cs) return '';
  const hasCmp = !!cmpRange();
  return `<span class="kc">🏢 ${word} <b>${pct(cs.s)}</b>${hasCmp && cs.pp != null ? pill(cs.pp, true) : ''}
    <span class="kb"><i style="width:${Math.min(100, cs.s || 0)}%"></i></span>front marja ${pct(cs.g)}</span>`;
}
const isMulti = () => cat().kind !== 'cat';
const attrDims = () => cat().attributes.map(a => a.dim);
const DIM_NAMES = {region: 'Hudud', cluster: 'Klaster', branch: 'Filial', brand: 'Brend', status: 'Status', sku: 'SKU',
                   category: 'Kategoriya', owner: "Mas'ul", supg: "Ta'minotchi guruhi", sup: "Ta'minotchi"};
function dimName(d) {
  if (d.startsWith('attr:')) { const a = cat().attributes.find(a => a.dim === d); return a ? a.name : d; }
  return DIM_NAMES[d] || d;
}
const LOC_PATH = ['region', 'cluster', 'branch'];
const prodPath = () => cat().product_path;
const drillPath = () => cat().drill_path;
function nextDim(d) {
  const path = LOC_PATH.includes(d) ? drillPath() : (d === 'supg' || d === 'sup') ? SUP_PATH : prodPath();
  const i = path.indexOf(d);
  if (i < 0) return null;
  for (let j = i + 1; j < path.length; j++) if (!(st.f[path[j]] && st.f[path[j]].size === 1)) return path[j];
  return null;
}
const NUM_DIMS = {region: 'region_ids', cluster: 'cluster_ids', branch: 'branch_ids', sku: 'product_ids', category: 'category_ids',
                  supg: 'sup_groups', sup: 'suppliers'};
// ta'minotchi (022_suppliers.sql): guruh → ta'minotchilar (META.sup); -1 — aniqlanmagan, 0 — guruhsiz
const SUP_PATH = ['supg', 'sup', 'brand', 'sku'];
const supItems = () => (META && META.sup ? META.sup.items : []);
const supMembers = gk => (gk === '-1' ? ['-1'] : supItems().filter(x => String(x[2] ?? 0) === gk).map(x => String(x[0])));
const supGroupName = gk => (gk === '-1' ? "Ta'minotchi aniqlanmagan" : gk === '0' ? 'Guruhsiz'
  : ((META && META.sup ? META.sup.groups : []).find(x => String(x[0]) === gk) || [0, '?'])[1]);
const supGroupOf = sk => (sk === '-1' ? '-1' : String((supItems().find(x => String(x[0]) === sk) || [0, 0, 0])[2] ?? 0));
function supChip(s) {          // tanlangan ta'minotchilar bitta guruhning hammasi bo'lsa — guruh nomi
  const ks = [...s], gk = supGroupOf(ks[0]), m = supMembers(gk);
  if (ks.length > 1 && m.length === ks.length && m.every(k => s.has(k))) return supGroupName(gk);
  return ks.length === 1 ? (labels['sup|' + ks[0]] || ks[0]) : `${ks.length} ta`;
}

function filters() {
  const F = {scope: st.cat, date_from: st.from, date_to: st.to, compare: st.compare,
             region_ids: [], cluster_ids: [], branch_ids: [], product_ids: [], brands: [], statuses: [], attrs: {},
             category_ids: [], owners: [], share_by: st.metric, cur: st.cur};
  for (const d in st.f) {
    const vals = [...st.f[d]];
    if (!vals.length) continue;
    if (NUM_DIMS[d]) F[NUM_DIMS[d]] = vals.map(Number);
    else if (d === 'brand') F.brands = vals;
    else if (d === 'status') F.statuses = vals;
    else if (d === 'owner') F.owners = vals;
    else if (d.startsWith('attr:')) F.attrs[d.slice(5)] = vals;
  }
  return F;
}
// k oy orqaga (kun oy oxiriga qisqartiriladi); toEnd — oyning oxirgi kuni
function minusMonths(s, k, toEnd) {
  const [y, m, d] = s.split('-').map(Number);
  const t = y * 12 + (m - 1) - k, ny = Math.floor(t / 12), nm = t % 12 + 1;
  const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return `${ny}-${String(nm).padStart(2, '0')}-${String(toEnd ? last : Math.min(d, last)).padStart(2, '0')}`;
}
const isMonthEnd = s => addDays(s, 1).slice(8) === '01';
function cmpRange() {
  if (st.compare === 'none') return null;
  const len = diffDays(st.from, st.to) + 1;
  if (st.compare === 'yoy') return [minusMonths(st.from, 12), minusMonths(st.to, 12)];
  if (st.compare === 'mom') {          // o'tgan oyning shu kunlari (API'dagi mom_period bilan bir xil)
    const end = isMonthEnd(st.to);
    let k = 1;
    while (minusMonths(st.to, k, end) >= st.from) k++;
    return [minusMonths(st.from, k), minusMonths(st.to, k, end)];
  }
  return [addDays(st.from, -len), addDays(st.from, -1)];
}

// ---------------------------------------------------------------- yuqori panel (A variant)
const PERIODS = [
  ['1', 'Kecha'], ['7', 'Oxirgi 7 kun'], ['14', 'Oxirgi 14 kun'], ['30', 'Oxirgi 30 kun'],
  ['week', 'Shu hafta'], ['lweek', "O'tgan hafta"], ['month', 'Shu oy'], ['lmonth', "O'tgan oy"], ['year', 'Shu yil']];
const PERIOD_NAME = Object.fromEntries(PERIODS);
const PERIOD_SHORT = {'1': 'Kecha', '7': '7 kun', '14': '14 kun', '30': '30 kun', week: 'Shu hafta',
                      lweek: "O'tgan hafta", month: 'Shu oy', lmonth: "O'tgan oy", year: 'Shu yil'};
const CMP_NAME = {mom: "O'tgan oy", prev: "Oldingi kunlar", yoy: "O'tgan yil", none: "Yo'q"};
const CMP_SHORT = {mom: "o'tgan oy", prev: 'oldingi kunlar', yoy: "o'tgan yil", none: ''};
// bugungi (Toshkent) savdo yuklangan bo'lsa — kun tugallanmagan: standart davrlar kechagacha (st.today — qo'shilgan)
const tashToday = () => new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 10);
const partialDay = () => (META && META.data_to && META.data_to === tashToday() ? META.data_to : null);
const fullTo = () => { const p = partialDay(); return p && !st.today && (!META.data_from || addDays(p, -1) >= META.data_from) ? addDays(p, -1) : META.data_to; };
// oy bo'yicha davr: preset «m:YYYY-MM» — 1-kundan oy oxirigacha (joriy oy — oxirgi ma'lumot kunigacha)
const monthLabel = k => (k && k.startsWith('m:') ? `${MONTHS[+k.slice(7, 9) - 1]} ${k.slice(2, 6)}` : null);
const monthEnd = ym => addDays((+ym.slice(5, 7) === 12 ? (+ym.slice(0, 4) + 1) + '-01' : ym.slice(0, 5) + String(+ym.slice(5, 7) + 1).padStart(2, '0')) + '-01', -1);
function presetRange(k, anchor) {
  const to = anchor || fullTo(), dow = (D(to).getUTCDay() + 6) % 7;          // Du = 0
  const clamp = s => (META.data_from && s < META.data_from ? META.data_from : s);
  if (k && k.startsWith('m:')) { const ym = k.slice(2), e = monthEnd(ym); return [clamp(ym + '-01'), e < to ? e : to]; }
  if (k === 'week') return [clamp(addDays(to, -dow)), to];
  if (k === 'lweek') { const mon = addDays(to, -dow - 7); return [clamp(mon), addDays(mon, 6)]; }
  if (k === 'month') return [clamp(to.slice(0, 8) + '01'), to];
  if (k === 'year') return [clamp(to.slice(0, 5) + '01-01'), to];
  if (k === 'lmonth') { const last = addDays(to.slice(0, 8) + '01', -1); return [last.slice(0, 8) + '01', last]; }
  return [clamp(addDays(to, -(+k - 1))), to];
}
const periodText = () => monthLabel(st.preset) || ((st.preset && PERIOD_NAME[st.preset]) ? PERIOD_NAME[st.preset]
  : (st.from === st.to ? dm(st.from) : `${dm(st.from)}–${dm(st.to)}`));
const LOC_DIMS = ['region', 'cluster', 'branch'];
const prodDims = () => [...attrDims(), ...(cat().extra_dims || []), 'brand', 'status'];
function renderHeader() {
  const nf = Object.values(st.f).filter(s => s.size).length;
  const c = cat();
  $('catBtn').innerHTML = `<span class="tn">${esc(c.name)}</span><span class="car">▾</span>`;
  updMeta();
  const per = monthLabel(st.preset) || (st.preset && PERIOD_SHORT[st.preset]) || periodText();
  $('perBtn').innerHTML = `${esc(per)}${st.compare === 'yoy' ? ' · o\'tgan yil' : ''} <span class="car">▾</span>`;
  $('filBtn').innerHTML = `Filtr${nf ? ` <span class="badge">${nf}</span>` : ''}`;
  const segKey = () => (st.metric === 'qty' ? 'qty' : st.cur === 'usd' ? 'usd' : 'amount');
  document.querySelectorAll('#metricSeg button').forEach(b => {
    b.setAttribute('aria-pressed', b.dataset.m === segKey());
    b.onclick = () => {
      if (segKey() === b.dataset.m) return;
      const m = b.dataset.m, oldCur = st.cur;
      if (m === 'qty') st.metric = 'qty'; else { st.metric = 'amount'; st.cur = m === 'usd' ? 'usd' : 'uzs'; }
      if (st.cur !== oldCur) { PL.data = null; if (typeof MX !== 'undefined') MX.bd = null; }
      resetView(); load();
    };
  });
  $('filBtn').classList.toggle('acc', nf > 0);
  const chips = [];
  for (const d of [...LOC_DIMS, ...prodDims(), 'supg', 'sup']) {
    const s = st.f[d]; if (!s || !s.size) continue;
    const val = d === 'sup' ? supChip(s) : s.size === 1 ? (labels[d + '|' + [...s][0]] || [...s][0]) : `${s.size} ta`;
    chips.push(s.size === 1
      ? `<button class="fchip" data-d="${d}" title="${esc(dimName(d))} — olib tashlash">${esc(val)} ✕</button>`
      : `<button class="fchip" data-d="${d}" title="Olib tashlash"><b>${esc(dimName(d))}:</b> ${esc(val)} ✕</button>`);
  }
  if (chips.length > 1) chips.push(`<button class="fchip clr" id="clrAll">Tozalash</button>`);
  $('fchips').innerHTML = chips.join('');
  $('fchips').hidden = !chips.length;
  $('fchips').querySelectorAll('.fchip[data-d]').forEach(b => b.onclick = () => { delete st.f[b.dataset.d]; resetView(); load(); });
  const ca = $('clrAll'); if (ca) ca.onclick = () => { st.f = {}; resetView(); load(); };
}
function updMeta() {
  if (!META) return;
  const c = VIEW === 'analytics' && st.cat ? cat() : null;
  const parts = c ? (c.kind === 'cat' ? [c.group, c.owner] : [`${c.n_cats} ta kategoriya`]) : [];
  if (META.data_to) parts.push(`ma'lumot ${dm(META.data_to)} gacha`);
  $('tmeta').textContent = parts.filter(Boolean).join(' · ');
}
function resetView() { st.showAll = false; TREE = null; for (const k of [...ROOTS.keys()]) if (k !== 'm') ROOTS.delete(k); }
function resetTree() { st.showAll = false; TREE = null; }   // faqat Qirqim (Tovarlar tugunlari saqlanadi)

// --- pastki oyna (umumiy)
function openSheetBox(title, bodyHtml, footHtml) {
  const host = $('sheetHost');
  host.innerHTML = `<div class="scrim" id="scrim"><div class="sheet" role="dialog" aria-modal="true" aria-labelledby="shT">
    <header><div class="t"><h3 id="shT">${title}</h3><button class="x" id="shX" aria-label="Yopish">✕</button></div></header>
    <div class="sbody">${bodyHtml}</div>${footHtml ? `<footer>${footHtml}</footer>` : ''}</div></div>`;
  host.querySelector('#scrim').onclick = e => { if (e.target.id === 'scrim') closeSheet(); };
  host.querySelector('#shX').onclick = closeSheet;
  syncBack();
  return host;
}
function closeSheet() { $('sheetHost').innerHTML = ''; syncBack(); }
const sheetOpen = () => !!$('sheetHost').firstChild;

function openCatSheet() {
  const row = (c, sub) => `<button class="optrow ${c.key === st.cat ? 'on' : ''}" data-k="${esc(c.key)}">
      <span class="ol"><span>${esc(c.name)}</span>${sub ? `<span class="os">${esc(sub)}</span>` : ''}</span>
      <span class="a num">${c.kind === 'cat' ? `${c.skus} SKU` : `${c.n_cats} kat.`}</span></button>`;
  const sc = META.scopes || [];
  const tops = sc.filter(c => c.kind === 'all' || c.kind === 'group'), owners = sc.filter(c => c.kind === 'owner');
  const groups = {};
  META.categories.forEach(c => (groups[c.group || '—'] = groups[c.group || '—'] || []).push(c));
  const secs = [
    {id: 'top', title: 'Umumiy', items: tops, sub: () => ''},
    {id: 'own', title: "Mas'ul bo'yicha", items: owners,
     sub: c => META.categories.filter(x => x.owner === c.name).map(x => x.name).join(', ')},
    ...Object.keys(groups).sort().map(g => ({id: 'g:' + g, title: g === '—' ? 'Kategoriyalar' : g, items: groups[g], sub: c => c.owner})),
  ].filter(x => x.items.length);
  const open = new Set();                       // sukut: hamma bo'lim yig'ilgan
  const body = () => secs.map(x => {
    const cur = x.items.find(c => c.key === st.cat), on = open.has(x.id);
    return `<div class="csec ${on ? 'open' : ''}">
      <button class="csec-h" data-s="${esc(x.id)}" aria-expanded="${on}"><span class="c">${on ? '▾' : '▸'}</span>
        <span class="t">${esc(x.title)}</span><span class="n">${cur ? `✓ ${esc(cur.name)} · ` : ''}${x.items.length} ta</span></button>
      ${on ? `<div class="optlist">${x.items.map(c => row(c, x.sub(c))).join('')}</div>` : ''}</div>`;
  }).join('');
  const host = openSheetBox('Kategoriya', body());
  const sb = host.querySelector('.sbody');
  const wire = () => {
    sb.querySelectorAll('.csec-h').forEach(b => b.onclick = () => {
      const id = b.dataset.s; open.has(id) ? open.delete(id) : open.add(id); sb.innerHTML = body(); wire(); });
    sb.querySelectorAll('.optrow').forEach(b => b.onclick = () => {
      const k = b.dataset.k; closeSheet();
      if (k === st.cat) return;
      NAV.length = 0; st.cat = k; st.f = {}; st.aExpand = {}; st.aOpen = null; st.rows = 'region'; st.cols = ''; resetView(); load(); syncBack();
    });
  };
  wire();
}

function openPeriodSheet() {
  let dPreset = st.preset, dFrom = st.from, dTo = st.to, dCmp = st.compare;
  let dYear = +(((dPreset || '').startsWith('m:') ? dPreset.slice(2, 6) : (META.data_to || st.to || '').slice(0, 4)) || new Date().getFullYear());
  const y0 = +(META.data_from || '').slice(0, 4) || dYear, y1 = +(META.data_to || '').slice(0, 4) || dYear;
  const monthsHtml = () => `<div class="lbl">Oy bo'yicha <span class="hint">— to'liq oy</span></div>
    <div class="mgrid">${MONTHS.map((n, i) => { const ym = `${dYear}-${String(i + 1).padStart(2, '0')}`, k = 'm:' + ym;
      const ok = META.data_from && META.data_to && monthEnd(ym) >= META.data_from && ym + '-01' <= META.data_to;
      const cur = META.data_to && META.data_to.slice(0, 7) === ym;
      return `<button class="opt2 sm ${dPreset === k ? 'on' : ''}" data-m="${k}" ${ok ? '' : 'disabled'}>${n}${cur ? '<i>joriy</i>' : ''}</button>`; }).join('')}</div>
    ${y0 < y1 ? `<div class="myr">${dYear > y0 ? `<button class="opt2 sm" data-y="${dYear - 1}">‹ ${dYear - 1}</button>` : '<span></span>'}<b>${dYear}</b>${dYear < y1 ? `<button class="opt2 sm" data-y="${dYear + 1}">${dYear + 1} ›</button>` : '<span></span>'}</div>` : ''}`;
  const body = () => `
    <div class="pgrid">${PERIODS.map(([k, t]) => `<button class="opt2 ${dPreset === k ? 'on' : ''} ${k === 'year' ? 'wide' : ''}" data-k="${k}">${t}</button>`).join('')}</div>
    ${monthsHtml()}
    <div class="lbl">Ixtiyoriy davr <span class="hint">(ma'lumot: ${dm(META.data_from)}–${dm(META.data_to)})</span></div>
    <div class="dates2"><input type="date" id="pF" value="${dFrom}" min="${META.data_from}" max="${META.data_to}" aria-label="Boshlanish">
      <span>—</span><input type="date" id="pT" value="${dTo}" min="${META.data_from}" max="${META.data_to}" aria-label="Tugash"></div>
    <div class="lbl">Solishtirish</div>
    <div class="pgrid">${Object.entries(CMP_NAME).map(([k, t]) => `<button class="opt2 cmp ${dCmp === k ? 'on' : ''}" data-c="${k}">${t}</button>`).join('')}</div>`;
  const host = openSheetBox('Davr', body(), `<button class="btn primary" id="pApply">Qo'llash</button>`);
  const wire = () => {
    const sb = host.querySelector('.sbody');
    sb.querySelectorAll('.opt2[data-k]').forEach(b => b.onclick = () => {
      const was = dPreset; dPreset = b.dataset.k; [dFrom, dTo] = presetRange(dPreset);
      if (dPreset === 'year' && dCmp !== 'none') dCmp = 'yoy';                 // yil — o'tgan yil bilan solishtiriladi
      else if (was === 'year' && dCmp === 'yoy') dCmp = 'mom';
      sb.innerHTML = body(); wire(); });
    sb.querySelectorAll('.opt2[data-c]').forEach(b => b.onclick = () => { dCmp = b.dataset.c; sb.innerHTML = body(); wire(); });
    sb.querySelectorAll('.opt2[data-m]').forEach(b => b.onclick = () => {
      dPreset = b.dataset.m; [dFrom, dTo] = presetRange(dPreset); if (dCmp === 'yoy' && st.preset === 'year') dCmp = 'mom';
      sb.innerHTML = body(); wire(); });
    sb.querySelectorAll('.opt2[data-y]').forEach(b => b.onclick = () => { dYear = +b.dataset.y; sb.innerHTML = body(); wire(); });
    sb.querySelector('#pF').onchange = e => { if (e.target.value) { dFrom = e.target.value; dPreset = ''; if (dFrom > dTo) dTo = dFrom; sb.innerHTML = body(); wire(); } };
    sb.querySelector('#pT').onchange = e => { if (e.target.value) { dTo = e.target.value; dPreset = ''; if (dTo < dFrom) dFrom = dTo; sb.innerHTML = body(); wire(); } };
  };
  wire();
  host.querySelector('#pApply').onclick = () => {
    st.preset = dPreset; st.from = dFrom; st.to = dTo; st.compare = dCmp; closeSheet(); resetView(); load();
  };
}

// Filtr qidiruvi: kirill → lotin, apostrof va registr farqi yo'q, h≈x, q≈k («қўқон» = «qo'qon» = «Qoʻqon»)
const CYR = {а:'a',б:'b',в:'v',г:'g',д:'d',е:'e',ё:'yo',ж:'j',з:'z',и:'i',й:'y',к:'k',л:'l',м:'m',н:'n',о:'o',п:'p',р:'r',
  с:'s',т:'t',у:'u',ф:'f',х:'x',ц:'ts',ч:'ch',ш:'sh',щ:'sh',ъ:'',ы:'i',ь:'',э:'e',ю:'yu',я:'ya',ў:'o',қ:'q',ғ:'g',ҳ:'h'};
const fold = v => String(v ?? '').toLowerCase().replace(/[а-яёўқғҳ]/g, c => CYR[c] ?? c)
  .replace(/[ʻʼ’‘'`]/g, '').replace(/h/g, 'x').replace(/q/g, 'k').replace(/\s+/g, ' ');
async function openFilterSheet() {
  const host = openSheetBox('Filtr', `<div class="empty">Yuklanmoqda…</div>`);
  const box = host.firstChild;                // kutish paytida yopilsa yoki boshqa oyna ochilsa — chizmaymiz
  let opts;
  try { opts = await api('options', filters()); }
  catch (e) { if (host.firstChild === box) { closeSheet(); showError(e); } return; }
  if (host.firstChild !== box) return;
  const draft = {}; for (const d in st.f) draft[d] = new Set(st.f[d]);
  if (draft.supg) {                            // guruh (Qirqimdan) → shu guruh ta'minotchilari
    draft.sup = draft.sup || new Set();
    for (const g of draft.supg) supMembers(g).forEach(k => draft.sup.add(k));
    delete draft.supg;
  }
  const open = new Set();                     // sukut: barcha bo'limlar yig'ilgan
  const sgOpen = new Set();                   // ta'minotchi daraxtida ochiq guruhlar
  for (const d in opts) opts[d].forEach(o => remember(d, o.key, o.label));
  for (const d in draft) for (const k of draft[d]) if (opts[d] && !opts[d].some(o => o.key === k)) opts[d].push({key: k, label: labels[d + '|' + k] || k, amount: 0});
  let q = '';
  const dimBlock = d => {
    const list = (opts[d] || []).filter(o => !q || fold(o.label).includes(q));
    const sel = draft[d] || new Set();
    if (q && !list.length) return '';
    const isOpen = q ? true : open.has(d);
    return `<div class="fgrp">
      <button class="fgrp-h" data-d="${d}"><span>${esc(dimName(d))}</span><span class="s">${sel.size ? `${sel.size} tanlangan · ` : ''}${(opts[d] || []).length} ta ${isOpen ? '▾' : '▸'}</span></button>
      ${isOpen ? `<div class="opts">${list.slice(0, 200).map(o => `<label class="opt ${o.amount ? '' : 'zero'}">
        <input type="checkbox" data-d="${d}" data-k="${esc(o.key)}" ${sel.has(o.key) ? 'checked' : ''}><span>${esc(o.label)}</span><span class="a num">${money(o.amount)}</span></label>`).join('')}
        ${list.length > 200 ? `<div class="hint" style="padding:6px 16px">Yana ${list.length - 200} ta — qidiruvdan foydalaning</div>` : ''}</div>` : ''}
    </div>`;
  };
  // Ta'minotchi: guruh → ichida alohida. Guruhni belgilash — uning barcha ta'minotchilari
  const supBlock = () => {
    const so = opts.sup || [];
    if (!so.length || (so.length === 1 && so[0].key === '-1')) return '';
    const sel = draft.sup || new Set(), gam = new Map((opts.supg || []).map(o => [o.key, o.amount]));
    const G = new Map();
    for (const o of so) { const gk = supGroupOf(o.key); if (!G.has(gk)) G.set(gk, []); G.get(gk).push(o); }
    const groups = [...G.entries()].map(([gk, list]) => ({gk, name: supGroupName(gk), list, amount: gam.get(gk) ?? list.reduce((a, o) => a + o.amount, 0)}))
      .filter(g => !q || fold(g.name).includes(q) || g.list.some(o => fold(o.label).includes(q)))
      .sort((a, b) => (a.gk === '-1') - (b.gk === '-1') || b.amount - a.amount);
    if (q && !groups.length) return '';
    const isOpen = q ? true : open.has('sup');
    const nsel = new Set([...sel].map(supGroupOf)).size;
    return `<div class="fgrp">
      <button class="fgrp-h" data-d="sup"><span>Ta'minotchi</span><span class="s">${sel.size ? `${nsel} guruh · ${sel.size} tanlangan · ` : ''}${groups.length} guruh ${isOpen ? '▾' : '▸'}</span></button>
      ${isOpen ? `<div class="opts">${groups.map(g => {
        const m = supMembers(g.gk), n = m.filter(k => sel.has(k)).length, all = n && n === m.length, go = q || sgOpen.has(g.gk);
        const rows = go ? g.list.filter(o => !q || fold(o.label).includes(q) || fold(g.name).includes(q)).map(o => `<label class="opt fsub ${o.amount ? '' : 'zero'}">
          <input type="checkbox" data-d="sup" data-k="${esc(o.key)}" ${sel.has(o.key) ? 'checked' : ''}><span>${esc(o.label)}</span><span class="a num">${money(o.amount)}</span></label>`).join('') : '';
        return `<label class="opt fsg"><input type="checkbox" data-sg="${esc(g.gk)}" ${all ? 'checked' : ''} ${n && !all ? 'data-half="1"' : ''}>
          <span><b>${esc(g.name)}</b></span>${g.gk !== '-1' && m.length > 1 ? `<button class="fsgx" data-sgo="${esc(g.gk)}">${go ? '▾' : '▸'} ${m.length}</button>` : ''}
          <span class="a num">${money(g.amount)}</span></label>${rows}`;
      }).join('')}</div>` : ''}
    </div>`;
  };
  // ro'yxat qismi alohida chiziladi: qidiruv maydoni qayta yaratilmaydi, oyna balandligi o'zgarmaydi — sakramaydi
  const listHtml = () => {
    const loc = LOC_DIMS.map(dimBlock).join(''), prod = prodDims().map(dimBlock).join(''), sup = supBlock();
    return `${loc ? `<div class="fsec">📍 Joy</div>${loc}` : ''}${prod ? `<div class="fsec">📦 Tovar</div>${prod}` : ''}
      ${sup ? `<div class="fsec">🏭 Ta'minotchi</div>${sup}` : ''}
      ${!loc && !prod && !sup ? `<div class="empty">Hech narsa topilmadi</div>` : ''}`;
  };
  const sb = host.querySelector('.sbody');
  sb.innerHTML = `<input type="search" id="fQ" class="fq" placeholder="Qidirish: hudud, filial, brend, qiymat…" autocomplete="off">
    <div id="fList" class="flist">${listHtml()}</div>`;
  host.querySelector('.sheet').classList.add('tall');
  host.querySelector('.sheet').insertAdjacentHTML('beforeend',
    `<footer><button class="btn" id="fClr">Tozalash</button><button class="btn primary" id="fApply">Ko'rsatish</button></footer>`);
  const fl = sb.querySelector('#fList');
  const redraw = () => { fl.innerHTML = listHtml(); wireList(); };
  const wireList = () => {
    fl.querySelectorAll('.fgrp-h').forEach(b => b.onclick = () => { const d = b.dataset.d; open.has(d) ? open.delete(d) : open.add(d); redraw(); });
    fl.querySelectorAll('input[data-half]').forEach(i => { i.indeterminate = true; });
    fl.querySelectorAll('[data-sgo]').forEach(b => b.onclick = e => {
      e.preventDefault(); e.stopPropagation(); const g = b.dataset.sgo; sgOpen.has(g) ? sgOpen.delete(g) : sgOpen.add(g); redraw();
    });
    fl.querySelectorAll('input[data-sg]').forEach(i => i.onchange = () => {
      draft.sup = draft.sup || new Set();
      supMembers(i.dataset.sg).forEach(k => (i.checked ? draft.sup.add(k) : draft.sup.delete(k)));
      redraw();
    });
    fl.querySelectorAll('input[type=checkbox][data-d]').forEach(i => i.onchange = () => {
      const d = i.dataset.d, k = i.dataset.k; draft[d] = draft[d] || new Set();
      i.checked ? draft[d].add(k) : draft[d].delete(k);
      if (d === 'sup') return redraw();
      const h = i.closest('.fgrp').querySelector('.fgrp-h .s');
      h.textContent = `${draft[d].size ? `${draft[d].size} tanlangan · ` : ''}${(opts[d] || []).length} ta ▾`;
    });
  };
  let qt = null;
  sb.querySelector('#fQ').oninput = e => {
    clearTimeout(qt);
    qt = setTimeout(() => { q = fold(e.target.value.trim()); redraw(); sb.scrollTop = 0; }, 150);   // har harfda emas
  };
  wireList();
  host.querySelector('#fClr').onclick = () => { for (const d in draft) draft[d].clear(); redraw(); };
  host.querySelector('#fApply').onclick = () => {
    st.f = {}; for (const d in draft) if (draft[d].size) st.f[d] = new Set(draft[d]);
    closeSheet(); resetView(); load();
  };
}

// ---------------------------------------------------------------- KPI
function companyCard(s) {
  const comp = s.company || {}, C = s.current, Pv = s.previous;
  const locs = ['region', 'cluster', 'branch'].filter(d => st.f[d] && st.f[d].size);
  const one = locs.length === 1 && st.f[locs[0]].size === 1 ? locs[0] : null;
  const place = !locs.length ? 'Set' : one ? (labels[one + '|' + [...st.f[one]][0]] || 'Tanlangan joy') : 'Tanlangan joylar';
  const title = `${esc(place)} jami savdosidagi ulush («К»siz)`;
  const cs = compShare(C, Pv, comp);
  const unit = MQ() ? v => `${nf0.format(v)} dona` : money;
  const days = s.days ? s.days.c : 0, cd = comp.c_days || 0, miss = Math.max(0, days - cd);
  return `<div class="kpi wide comp">
    <span class="l">${title}</span>
    <div class="cv"><div><span class="v">${pct(cs.s)}</span> ${Pv && cs.pp != null ? pill(cs.pp, true) : ''}
        <div class="p">${MQ() ? 'donada' : 'savdoda'}: ${unit(MQ() ? C.qty : C.amount)} / ${unit(cs.den)}</div></div>
      <div style="text-align:right"><span class="l">front marjada</span>
        <div class="v" style="font-size:17px">${pct(cs.g)} ${Pv && cs.gpp != null ? pill(cs.gpp, true) : ''}</div></div></div>
    <div class="cbar"><i style="width:${Math.min(100, cs.s || 0)}%"></i></div>
    ${miss ? `<span class="hint">⚠ ${days} kundan ${miss} kunida set jami yuklanmagan — o'sha kunlarda jami = bizning savdo deb olindi.</span>` : ''}
  </div>`;
}
let SUM = null;
function heroSpark() {
  if (!DAILY || DAILY.series.length < 2) return '';
  const s = DAILY.series, n = s.length, W = 330, H = 46;
  const cur = s.map(p => p.amount || 0), prev = cmpRange() ? s.map(p => p.prev_amount || 0) : null;
  const max = Math.max(...cur, ...(prev || []), 1);
  const pts = a => a.map((v, i) => `${(i / (n - 1) * W).toFixed(1)},${(H - 3 - (H - 8) * v / max).toFixed(1)}`).join(' ');
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
    ${prev ? `<polyline fill="none" stroke="var(--prev)" stroke-width="2" vector-effect="non-scaling-stroke" points="${pts(prev)}"/>` : ''}
    <polyline fill="none" stroke="var(--accent)" stroke-width="2.5" vector-effect="non-scaling-stroke" points="${pts(cur)}"/></svg>`;
}
function renderTodayBar() {
  const bar = $('todayBar'), p = partialDay();
  if (!p || st.from > p || addDays(st.to, 1) < p) { bar.hidden = true; return; }
  const inc = st.to === p;
  bar.hidden = false;
  bar.className = 'todaybar' + (inc ? ' on' : '');
  bar.innerHTML = inc
    ? `<span>⚠ Bugun (${dm(p)}) qo'shilgan — kun tugamagan, solishtirish noaniq</span><button id="tdBtn">Olib tashlash</button>`
    : `<span>⏳ Bugun (${dm(p)}) hozircha <b id="tdAmt">…</b> — kun tugamagan, hisobga kirmagan</span><button id="tdBtn">+ Qo'shish</button>`;
  $('tdBtn').onclick = () => {
    st.today = !inc;
    if (st.preset) [st.from, st.to] = presetRange(st.preset);
    else st.to = inc ? addDays(p, -1) : p;
    if (st.from > st.to) st.from = st.to;
    resetView(); load();
  };
  if (!inc) api('summary', {...filters(), date_from: p, date_to: p, compare: 'none'})
    .then(r => { const el = $('tdAmt'); if (el) el.textContent = st.metric === 'qty' ? nf0.format(r.current.qty) + ' dona' : money(r.current.amount); })
    .catch(() => { const el = $('tdAmt'); if (el) el.textContent = '—'; });
}
function renderKpis(s) {
  SUM = s;
  const C = s.current, Pv = s.previous, d = s.delta || {}, cw = CMP_SHORT[st.compare];
  $('cmpHint').textContent = s.compare_period
    ? `${dm(st.from)}–${dm(st.to)} · solishtirish: ${cw} ${dm(s.compare_period.from)}–${dm(s.compare_period.to)}`
    : `${dm(st.from)}–${dm(st.to)}`;
  renderTodayBar();
  const neg = v => (v < 0 ? ' neg' : '');
  const incPct = C.amount ? C.income / C.amount * 100 : null;
  const pincPct = Pv && Pv.amount ? Pv.income / Pv.amount * 100 : null;
  // A varianti (2026-12-27): Savdo (+ dona, o'rtacha narx, qamrov) va Marja (gross, front, qo'shimcha) — 2 ta karta
  const ch = (v, pp) => (v == null || !isFinite(v) ? '' : `<em class="${v > 0 ? 'up' : v < 0 ? 'dn' : ''}">${v > 0 ? '▲' : v < 0 ? '▼' : '•'}${nf1.format(Math.abs(v))}${pp ? ' pp' : '%'}</em>`);
  const cell = (l, v, sub, cls = '') => `<div><span>${l}</span><b class="${cls}">${v}</b>${sub || ''}</div>`;
  const mcell = (l, v, pc, ppd, dd, cls) => cell(l, v, `<i>${pct(pc)}${Pv ? ' · ' + ch(ppd, true) : ''}</i>${Pv ? `<i>${ch(dd)}</i>` : ''}`, cls);
  $('kpis').innerHTML = `
    <div class="kpi wide hero"><div class="top2"><span class="l">Savdo</span>
      ${Pv ? `<span>${pill(d.amount)} <span class="hint">${cw}: ${money(Pv.amount)}</span></span>` : ''}</div>
      <span class="v">${money(C.amount)}</span>
      <div class="k3">${cell('Dona', nf0.format(C.qty), `<i>${Pv ? ch(d.qty) : ''}${C.bonus_qty ? `${Pv ? ' · ' : ''}bonus ${nf0.format(C.bonus_qty)}` : ''}</i>`)}
        ${cell("O'rtacha narx", C.avg_price ? money(C.avg_price) : '—', `<i>${Pv ? ch(d.avg_price) : 'bonussiz'}</i>`)}
        ${cell('SKU · filial', `${nf0.format(C.skus)} · ${nf0.format(C.branches)}`, Pv ? `<i>${cw} ${nf0.format(Pv.skus)} · ${nf0.format(Pv.branches)}</i>` : '')}</div></div>
    <div class="kpi wide kmarg"><span class="l">Marja</span>
      <div class="k3">${mcell('Gross', money(C.margin), C.margin_pct, d.margin_pct_pp, d.margin, neg(C.margin).trim())}
        ${mcell('Front', money(C.gross), C.gross_pct, d.gross_pct_pp, d.gross, neg(C.gross).trim())}
        ${mcell("Qo'shimcha", money(C.income), incPct, incPct != null && pincPct != null ? incPct - pincPct : null, d.income, '')}</div></div>
    ${companyCard(s)}`;
}

// --- Umumiy: kategoriyalar (bir nechta kategoriya) yoki brendlar (bitta kategoriya) ro'yxati
let LIST_ALL = false;
const G_OPEN = new Set();          // ochiq guruhlar (KBT/MBT) — seans davomida saqlanadi
const KPI_KEYS = ['amount', 'qty', 'bonus_qty', 'gross', 'income', 'margin', 'cov_amount', 'cov_qty', 'cov_gross'];
function sumK(list) {
  const o = Object.fromEntries(KPI_KEYS.map(k => [k, 0]));
  list.forEach(k => KPI_KEYS.forEach(f => { o[f] += (k && k[f]) || 0; }));
  o.margin_pct = o.amount ? o.margin / o.amount * 100 : null;
  o.gross_pct = o.amount ? o.gross / o.amount * 100 : null;
  return o;
}
const rel = (a, b) => (b ? (a - b) / Math.abs(b) * 100 : null);
function listCard(i, o) {
  // o: {cls, ctl, grpShare, grpPP, sel}
  const C = i.current, hasCmp = !!cmpRange();
  const cs = SUM ? compShare(C, i.previous, SUM.company, SUM.current, SUM.previous) : null;
  return `<button class="li can ${o.cls || ''}" ${o.attr || ''}>
    <span class="r1"><span class="n">${o.ctl || ''}${esc(i.label)}${o.tag ? `<span class="tag">${o.tag}</span>` : ''}${o.sel ? ' ✓' : ''}</span><span class="v">${mnum(C)}</span></span>
    ${o.bar != null ? `<span class="bar"><i style="width:${o.bar}%"></i></span>` : ''}
    <span class="m">${o.grpShare != null ? `<span>guruhda <b>${pct(o.grpShare)}</b>${hasCmp ? ' ' + ppTxt(o.grpPP) : ''}</span>` : ''}
      <span>${o.grpShare != null ? 'jamida' : 'ulush'} <b>${pct(i.share)}</b>${hasCmp ? ' ' + ppTxt(i.share_pp) : ''}</span>${hasCmp ? dTxt(mdelta(i.delta)) : ''}
      ${cs && cs.s != null ? `<span class="setsh">set jamida <b>${pct(cs.s)}</b>${hasCmp && cs.pp != null ? ' ' + ppPlain(cs.pp) : ''}</span>` : ''}</span>
    <span class="m"><span>gross <b class="${C.margin < 0 ? 'neg' : ''}">${money(C.margin)}</b> · ${pct(C.margin_pct)}</span>
      <span>front <b class="${C.gross < 0 ? 'neg' : ''}">${money(C.gross)}</b> · ${pct(C.gross_pct)}</span><span>${qtyOrAmt(C)}</span></span>${o.stock || ''}</button>`;
}
function goCategory(c) {
  NAV.push({cat: st.cat, f: Object.fromEntries(Object.entries(st.f).map(([d, v]) => [d, new Set(v)])), y: window.scrollY});
  st.cat = c.key; st.f = {}; st.aExpand = {}; st.aOpen = null; st.rows = 'region'; st.cols = ''; LIST_ALL = false;
  resetView(); load(); window.scrollTo(0, 0); syncBack();
}
function renderCatList() {
  if (!LIST) return;
  const multi = isMulti(), host = $('catList');
  const items = LIST.rows.slice().sort((x, y) => mval(y.current) - mval(x.current));
  $('listH').textContent = multi ? 'Kategoriyalar' : 'Brendlar';
  if (!items.length) { host.innerHTML = `<div class="empty">Savdo yo'q</div>`; $('listHint').textContent = ''; return; }
  items.forEach(i => remember(LIST.dim, i.key, i.label));
  const hasCmp = !!cmpRange();
  if (!multi) {                                     // bitta kategoriya — brendlar (bosilsa filtr)
    const sel = st.f.brand || new Set();
    $('listHint').textContent = "bosing — filtrga qo'shiladi";
    const shown = LIST_ALL ? items : items.slice(0, 8);
    const max = Math.max(...items.map(i => i.share || 0), 1);
    host.innerHTML = shown.map(i => listCard(i, {cls: sel.has(i.key) ? 'op' : '', attr: `data-k="${esc(i.key)}"`, sel: sel.has(i.key),
                                                 bar: (i.share || 0) / max * 100, stock: stockLine(STK.list && STK.list[i.key])})).join('')
      + (items.length > 8 ? `<button class="more" id="listMore">${LIST_ALL ? 'Qisqartirish' : `Hammasi (${items.length} ta)`}</button>` : '');
    host.querySelectorAll('.li[data-k]').forEach(el => el.onclick = () => {
      const k = el.dataset.k, set = new Set(st.f.brand || []); set.has(k) ? set.delete(k) : set.add(k);
      if (set.size) st.f.brand = set; else delete st.f.brand;
      resetView(); load();
    });
    const m = $('listMore'); if (m) m.onclick = () => { LIST_ALL = !LIST_ALL; renderCatList(); };
    return;
  }
  // bir nechta kategoriya — KBT / MBT guruhlariga yig'ilgan
  const grpOf = k => { const c = META.categories.find(c => String(c.id) === String(k)); return (c && c.group) || 'Boshqa'; };
  const groups = {};
  items.forEach(i => (groups[grpOf(i.key)] = groups[grpOf(i.key)] || []).push(i));
  const names = Object.keys(groups).sort((a, b) => sumK(groups[b].map(i => i.current)).amount - sumK(groups[a].map(i => i.current)).amount);
  if (names.length === 1) G_OPEN.add(names[0]);
  const totCur = mval(sumK(items.map(i => i.current))), totPrev = hasCmp ? mval(sumK(items.map(i => i.previous))) : 0;
  $('listHint').textContent = 'guruhni bosing — ochiladi';
  const out = [];
  for (const g of names) {
    const rows = groups[g], cur = sumK(rows.map(i => i.current)), prev = hasCmp ? sumK(rows.map(i => i.previous)) : null;
    const gs = totCur ? mval(cur) / totCur * 100 : null, gps = hasCmp && totPrev ? mval(prev) / totPrev * 100 : null;
    const gi = {label: g, current: cur, previous: prev, share: gs, share_pp: gs != null && gps != null ? gs - gps : null,
                delta: hasCmp ? {amount: rel(cur.amount, prev.amount), qty: rel(cur.qty, prev.qty)} : {}};
    const op = G_OPEN.has(g);
    out.push(listCard(gi, {cls: `grp ${op ? 'op' : ''}`, attr: `data-g="${esc(g)}" aria-expanded="${op}"`,
                           ctl: `<span class="c">${op ? '▾' : '▸'}</span>`, tag: `${rows.length} kategoriya`, bar: gs || 0}));
    if (!op) continue;
    const gCur = mval(cur), gPrev = prev ? mval(prev) : 0, gmax = Math.max(...rows.map(i => mval(i.current)), 1);
    for (const i of rows) {
      const s1 = gCur ? mval(i.current) / gCur * 100 : null, s0 = hasCmp && gPrev && i.previous ? mval(i.previous) / gPrev * 100 : null;
      out.push(listCard(i, {cls: 'sub', attr: `data-k="${esc(i.key)}"`, grpShare: s1, grpPP: s1 != null && s0 != null ? s1 - s0 : null,
                            bar: mval(i.current) / gmax * 100, stock: stockLine(STK.list && STK.list[i.key])}));
    }
  }
  host.innerHTML = out.join('');
  host.querySelectorAll('.li[data-g]').forEach(el => el.onclick = () => {
    const g = el.dataset.g; G_OPEN.has(g) ? G_OPEN.delete(g) : G_OPEN.add(g); renderCatList(); });
  host.querySelectorAll('.li[data-k]').forEach(el => el.onclick = () => {
    const c = META.categories.find(c => String(c.id) === String(el.dataset.k)); if (c) goCategory(c); });
}
// ---------------------------------------------------------------- kunlik grafik
let DAILY = null;
function niceStep(raw) { if (raw <= 0) return 1; const p = Math.pow(10, Math.floor(Math.log10(raw))); const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p; }
function renderChart() {
  // kunlik ustunlar (+ taqqoslanadigan davrning shu kuni — chiziqcha) va davr boshidan yig'ilib boruvchi ikki chiziq;
  // bosilsa — shu kun va taqqoslanadigan kun, davr boshidan jami bilan (2026-12-25)
  if (!DAILY) return;
  const m = st.chartMetric, series = DAILY.series, n = series.length, c = cmpRange();
  const cur = series.map(p => p[m] || 0);
  const pk = 'prev_' + (m === 'amount' ? 'amount' : m === 'margin' ? 'margin' : 'qty');
  const prev = c ? series.map(p => p[pk] || 0) : null;
  const cum = a => { let t = 0; return a.map(v => (t += v)); };
  const cc = cum(cur), pc = prev ? cum(prev) : null;
  const pname = c ? CMP_SHORT[st.compare].replace(/^./, x => x.toUpperCase()) : '';
  $('legend').innerHTML = `<span><i style="background:var(--accent)"></i>Joriy, yig'ilib</span>`
    + (c ? `<span><i style="background:var(--prev)"></i>${pname}, yig'ilib</span>` : '')
    + `<span><i style="background:var(--accent);opacity:.3;height:8px"></i>kunlik</span>`
    + (c ? `<span><i style="background:var(--muted);height:3px"></i>${pname.toLowerCase()} kunlik</span>` : '');
  const host = $('chart');
  if (n < 2) { host.innerHTML = `<div class="empty">Bir kunlik davr uchun dinamika chizilmaydi — 7 kun yoki ko'proq tanlang.</div>`; return; }
  const W = Math.max(280, host.clientWidth || 340), H = 200, L = 58, R = 10, T = 18, Bm = 24;
  const all = cur.concat(prev || []);
  let lo = Math.min(0, ...all), hi = Math.max(...all, 1);
  const step = niceStep((hi - lo) / 4); lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
  const bw = (W - L - R) / n;
  const x = i => L + bw * (i + 0.5);
  const y = v => T + (H - T - Bm) * (1 - (v - lo) / (hi - lo));
  const y0 = y(0);
  // yig'indi chiziqlari — o'z masshtabida: 0 — kunlik nol chizig'ida, eng kattasi — tepada
  const cmax = Math.max(...cc.map(Math.abs), ...(pc || []).map(Math.abs), 1);
  const yc = v => Math.min(H - Bm, y0 - v / cmax * (y0 - T));
  const fmtAx = v => m === 'qty' ? nf0.format(v) : (Math.abs(hi) >= 1e9 ? nf1.format(v / 1e9) + ' mlrd' : nf0.format(v / 1e6) + ' mln');
  let g = '';
  for (let v = lo; v <= hi + step / 2; v += step) {
    g += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)" stroke-width="1" ${Math.abs(v) < 1e-9 ? '' : 'stroke-dasharray="2 3"'}/>`;
    g += `<text x="${L - 6}" y="${y(v) + 4}" text-anchor="end" font-size="10" fill="var(--muted)">${fmtAx(v)}</text>`;
  }
  const every = Math.ceil(n / 7);
  for (let i = 0; i < n; i += every) g += `<text x="${x(i)}" y="${H - 6}" text-anchor="middle" font-size="10" fill="var(--muted)">${dm(series[i].date)}</text>`;
  const pt = n > 2 && partialDay() && series[n - 1].date === partialDay();      // oxirgi kun — bugun, tugallanmagan
  const w = Math.max(2, bw * 0.62);
  let bars = '';
  for (let i = 0; i < n; i++) {
    const yy = y(cur[i]), top = Math.min(yy, y0), h = Math.max(1, Math.abs(yy - y0));
    bars += `<rect class="db" data-i="${i}" x="${(x(i) - w / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="1.5"
      fill="var(--accent)" fill-opacity="${pt && i === n - 1 ? '.12' : '.24'}"${pt && i === n - 1 ? ' stroke="var(--accent)" stroke-opacity=".5" stroke-dasharray="2 2"' : ''}/>`;
    if (prev) bars += `<line x1="${(x(i) - w / 2).toFixed(1)}" x2="${(x(i) + w / 2).toFixed(1)}" y1="${y(prev[i]).toFixed(1)}" y2="${y(prev[i]).toFixed(1)}" stroke="var(--muted)" stroke-width="2" stroke-linecap="round"/>`;
  }
  const path = (arr, f) => arr.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${f(v).toFixed(1)}`).join('');
  const sm = v => m === 'qty' ? nf0.format(v) : money(v);
  const lab = (v, yy, cls, below) => `<text x="${W - R}" y="${(below ? yy + 13 : yy - 6).toFixed(1)}" text-anchor="end" font-size="11" ${cls}>${sm(v)}</text>`;
  const cy = yc(cc[n - 1]), py = pc ? yc(pc[n - 1]) : null, below = py != null && py < cy;   // yorliqlar bir-birining ustiga tushmasin
  host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Kunlik dinamika">
    ${g}${bars}
    ${pc ? `<path d="${path(pc, yc)}" fill="none" stroke="var(--prev)" stroke-width="2.2" stroke-linejoin="round"/>` : ''}
    <path d="${path(cc, yc)}" fill="none" stroke="var(--accent)" stroke-width="2.6" stroke-linejoin="round"/>
    <circle cx="${x(n - 1)}" cy="${cy}" r="3.5" fill="var(--accent)" stroke="var(--card)" stroke-width="2"/>
    ${lab(cc[n - 1], cy, 'font-weight="700" fill="var(--accent)"', below)}
    ${pc ? lab(pc[n - 1], py, 'fill="var(--muted)"', !below) : ''}
    <g id="hov" visibility="hidden"><rect id="hb" y="${T - 4}" height="${H - Bm - T + 4}" fill="var(--accent)" fill-opacity=".08" rx="2"/>
      <circle id="hc" r="4" fill="var(--accent)" stroke="var(--card)" stroke-width="2"/>
      ${pc ? '<circle id="hp" r="4" fill="var(--prev)" stroke="var(--card)" stroke-width="2"/>' : ''}</g>
    <rect x="${L}" y="0" width="${W - L - R}" height="${H}" fill="transparent" id="hit"/>
  </svg><div class="tip dtip" hidden id="tip"></div>`;
  const svg = host.querySelector('svg'), tip = host.querySelector('#tip'), hov = svg.querySelector('#hov');
  const fmtV = v => m === 'qty' ? nf0.format(v) + ' dona' : money(v);
  const pct = (a, b) => (b ? (() => { const d = (a / b - 1) * 100; return ` <span class="${d >= 0 ? 'up' : 'dn'}">(${d >= 0 ? '+' : ''}${nf0.format(d)}%)</span>`; })() : '');
  const mname = {amount: 'savdo', margin: 'gross', qty: 'dona'}[m] || '';
  const move = ev => {
    const rect = svg.getBoundingClientRect(); const px = (ev.clientX - rect.left) * W / rect.width;
    const i = Math.max(0, Math.min(n - 1, Math.floor((px - L) / bw)));
    hov.setAttribute('visibility', 'visible');
    const hb = svg.querySelector('#hb'); hb.setAttribute('x', x(i) - bw / 2); hb.setAttribute('width', bw);
    svg.querySelector('#hc').setAttribute('cx', x(i)); svg.querySelector('#hc').setAttribute('cy', yc(cc[i]));
    if (pc) { svg.querySelector('#hp').setAttribute('cx', x(i)); svg.querySelector('#hp').setAttribute('cy', yc(pc[i])); }
    tip.hidden = false;
    tip.innerHTML = `<b>${dm(series[i].date)}</b> · ${mname}${pt && i === n - 1 ? ' <i>(kun tugamagan)</i>' : ''}<br>Bu kun: <b>${fmtV(cur[i])}</b>`
      + (prev ? `<br>${pname} ${dm(series[i].prev_date)}: ${fmtV(prev[i])}${pct(cur[i], prev[i])}` : '')
      + `<br><span class="o">Davr boshidan:</span> <b>${fmtV(cc[i])}</b>` + (pc ? ` · ${pname.toLowerCase()} ${fmtV(pc[i])}${pct(cc[i], pc[i])}` : '');
    tip.style.left = Math.max(110, Math.min(rect.width - 110, x(i) / W * rect.width)) + 'px';
  };
  const hit = svg.querySelector('#hit');
  hit.addEventListener('pointermove', move); hit.addEventListener('pointerdown', move);
  hit.addEventListener('pointerleave', () => { hov.setAttribute('visibility', 'hidden'); tip.hidden = true; });
}

// ---------------------------------------------------------------- qirqim: daraxt va kesma
let BD = null;          // kesma rejimi uchun
let TREE = null;        // daraxt ildizi (Jami)
let FOCUS = null;       // ulush kartasi ko'rsatadigan tugun
const OPEN = new Set(); // qirqim daraxtining ochiq tugunlari (qayta yuklanganda saqlanadi)
const SLOTS = 8, CHILD_LIMIT = 15;
function dimOptions(sel, includeNone) {
  const dims = [...LOC_PATH, ...(cat().extra_dims || []), ...attrDims(), 'brand', 'status', 'sku', ...(supItems().length ? ['supg', 'sup'] : [])];
  return (includeNone ? `<option value="">—</option>` : '') + dims.map(d => `<option value="${d}" ${d === sel ? 'selected' : ''}>${esc(dimName(d))}</option>`).join('');
}
// Umumiy daraxt yadrosi: qirqim (m), xususiyat qiymatlari (a:…) va TOP-10 SKU (s:…) uchun bir xil
const psig = path => path.map(p => `${p.dim}=${p.key}`).join('/');
const nsig = n => n.root + '|' + psig(n.path);
// s tuguni n ning o'zi yoki uning ichidami ("brand=LG" ≠ "brand=LG2")
const isUnder = (s, n) => s === n || (n.endsWith('|') ? s.startsWith(n) : s.startsWith(n + '/'));
const ROOTS = new Map();           // root id -> ildiz tugun
const ORDERS = {drill: () => drillPath(), prod: () => prodPath(), loc: () => LOC_PATH, sup: () => SUP_PATH};
function childDimFor(path, order = 'drill') {
  // yo'lda bor yoki filtrda bitta qiymat tanlangan daraja o'tkaziladi
  const used = new Set(path.map(p => p.dim));
  for (const d of ORDERS[order]()) {
    if (used.has(d)) continue;
    if (st.f[d] && st.f[d].size === 1) continue;
    return d;
  }
  return null;
}
function pathFilters(path) {
  const F = filters();
  for (const p of path) {
    if (NUM_DIMS[p.dim]) F[NUM_DIMS[p.dim]] = [Number(p.key)];
    else if (p.dim === 'brand') F.brands = [p.key];
    else if (p.dim === 'status') F.statuses = [p.key];
    else if (p.dim === 'owner') F.owners = [p.key];
    else if (p.dim.startsWith('attr:')) F.attrs = {...F.attrs, [p.dim.slice(5)]: [p.key]};
  }
  return F;
}
const apiSort = () => (st.sort === 'delta' ? st.metric : st.sort === 'amount' && MQ() ? 'qty' : st.sort);
function sortRows(rows) {
  if (st.sort === 'delta') rows.sort((a, b) => (mdelta(b.delta) ?? -1e9) - (mdelta(a.delta) ?? -1e9));
  return rows;
}
function newRoot(rid, order, path, extra = {}) {
  const last = path[path.length - 1];
  const node = {root: rid, order, path, dim: last ? last.dim : null, key: last ? last.key : null, depth: path.length,
                childDim: childDimFor(path, order), children: null, open: false, showAll: false, ...extra};
  ROOTS.set(rid, node);
  return node;
}
async function fetchChildren(node) {
  const res = await api('breakdown', {...pathFilters(node.path), rows: node.childDim, sort: apiSort(), desc: st.sort !== 'name', limit: 500});
  node.total = res.total; node.total_rows = res.total_rows; node.raw = sortRows(res.rows); node.company = res.company_total;
  node.children = node.raw.map(r => {
    remember(node.childDim, r.key, r.label);
    const path = [...node.path, {dim: node.childDim, key: r.key}];
    return {root: node.root, order: node.order, path, dim: node.childDim, key: r.key, label: r.label, sub: r.sub, row: r,
            depth: node.depth + 1, childDim: childDimFor(path, node.order), children: null, open: false, showAll: false};
  });
  stockForNode(node);                        // «📦 qoldiq» qatori — fonda keladi
  return res;
}
async function buildTree(cur = () => true) {
  // ilova ochilganda hammasi yig'ilgan; foydalanuvchi ochgan bo'lsa (shu seansda) ochiq qoladi.
  // Daraxt avval alohida quriladi; eskirgan so'rov (cur() = false) TREE'ni almashtirmaydi.
  const root = newRoot('m', st.treeBy === 'sup' ? 'sup' : 'drill', [], {label: 'Jami', depth: 0, open: false});
  root.open = OPEN.has(nsig(root));
  if (root.childDim) await fetchChildren(root);
  if (!cur()) return false;
  let focus = root;
  const reopen = async node => {            // oldin ochilgan shoxlarni qayta ochish
    for (const ch of node.children || []) {
      if (!cur()) return;
      if (OPEN.has(nsig(ch)) && ch.childDim) {
        try { await fetchChildren(ch); ch.open = true; focus = ch; await reopen(ch); } catch (e) { OPEN.delete(nsig(ch)); }
      }
    }
  };
  await reopen(root);
  if (!cur()) return false;
  ROOTS.set('m', root); TREE = root; FOCUS = focus;
  return true;
}
function findBySig(s) {
  const r = ROOTS.get(s.split('|')[0]); if (!r) return null;
  let hit = null; const walk = n => { if (nsig(n) === s) hit = n; (n.children || []).forEach(walk); }; walk(r); return hit;
}
function findParent(node) {
  const want = node.root + '|' + psig(node.path.slice(0, -1));
  return findBySig(want);
}
function rerender(rid) {
  if (rid === 'm') { renderTree(); renderShare(); }
  else if (rid.startsWith('a:')) renderAttrBlocks();
  else if (rid.startsWith('s:')) renderTopBody();
}
async function toggleNode(node) {
  if (!node.childDim) return;
  const main = node.root === 'm';
  if (node.open) {
    node.open = false;
    if (main) { OPEN.delete(nsig(node)); if (FOCUS && isUnder(nsig(FOCUS), nsig(node))) FOCUS = findParent(node) || TREE; }
    rerender(node.root); return;
  }
  node.loading = true; rerender(node.root);
  try { if (!node.children) await fetchChildren(node); node.open = true; if (main) { OPEN.add(nsig(node)); FOCUS = node; } }
  catch (e) { showError(e); }
  node.loading = false;
  try { tg && tg.HapticFeedback && tg.HapticFeedback.selectionChanged(); } catch (e) {}
  rerender(node.root);
}

function renderBreakdown() {
  $('sortBy').value = st.sort;
  { const o = $('sortBy').querySelector('option[value="amount"]'); if (o) o.textContent = MQ() ? 'dona' : 'summa';
    const q = $('sortBy').querySelector('option[value="qty"]'); if (q) q.hidden = MQ(); }
  document.querySelectorAll('#brMode button').forEach(b => b.setAttribute('aria-pressed', b.dataset.m === st.mode));
  $('pvCtl').hidden = st.mode !== 'pivot';
  $('tbCtl').hidden = st.mode === 'pivot' || !supItems().length;
  $('treeBy').value = st.treeBy === 'sup' ? 'sup' : 'drill';
  if (st.mode === 'pivot') {
    $('rowsDim').innerHTML = dimOptions(st.rows, false);
    $('colsDim').innerHTML = dimOptions(st.cols, false);
    $('brHint').textContent = BD ? `${BD.total_rows} ta qator` : '';
    $('shareHost').innerHTML = '';
    if (BD) renderPivot($('breakdown'));
    return;
  }
  $('brHint').textContent = '';
  renderShare(); renderTree();
}
function rowHtml(node, rootAmount, indBase = 1) {
  const r = node.row, C = r.current, dd = r.delta || {}, hasCmp = !!cmpRange(), can = !!node.childDim;
  const ind = Math.min(Math.max(node.depth - indBase, 0), 4) * 12;
  const cs = LOC_WORD[node.dim] ? compShare(C, r.previous, r.company) : null;
  const third = cs
    ? cell(`${cap(LOC_WORD[node.dim])} ulush`, pct(cs.s), `${hasCmp && cs.pp != null ? ppTxt(cs.pp) + ' · ' : ''}front ${pct(cs.g)}`)
    : cell("O'rt. narx", C.avg_price ? money(C.avg_price) : '—', hasCmp ? dTxt(dd.avg_price) : '');
  return `<button class="li nd ${can ? 'can' : ''} ${node.open ? 'op' : ''} ${node.depth - indBase > 0 ? 'deep' : ''}" data-s="${esc(nsig(node))}" ${can ? '' : 'tabindex="-1"'}
      style="--ind:${ind}px" aria-expanded="${!!node.open}">
    <span class="r1"><span class="n"><span class="c">${node.loading ? '…' : can ? (node.open ? '▾' : '▸') : '·'}</span>
      <span>${esc(node.label)}${node.sub && node.dim === 'sku' ? ` <span class="sub2">· ${esc(node.sub)}</span>` : ''} <span class="lvtag">${esc(dimName(node.dim))}</span></span></span>
      <span class="v">${mnum(C)}</span></span>
    <span class="m"><span>ulush <b>${pct(r.share)}</b>${hasCmp ? ' ' + ppTxt(r.share_pp) : ''}</span>${hasCmp ? pill(mdelta(dd)) : ''}<span>${qtyOrAmt(C)}</span></span>
    <span class="bar"><i style="width:${Math.min(100, r.share || 0)}%"></i></span>
    <span class="mx">${cell('Gross marja', `<span class="${C.margin < 0 ? 'neg' : ''}">${money(C.margin)}</span>`, `${pct(C.margin_pct)}${hasCmp && dd.margin_pct_pp != null ? ' · ' + ppTxt(dd.margin_pct_pp) : ''}`)}${cell('Front marja', `<span class="${C.gross < 0 ? 'neg' : ''}">${money(C.gross)}</span>`, `${pct(C.gross_pct)}${hasCmp && dd.gross_pct_pp != null ? ' · ' + ppTxt(dd.gross_pct_pp) : ''}`)}${third}</span>
    ${stockLine(node.stock, node.dim === 'sku')}
  </button>`;
}
function subtreeRows(node, out, rootAmt, indBase = 1) {
  if (!node.open || !node.children) return;
  const ind = Math.min(Math.max(node.depth + 1 - indBase, 0), 4) * 12;
  if (!node.children.length) { out.push(`<div class="tr-empty" style="--ind:${ind}px">Savdo yo'q</div>`); return; }
  const shown = node.showAll ? node.children : node.children.slice(0, CHILD_LIMIT);
  for (const ch of shown) { out.push(rowHtml(ch, rootAmt, indBase)); subtreeRows(ch, out, rootAmt, indBase); }
  const rest = node.children.length - shown.length;
  if (rest > 0) out.push(`<button class="tr-more" data-more="${esc(nsig(node))}" style="--ind:${ind}px">Yana ${rest} ta ${esc(dimName(node.childDim)).toLowerCase()} ko'rsatish</button>`);
  if (node.total_rows > node.children.length) out.push(`<div class="tr-empty" style="--ind:${ind}px">Birinchi ${node.children.length} ta ko'rsatilgan (jami ${node.total_rows})</div>`);
}
function wireTree(host) {
  host.querySelectorAll('.nd.can[data-s], .tot[data-s]').forEach(b => b.onclick = e => { e.stopPropagation(); const n = findBySig(b.dataset.s); if (n) toggleNode(n); });
  host.querySelectorAll('.tr-more[data-more]').forEach(b => b.onclick = e => { e.stopPropagation(); const n = findBySig(b.dataset.more); if (n) { n.showAll = true; rerender(n.root); } });
}
function sumPrev(rows) {
  if (!rows || !rows.length || !rows[0].previous) return null;
  const ks = ['amount', 'qty', 'gross', 'cov_amount', 'cov_qty', 'cov_gross'];
  return rows.reduce((a, r) => { ks.forEach(k => { a[k] += r.previous[k] || 0; }); return a; },
                     Object.fromEntries(ks.map(k => [k, 0])));
}
function renderTree() {
  const host = $('breakdown');
  if (!TREE) { host.innerHTML = ''; return; }
  const T = TREE.total, rootAmt = T ? mval(T) : 0;
  if (!TREE.childDim || !T) { host.innerHTML = `<div class="list"><div class="empty">Tanlangan filtrlar bo'yicha savdo yo'q.</div></div>`; return; }
  const d = (SUM && SUM.delta) || {}, hasCmp = !!cmpRange();
  const cs = compShare(T, sumPrev(TREE.raw), TREE.company);
  const tc = (k, x, y) => `<span><span class="k">${k}</span><span class="x">${x}</span><span class="y">${y || '&nbsp;'}</span></span>`;
  const out = [`<button class="tot cmp" data-s="${esc(nsig(TREE))}" aria-expanded="${!!TREE.open}">
      <span class="r1"><span class="lv"><span class="l">Jami ${MQ() ? 'dona' : 'savdo'}</span><span class="v">${mfmt(T)}</span></span>${hasCmp ? pill(mdelta(d)) : ''}</span>
      <span class="g">${tc('Gross', money(T.margin), `${pct(T.margin_pct)}${hasCmp && d.margin_pct_pp != null ? ' · ' + ppPlain(d.margin_pct_pp) : ''}`)}${tc('Front', money(T.gross), `${pct(T.gross_pct)}${hasCmp && d.gross_pct_pp != null ? ' · ' + ppPlain(d.gross_pct_pp) : ''}`)}${cs
        ? tc(cap(locScopeWord()), pct(cs.s), `${hasCmp && cs.pp != null ? ppPlain(cs.pp) + ' · ' : ''}front ${pct(cs.g)}`)
        : tc(MQ() ? 'Savdo' : 'Dona', MQ() ? money(T.amount) : nf0.format(T.qty), T.avg_price ? `o'rt. ${money(T.avg_price)}` : '')}</span>
      ${stockLine(TREE.stock)}
      <span class="ft">${TREE.open ? '▾' : '▸'} ${esc(dimName(TREE.childDim))} bo'yicha ${TREE.open ? 'yopish' : 'ochish'}${MQ() ? '' : ` · ${nf0.format(T.qty)} dona`}</span></button>`];
  subtreeRows(TREE, out, rootAmt, 1);
  host.innerHTML = `<div class="tw">${out.join('')}</div>`;
  wireTree(host);
}
// --- ulush kartasi: FOCUS tugunining ichki tarkibi (Tuzilma | O'zgarish)
function renderShare() {
  const host = $('shareHost');
  const node = FOCUS && FOCUS.open && FOCUS.children ? FOCUS : TREE;
  if (!node || !node.children || !node.children.length) { host.innerHTML = ''; return; }
  const hasCmp = !!cmpRange();
  if (!hasCmp) st.shareView = 'struct';
  const ctx = node.path.length ? node.path.map(p => labels[p.dim + '|' + p.key] || p.key).join(' › ') : 'Jami';
  host.innerHTML = `<div class="card sharecard">
    <div class="sh"><h2>${esc(dimName(node.childDim))} ulushi</h2>
      ${hasCmp ? `<div class="seg mini" id="shareView">
        <button data-v="struct" aria-pressed="${st.shareView === 'struct'}">Tuzilma</button>
        <button data-v="chg" aria-pressed="${st.shareView === 'chg'}">O'zgarish</button>
      </div>` : ''}</div>
    <div class="hint">${esc(ctx)} · ${MQ() ? 'dona' : 'summa'}${hasCmp ? ' · pp — o\'tgan davrga · <i class="pmark"></i> o\'tgan davr ulushi' : ''}</div>
    <div id="shareBody"></div>
  </div>`;
  const can = !!childDimFor([...node.path, {dim: node.childDim, key: ''}]);
  const paint = () => {
    $('shareBody').innerHTML = st.shareView === 'chg' ? shareChange(node, can) : shareStruct(node);
    host.querySelectorAll('.srow.drill, .crow.drill').forEach(x => x.onclick = () => {
      const ch = node.children.find(c => String(c.key) === x.dataset.k); if (ch) toggleNode(ch); });
  };
  paint();
  host.querySelectorAll('#shareView button').forEach(b => b.onclick = () => {
    if (st.shareView === b.dataset.v) return;
    st.shareView = b.dataset.v;
    host.querySelectorAll('#shareView button').forEach(x => x.setAttribute('aria-pressed', x === b));
    paint();
  });
}
function shareChange(node, can) {
  const items = node.raw.filter(i => i.share_pp != null && Math.abs(i.share_pp) >= 0.05);
  const up = items.filter(i => i.share_pp > 0).sort((a, b) => b.share_pp - a.share_pp).slice(0, 5);
  const dn = items.filter(i => i.share_pp < 0).sort((a, b) => a.share_pp - b.share_pp).slice(0, 5);
  if (!up.length && !dn.length) return `<div class="empty">Ulushlarda sezilarli o'zgarish yo'q.</div>`;
  const max = Math.max(...[...up, ...dn].map(i => Math.abs(i.share_pp)), 0.1);
  const row = (i, cls) => `<button class="crow ${can ? 'drill' : ''}" data-k="${esc(i.key)}" ${can ? '' : 'disabled'}>
      <span class="sl" title="${esc(i.label)}">${esc(i.label)}</span>
      <span class="ctrk"><span class="cf ${cls}" style="width:${Math.abs(i.share_pp) / max * 100}%"></span></span>
      <span class="cpp">${pill(i.share_pp, true)}</span>
      <span class="cs num">${pct(i.share)}</span></button>`;
  const more = node.total_rows > node.raw.length ? `<div class="hint">Birinchi ${node.raw.length} ta ${esc(dimName(node.childDim)).toLowerCase()} orasidan</div>` : '';
  return `${up.length ? `<div class="chd up">▲ Ulushi o'sganlar</div>${up.map(i => row(i, 'up')).join('')}` : ''}
    ${dn.length ? `<div class="chd dn">▼ Ulushi tushganlar</div>${dn.map(i => row(i, 'dn')).join('')}` : ''}${more}`;
}
function shareStruct(node) {
  const hasCmp = !!cmpRange();
  const byAmt = node.raw.slice().sort((a, b) => mval(b.current) - mval(a.current));
  const top = byAmt.slice(0, SLOTS);
  const rows = top.map((i, n) => ({key: i.key, label: i.label, share: i.share || 0, pshare: i.prev_share, pp: i.share_pp, color: `var(--s${n + 1})`}));
  const restCount = node.total_rows - top.length;
  if (restCount > 0) {
    const sh = Math.max(0, 100 - top.reduce((s, i) => s + (i.share || 0), 0));
    const ps = hasCmp && top.every(i => i.prev_share != null) ? Math.max(0, 100 - top.reduce((s, i) => s + i.prev_share, 0)) : null;
    rows.push({key: null, label: `Boshqalar (${restCount})`, share: sh, pshare: ps, pp: ps != null ? sh - ps : null, color: 'var(--so)'});
  }
  const max = Math.max(...rows.map(r => Math.max(r.share || 0, hasCmp ? r.pshare || 0 : 0)), 1);
  const can = !!childDimFor([...node.path, {dim: node.childDim, key: ''}]);
  return `<div class="strip" role="img" aria-label="Ulushlar tuzilmasi">${rows.map(r => `<span style="width:${r.share}%;background:${r.color}" title="${esc(r.label)}: ${pct(r.share)}"></span>`).join('')}</div>
    <div class="srows">${rows.map(r => `<button class="srow ${r.key != null && can ? 'drill' : ''}" ${r.key != null ? `data-k="${esc(r.key)}"` : ''} ${r.key != null && can ? '' : 'disabled'}>
      <span class="sw" style="background:${r.color}"></span>
      <span class="sl" title="${esc(r.label)}">${esc(r.label)}</span>
      <span class="sv num">${pct(r.share)}</span>
      <span class="strk"><span class="sf" style="width:${r.share / max * 100}%;background:${r.color}"></span>
        ${hasCmp && r.pshare != null ? `<span class="sp" style="left:${r.pshare / max * 100}%"></span>` : ''}</span>
      <span class="spp">${hasCmp ? pill(r.pp, true) : ''}</span>
    </button>`).join('')}</div>`;
}

// --- kesma (ikki o'lchov)
function sortedItems() { return sortRows(BD.rows.slice()); }
function renderPivot(host) {
  const items = sortedItems(), T = BD.total, cols = BD.cols || [], cells = BD.cells || {};
  const rowsShown = items.slice(0, st.showAll ? items.length : 20);
  const mk = MQ() ? 'qty' : 'amount';
  const val = (i, c) => { const v = ((cells[i.key] || {})[c.key] || {})[mk] || 0;
    if (st.pvMode === 'row') return mval(i.current) ? v / mval(i.current) * 100 : 0;
    if (st.pvMode === 'col') return c[mk] ? v / c[mk] * 100 : 0;
    return v; };
  let max = 0; for (const i of rowsShown) for (const c of cols) max = Math.max(max, val(i, c));
  const heat = v => { if (!v || !max) return ''; const t = v / max; const s = t > .8 ? '--h5' : t > .6 ? '--h4' : t > .4 ? '--h3' : t > .2 ? '--h2' : '--h1';
    return `background:var(${s});${t > .8 ? 'color:var(--h5t)' : t > .6 ? 'color:#fff' : ''}`; };
  const mln = v => (v ? (MQ() ? nf0.format(v) : nf1.format(v / 1e6)) : '·');
  const fmtCell = v => st.pvMode === 'amount' ? mln(v) : (v ? nf1.format(v) + '%' : '·');
  const lastCol = i => st.pvMode === 'amount' ? `<b>${mln(mval(i.current))}</b>` : st.pvMode === 'row' ? '<b>100%</b>' : `<b>${pct(i.share)}</b>`;
  host.innerHTML = `<div class="seg mini" id="pvMode" style="align-self:flex-start;display:inline-flex">
      <button data-v="amount" aria-pressed="${st.pvMode === 'amount'}">${MQ() ? 'Dona' : 'Summa, mln'}</button>
      <button data-v="row" aria-pressed="${st.pvMode === 'row'}">Qator ichida %</button>
      <button data-v="col" aria-pressed="${st.pvMode === 'col'}">Ustun ichida %</button></div>
    <div class="pivotwrap"><table class="pv num">
    <thead><tr><th>${esc(dimName(st.rows))} \\ ${esc(dimName(st.cols))}</th>${cols.map(c => `<th>${esc(c.label)}</th>`).join('')}<th>Jami</th></tr></thead>
    <tbody>${rowsShown.map(i => `<tr><td title="${esc(i.label)}">${esc(i.label)}</td>${cols.map(c => { const v = val(i, c);
        const cell = (cells[i.key] || {})[c.key];
        return `<td class="c" style="${heat(v)}" title="${cell ? (MQ() ? `savdo ${money(cell.amount)} · ` : `${nf0.format(cell.qty)} dona · `) + `gross marja ${pct(cell.margin_pct)}` : ''}">${fmtCell(v)}</td>`; }).join('')}<td>${lastCol(i)}</td></tr>`).join('')}
      <tr class="pvtot"><td>Jami</td>${cols.map(c => `<td>${st.pvMode === 'amount' ? mln(c[mk]) : st.pvMode === 'row' ? (mval(T) ? nf1.format((c[mk] || 0) / mval(T) * 100) + '%' : '·') : '100%'}</td>`).join('')}<td>${st.pvMode === 'amount' ? mln(mval(T)) : '100%'}</td></tr>
    </tbody></table></div>
    <div class="foot">${st.pvMode === 'amount' ? (MQ() ? 'Kataklarda dona (bonus bilan).' : "Kataklarda summa, mln so'm.") : st.pvMode === 'row' ? `Har bir qatorda: shu qator ${MQ() ? 'donasining' : 'savdosining'} ustunlar bo'yicha taqsimoti.` : `Har bir ustunda: shu ustun ${MQ() ? 'donasining' : 'savdosining'} qatorlar bo'yicha taqsimoti.`}
      ${items.length > 20 && !st.showAll ? ` <button class="more" id="more" style="display:inline;width:auto;border:0;padding:0">Barcha ${items.length} qatorni ko'rsatish</button>` : ''}</div>`;
  const mo = $('more'); if (mo) mo.onclick = () => { st.showAll = true; renderBreakdown(); };
  host.querySelectorAll('#pvMode button').forEach(b => b.onclick = () => { st.pvMode = b.dataset.v; renderBreakdown(); });
}

// ---------------------------------------------------------------- xususiyatlar bloklari
let ATTR = null;
const A_TOP = 8;
function attrNode(d, item) {
  const rid = `a:${d}:${item.key}`;
  return ROOTS.get(rid) || newRoot(rid, 'prod', [{dim: d, key: item.key}], {label: item.label, row: item});
}
function attrBlock(b) {
  const d = b.dim, sel = st.f[d] || new Set(), hasCmp = !!cmpRange();
  b.items.forEach(i => remember(d, i.key, i.label));
  // blokning o'z filtri berilgan bo'lsa — faqat tanlanganlar, ulush ular ichida (100%)
  const focus = sel.size > 0;
  let items = b.items;
  if (focus) {
    const pv = k => (k ? (MQ() ? k.qty : k.amount) || 0 : 0);
    items = b.items.filter(i => sel.has(i.key)).map(i => ({...i}));
    const tc = items.reduce((t, i) => t + mval(i.current), 0), tp = items.reduce((t, i) => t + pv(i.previous), 0);
    items.forEach(i => {
      i.share = tc ? mval(i.current) / tc * 100 : null;
      const ps = hasCmp && tp ? pv(i.previous) / tp * 100 : null;
      i.share_pp = i.share != null && ps != null ? i.share - ps : null;
    });
  }
  const byVal = items.slice().sort((x, y) => mval(y.current) - mval(x.current));
  const rank = new Map(byVal.map((i, n) => [i.key, n]));
  const color = i => rank.get(i.key) < SLOTS ? `var(--s${rank.get(i.key) + 1})` : 'var(--so)';
  const isOpen = st.aOpen.has(d);
  const expanded = !!st.aExpand[d];
  let shown = items, rest = [];
  if (!expanded && items.length > A_TOP + 1) {
    shown = items.filter(i => rank.get(i.key) < A_TOP || sel.has(i.key));
    rest = items.filter(i => !(rank.get(i.key) < A_TOP || sel.has(i.key)));
  }
  const max = Math.max(...items.map(i => i.share || 0), 1);
  const restShare = rest.reduce((s, i) => s + (i.share || 0), 0);
  const total = items.reduce((s, i) => s + mval(i.current), 0);
  const rows = isOpen ? shown.map(i => {
    const node = attrNode(d, i); node.row = i;
    const can = !!node.childDim, C = i.current, on = sel.has(i.key);
    const sub = []; subtreeRows(node, sub, total, 1);
    return `<div class="it ${on ? 'on' : ''} ${can ? 'can' : ''} ${node.open ? 'op' : ''}" role="button" tabindex="0" data-s="${esc(nsig(node))}" aria-expanded="${!!node.open}">
      <span class="n"><span class="c">${node.loading ? '…' : can ? (node.open ? '▾' : '▸') : '·'}</span><span class="sw" style="background:${color(i)}"></span><span>${esc(i.label)}</span></span>
      <span class="v">${mnum(C)}</span>
      <button class="fbtn ${on ? 'on' : ''}" data-d="${d}" data-k="${esc(i.key)}" title="${on ? 'Filtrdan olib tashlash' : "Filtrga qo'shish"}" aria-label="${on ? 'Filtrdan olib tashlash' : "Filtrga qo'shish"}">${on ? '✓' : '+'}</button>
      <span class="bar"><i style="width:${(i.share || 0) / max * 100}%;background:${color(i)}"></i></span>
      <span class="m"><span>ulush <b>${pct(i.share)}</b>${hasCmp ? ' ' + ppTxt(i.share_pp) : ''}</span>${hasCmp ? dTxt(mdelta(i.delta)) : ''}
        <span>gross <b class="${C.margin < 0 ? 'neg' : ''}">${money(C.margin)}</b> · ${pct(C.margin_pct)}</span>
        <span>front <b class="${C.gross < 0 ? 'neg' : ''}">${money(C.gross)}</b> · ${pct(C.gross_pct)}</span><span>${qtyOrAmt(C)}</span></span>
    </div>${sub.length ? `<div class="tw sub">${sub.join('')}</div>` : ''}`;
  }).join('') : '';
  const lead = byVal[0];
  return `<div class="ablock ${isOpen ? 'open' : ''}">
    <button class="ah" data-d="${d}" aria-expanded="${isOpen}"><h3><span class="c">${isOpen ? '▾' : '▸'}</span>${esc(b.title)}${b.unit ? ` <span class="u">${esc(b.unit)}</span>` : ''}</h3>
      <span class="hint num">${focus ? `tanlangan ${items.length} ta · ulush ular ichida` : `${items.length} ta${sel.size ? ` · tanlangan ${sel.size}` : !isOpen && lead ? ` · ${esc(lead.label)} ${pct(lead.share)}` : ''}`}</span></button>
    ${items.length ? `<div class="strip">${byVal.map(i => `<span style="width:${i.share || 0}%;background:${color(i)}" title="${esc(i.label)}: ${pct(i.share)}"></span>`).join('')}</div>` : `<div class="empty">Savdo yo'q</div>`}
    ${isOpen ? `<div class="arows">${rows}
    ${rest.length ? `<button class="more amore" data-d="${d}">Yana ${rest.length} ta (${pct(restShare)}) — ko'rsatish</button>` : ''}
    ${expanded && items.length > A_TOP + 1 ? `<button class="more amore" data-d="${d}">Qisqartirish</button>` : ''}</div>` : ''}
    </div>`;
}
function renderAttrBlocks() {
  if (!ATTR) return;
  if (!st.aOpen) st.aOpen = new Set();          // sukut: barcha bloklar yig'ilgan
  $('attrH').textContent = isMulti() ? "Kategoriya va brend bo'yicha" : "Xususiyatlar bo'yicha";
  const host = $('ablocks');
  host.innerHTML = ATTR.blocks.map(attrBlock).join('');
  host.querySelectorAll('.ah').forEach(b => b.onclick = () => { const d = b.dataset.d; if (!st.aOpen) st.aOpen = new Set(); st.aOpen.has(d) ? st.aOpen.delete(d) : st.aOpen.add(d); renderAttrBlocks(); });
  host.querySelectorAll('.it.can').forEach(r => {
    const go = () => { const n = findBySig(r.dataset.s); if (n) toggleNode(n); };
    r.onclick = go; r.onkeydown = e => { if (e.target !== r) return; if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } };
  });
  host.querySelectorAll('.fbtn').forEach(b => b.onclick = e => {
    e.stopPropagation();
    const d = b.dataset.d, k = b.dataset.k;
    const set = new Set(st.f[d] || []); set.has(k) ? set.delete(k) : set.add(k);
    if (set.size) st.f[d] = set; else delete st.f[d];
    resetView(); load();
  });
  host.querySelectorAll('.amore').forEach(b => b.onclick = () => { st.aExpand[b.dataset.d] = !st.aExpand[b.dataset.d]; renderAttrBlocks(); });
  wireTree(host);
}

// ---------------------------------------------------------------- TOP-10 SKU (bosilsa: karta + joylar bo'yicha daraxt)
let TOP = null;
function renderTop(t) { TOP = t; STK.top = null; renderTopBody(); stockForTop(t.rows); }
function sparkline(series) {
  const vals = series.map(p => p.amount), n = vals.length;
  if (n < 2) return '';
  const W = 300, H = 48, max = Math.max(...vals, 1);
  const x = i => 2 + (W - 4) * i / (n - 1), y = v => H - 4 - (H - 10) * v / max;
  const d = vals.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
  return `<svg viewBox="0 0 ${W} ${H}" class="spark" preserveAspectRatio="none" role="img" aria-label="Kunlik savdo">
    <path d="${d}L${x(n - 1)},${H}L${x(0)},${H}Z" fill="var(--accent)" fill-opacity=".1"/>
    <path d="${d}" fill="none" stroke="var(--accent)" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>
    <div class="spark-ax hint num"><span>${dm(series[0].date)}</span><span>kunlik savdo</span><span>${dm(series[n - 1].date)}</span></div>`;
}
function skuCard(node) {
  const c = node.card;
  if (!c) return `<div class="skucard"><div class="empty">Yuklanmoqda…</div></div>`;
  if (c.error) return `<div class="skucard"><div class="errbox">${esc(c.error)}</div></div>`;
  const C = c.sum.current, P = c.sum.previous, d = c.sum.delta || {}, hasCmp = !!P;
  const kv = (l, v, y) => `<div class="kv"><span class="l">${l}</span><span class="v">${v}</span><span class="y">${y || '&nbsp;'}</span></div>`;
  return `<div class="skucard">
    ${c.prod ? `<div class="tags">${[`<span class="tag">${esc(c.prod.brand)}</span>`, c.prod.status ? `<span class="tag st">${esc(c.prod.status)}</span>` : '',
      ...(c.prod.attrs || []).map(a => `<span class="tag"><b>${esc(a.name)}:</b> ${esc(a.value)}</span>`)].join('')}</div>` : ''}
    <div class="kvs">
      ${kv('Savdo', money(C.amount), hasCmp ? dTxt(d.amount) : '')}
      ${kv('Gross marja', `<span class="${C.margin < 0 ? 'neg' : ''}">${money(C.margin)}</span>`, `${pct(C.margin_pct)}${hasCmp && d.margin_pct_pp != null ? ' · ' + ppTxt(d.margin_pct_pp) : ''}`)}
      ${kv('Front marja', `<span class="${C.gross < 0 ? 'neg' : ''}">${money(C.gross)}</span>`, `${pct(C.gross_pct)}${hasCmp && d.gross_pct_pp != null ? ' · ' + ppTxt(d.gross_pct_pp) : ''}`)}
      ${kv('Dona', nf0.format(C.qty), C.bonus_qty ? `bonus ${nf0.format(C.bonus_qty)}` : hasCmp ? dTxt(d.qty) : '')}
      ${kv("O'rt. narx", C.avg_price ? money(C.avg_price) : '—', hasCmp ? dTxt(d.avg_price) : '')}
      ${hasCmp ? kv(cap(CMP_SHORT[st.compare]), money(P.amount), `${nf0.format(P.qty)} dona`) : kv('Filiallar', nf0.format(C.branches), 'ta')}
    </div>
    ${sparkline(c.daily.series)}
    <div class="lbl" style="margin-top:2px">📍 Qayerda sotilgan · ${nf0.format(C.branches)} filial</div>
    ${c.childErr ? `<div class="errbox">${esc(c.childErr)}</div>` : ''}
  </div>`;
}
async function openSku(node) {
  node.open = true; node.loading = true; renderTopBody();
  const F = pathFilters(node.path);
  try {
    // har bir qism alohida: bittasi xato bersa ham qolgani ko'rinadi
    const [prod, sum, daily, ch] = await Promise.allSettled([api('product/' + node.key), api('summary', F), api('daily', F),
      node.childDim && !node.children ? fetchChildren(node) : Promise.resolve()]);
    if (sum.status !== 'fulfilled') throw sum.reason;
    node.card = {prod: prod.status === 'fulfilled' ? prod.value : null, sum: sum.value,
                 daily: daily.status === 'fulfilled' ? daily.value : {series: []},
                 childErr: ch.status === 'rejected' ? ch.reason.message : null};
  } catch (e) { node.card = {error: (e && e.message) || String(e)}; }
  node.loading = false; renderTopBody();
}
// TOP SKU — ixcham ro'yxat (A variant): nom (brend yarim qalin) · o'ngda dona/summa + o'zgarish;
// ostida summa (yoki dona) · gross summa · gross % · front %. TOP 10/20/50 va saralash.
const TOP_SORTS = () => [['m', MQ() ? 'Dona' : 'Summa'], [MQ() ? 'amount' : 'qty', MQ() ? 'Summa' : 'Dona'], ['margin', 'Gross'], ['delta', "O'zg."]];
function topApiSort() { return st.topSort === 'm' || st.topSort === 'delta' ? st.metric : st.topSort; }
async function loadTop() {
  const F = filters(), seq = reqSeq.main, ts = ++reqSeq.top, cur = () => seq === reqSeq.main && ts === reqSeq.top;
  $('top').classList.add('loading');
  try {
    const t = await api('breakdown', {...F, rows: 'sku', sort: topApiSort(), limit: st.topN});
    if (!cur()) return;
    renderTop(t);
  } catch (e) { if (cur()) showError(e); }
  finally { if (cur()) $('top').classList.remove('loading'); }
}
function skuName(label, brand, strip) {
  let rest = String(label || '');
  if (strip && rest.toLowerCase().startsWith(strip)) rest = rest.slice(strip.length).trimStart();
  const b = String(brand || '').trim();
  if (b && rest.toLowerCase().startsWith(b.toLowerCase())) return `<b>${esc(rest.slice(0, b.length))}</b>${esc(rest.slice(b.length))}`;
  if (b && !rest.toLowerCase().includes(b.toLowerCase())) return `<b>${esc(b)}</b> ${esc(rest)}`;
  return esc(rest);
}
function renderTopBody() {
  const t = TOP; if (!t) return;
  const host = $('top'), head = $('topHead'), tools = $('topTools');
  let rows = t.rows.slice();
  if (st.topSort === 'delta') rows.sort((a, b) => (mdelta(b.delta) ?? -1e9) - (mdelta(a.delta) ?? -1e9));
  const sumTop = rows.reduce((s, i) => s + mval(i.current), 0), tot = t.total ? mval(t.total) : 0;
  $('topH').innerHTML = `<span class="c">${st.topOpen ? '▾' : '▸'}</span>TOP SKU`;
  $('topHint').textContent = rows.length ? `${rows.length} ta · ${MQ() ? nf0.format(sumTop) + ' dona' : money(sumTop)}${tot ? ' · ' + pct(sumTop / tot * 100) : ''}` : "savdo yo'q";
  head.setAttribute('aria-expanded', st.topOpen);
  $('topBlock').classList.toggle('open', st.topOpen);
  head.onclick = () => { st.topOpen = !st.topOpen; renderTopBody(); };
  host.hidden = tools.hidden = !st.topOpen;
  if (!st.topOpen) { host.innerHTML = ''; return; }
  tools.innerHTML = `<span class="tseg">${[10, 20, 50].map(n => `<button data-n="${n}" aria-pressed="${st.topN === n}">TOP ${n}</button>`).join('')}</span>
    <span class="tsort"><span class="lbl2">Saralash:</span>${TOP_SORTS().map(([k, l]) => `<button data-s="${k}" aria-pressed="${st.topSort === k}">${l}${st.topSort === k ? ' ▼' : ''}</button>`).join('')}</span>`;
  tools.querySelectorAll('[data-n]').forEach(b => b.onclick = () => { st.topN = +b.dataset.n; loadTop(); });
  tools.querySelectorAll('[data-s]').forEach(b => b.onclick = () => { st.topSort = b.dataset.s; if (st.topSort === 'delta') renderTopBody(); else loadTop(); });
  // bitta kategoriyada nomlarning umumiy birinchi so'zi (masalan «Кондиционер») olib tashlanadi
  let strip = '';
  if (!isMulti() && rows.length > 1) {
    const w = rows.map(i => (String(i.label || '').split(/\s+/)[0] || '').toLowerCase());
    if (w[0].length > 2 && w.every(x => x === w[0])) strip = w[0];
  }
  const hasCmp = !!cmpRange();
  host.innerHTML = rows.length ? rows.map((i, n) => {
    const rid = `s:${i.key}`;
    const node = ROOTS.get(rid) || newRoot(rid, 'loc', [{dim: 'sku', key: i.key}], {label: i.label, row: i});
    const sub = []; if (node.open && node.card && !node.card.error) subtreeRows(node, sub, mval(i.current), 1);
    const C = i.current;
    return `<button type="button" class="sk can ${node.open ? 'op' : ''}" aria-expanded="${!!node.open}" data-rid="${esc(rid)}" title="${esc(i.label)}">
      <span class="rk">${node.loading ? '…' : n + 1}</span>
      <span class="mid"><span class="nm">${skuName(i.label, i.sub, strip)}</span>
        <span class="sub">${MQ() ? money(C.amount) : nf0.format(C.qty || 0) + ' dona'} · gross <b class="${C.margin < 0 ? 'neg' : ''}">${money(C.margin)}</b> · ${pct(C.margin_pct)} · front <span class="${C.gross < 0 ? 'neg' : ''}">${pct(C.gross_pct)}</span></span>
        ${stockLine(STK.top && STK.top[i.key], true)}</span>
      <span class="rt"><span class="v">${mnum(C)}</span>${hasCmp ? `<span class="dd">${dTxt(mdelta(i.delta))}</span>` : ''}</span>
    </button>${node.open ? skuCard(node) + (sub.length ? `<div class="tw sub">${sub.join('')}</div>` : '') : ''}`;
  }).join('') + (st.topN < 50 && t.total_rows > rows.length ? `<button type="button" class="more" id="topMore">TOP ${st.topN === 10 ? 20 : 50} ni ko'rsatish ▾</button>` : '')
    : `<div class="empty">Savdo yo'q.</div>`;
  const mo = $('topMore'); if (mo) mo.onclick = e => { e.stopPropagation(); st.topN = st.topN === 10 ? 20 : 50; loadTop(); };
  // bosishni konteyner ushlaydi (delegatsiya) — qayta chizilganda ham ishonchli ishlaydi
  host.onclick = e => {
    const r = e.target.closest('.sk.can'); if (!r || !host.contains(r)) return;
    const node = ROOTS.get(r.dataset.rid); if (!node) return;
    if (node.open) { node.open = false; renderTopBody(); } else openSku(node);
  };
  wireTree(host);
}

// ---------------------------------------------------------------- yuklash
const reqSeq = {main: 0, q: 0, top: 0};
function showError(e) {
  if (e.status === 401 || e.status === 403) {
    $('app').hidden = true;
    const id = tg && tg.initDataUnsafe && tg.initDataUnsafe.user ? tg.initDataUnsafe.user.id : null;
    $('gate').hidden = false;
    $('gate').innerHTML = `<div class="gate"><h2>${e.status === 403 ? 'Ruxsat yo\'q' : 'Kirish tasdiqlanmadi'}</h2>
      <p>${esc(e.message)}</p>${id ? `<p>Botga qaytib <b>/start</b> bosing va «🔑 Kirish so'rash» tugmasini bosing — admin tasdiqlagach shu yerda ma'lumot ochiladi.</p><p class="hint">Telegram ID: <code>${id}</code></p>` : '<p>Ilovani Telegram bot orqali oching.</p>'}</div>`;
    return;
  }
  const box = document.createElement('div');
  box.className = 'errbox'; box.textContent = 'Xato: ' + e.message;
  $('errHost').replaceChildren(box);
}
// Tablar bo'yicha yuklash: Umumiy (KPI, grafik, kategoriyalar) har doim; Qirqim va Tovarlar — faqat ochilganda.
// Filtr/davr o'zgarsa ikkalasi "eskirgan" deb belgilanadi va ochilganda qayta olinadi.
const STALE = {Qirqim: true, Tovarlar: true, Qoldiq: true, Matritsa: true, Taminot: true};
let LIST = null;
async function load() {
  renderHeader();
  STALE.Qirqim = STALE.Tovarlar = STALE.Qoldiq = STALE.Matritsa = STALE.Taminot = true;
  const F = filters(), seq = ++reqSeq.main;
  const secs = ['kpis', 'chart', 'catList'].map($);
  secs.forEach(s => s.classList.add('loading'));
  try {
    // kategoriyalar (yoki bitta kategoriyada — brendlar) ro'yxati: o'z filtrisiz (faceted)
    const listDim = isMulti() ? 'category' : 'brand';
    const LF = {...F, ...(listDim === 'category' ? {category_ids: []} : {brands: []})};
    const [sum, daily, list] = await Promise.all([api('summary', F), api('daily', F),
      api('breakdown', {...LF, rows: listDim, sort: st.metric, limit: 500})]);
    if (seq !== reqSeq.main) return;          // eskirgan javob
    $('errHost').innerHTML = '';
    DAILY = daily; LIST = {dim: listDim, rows: list.rows};
    renderKpis(sum); renderChart(); renderCatList();
    stockForList(LF, listDim);                 // kartalardagi «📦 qoldiq» qatori (fonda)
    if (TREE && st.mode === 'tree' && !STALE.Qirqim) renderTree();   // Jami kartasidagi o'zgarish % (SUM)
    renderHeader();
  } catch (e) {
    if (seq === reqSeq.main) showError(e);
  } finally {
    if (seq === reqSeq.main) secs.forEach(s => s.classList.remove('loading'));
  }
  if (seq === reqSeq.main && STALE[TAB]) loadTab(TAB);
}
async function loadTab(t) {
  if (!STALE[t]) return;
  STALE[t] = false;
  const F = filters(), seq = reqSeq.main;
  if (t === 'Qirqim') {
    const qs = ++reqSeq.q, cur = () => seq === reqSeq.main && qs === reqSeq.q;
    const host = $('breakdown'); host.classList.add('loading');
    if (!host.firstChild) host.innerHTML = `<div class="empty">Yuklanmoqda…</div>`;
    try {
      if (st.mode === 'pivot') {
        const avail = [...LOC_PATH, ...(cat().extra_dims || []), ...attrDims(), 'brand', 'status', 'sku', 'supg', 'sup'];
        if (!avail.includes(st.rows)) st.rows = 'region';
        if (!st.cols || st.cols === st.rows || !avail.includes(st.cols))
          st.cols = attrDims().find(d => d !== st.rows) || (cat().extra_dims || []).find(d => d !== st.rows) || (st.rows === 'brand' ? 'region' : 'brand');
        const bd = await api('breakdown', {...F, rows: st.rows, cols: st.cols, sort: apiSort(), desc: st.sort !== 'name', limit: 500});
        if (!cur()) return;
        BD = bd;
      } else {
        if (!(await buildTree(cur))) return;
      }
      renderBreakdown();
    } catch (e) { if (cur()) { STALE[t] = true; showError(e); } }
    finally { if (cur()) host.classList.remove('loading'); }
  } else if (t === 'Qoldiq') {
    loadStockTab();
  } else if (t === 'Matritsa') {
    loadMatrixTab();
  } else if (t === 'Taminot') {
    loadSupplyTab();
  } else if (t === 'Tovarlar' && TV.v !== 'main') {
    STALE.Tovarlar = true; tvSync(); tvLoad();          // asosiy bo'lim qaytilganda yangilanadi
  } else if (t === 'Tovarlar') {
    const secs = ['ablocks', 'top'].map($); secs.forEach(s => s.classList.add('loading'));
    if (!$('ablocks').firstChild) $('ablocks').innerHTML = `<div class="empty">Yuklanmoqda…</div>`;
    try {
      const ts = ++reqSeq.top;
      const [attrs, top] = await Promise.all([api('attributes', F), api('breakdown', {...F, rows: 'sku', sort: topApiSort(), limit: st.topN})]);
      if (seq !== reqSeq.main || ts !== reqSeq.top) return;
      ATTR = attrs; renderAttrBlocks(); renderTop(top);
    } catch (e) { if (seq === reqSeq.main) { STALE[t] = true; showError(e); } }
    finally { secs.forEach(s => s.classList.remove('loading')); }
  }
}

// ============================================================ Tovarlar → Assortiment / Narx ta'siri (api_assort.py)
const TV = {v: 'main', per: false, as: null, asKey: null, pr: null, prKey: null, cell: null, f: 'all', pf: 'all', lim: 40, open: null, seq: 0};
function tvSync() {
  document.querySelectorAll('#tvSeg [data-v]').forEach(b => b.setAttribute('aria-pressed', b.dataset.v === TV.v));
  $('tvMain').hidden = TV.v !== 'main'; $('tvAs').hidden = TV.v === 'main';
}
document.querySelectorAll('#tvSeg [data-v]').forEach(b => b.onclick = () => {
  if (TV.v === b.dataset.v) return; TV.v = b.dataset.v; TV.cell = null; TV.open = null; tvSync();
  if (TV.v === 'main') { if (STALE.Tovarlar || !$('ablocks').firstChild) { STALE.Tovarlar = true; loadTab('Tovarlar'); } }
  else tvLoad();
});
const tvPerBtn = () => `<span class="gsw" id="tvPer"><button data-p="0" aria-pressed="${!TV.per}">90 kun</button><button data-p="1" aria-pressed="${TV.per}">tanlangan davr</button></span>`;
function tvPerWire(host) {
  host.querySelectorAll('#tvPer [data-p]').forEach(b => b.onclick = () => { const p = b.dataset.p === '1'; if (TV.per === p) return; TV.per = p; tvLoad(); });
}
async function tvLoad() {
  const host = $('tvAs'), k = TV.v, F = {...filters(), period: TV.per}, key = JSON.stringify(F), seq = ++TV.seq;
  if (TV[k] && TV[k + 'Key'] === key) return k === 'as' ? tvAssort(host) : tvPrice(host);
  host.innerHTML = `<div class="flhd">${tvPerBtn()}</div><div class="empty">Hisoblanmoqda…</div>`; tvPerWire(host);
  try { const d = await api(k === 'as' ? 'assort' : 'price_impact', F); if (seq !== TV.seq) return; TV[k] = d; TV[k + 'Key'] = key; }
  catch (e) { if (seq === TV.seq) host.innerHTML = `<div class="flhd">${tvPerBtn()}</div><div class="errbox">${esc(e.message)}</div>`; tvPerWire(host); return; }
  if (TV.v === k) (k === 'as' ? tvAssort : tvPrice)(host);
}
const tvMoney = v => smoney(v);
function tvAssort(host) {
  const d = TV.as, R = d.rows;
  // [id, nom, brend, kat, savdo, marja, dona, ABC, GMROI, qoldiq so'm, qoldiq dona, kunga, sotilmagan kun, matritsa n, 60 kun sotmagan]
  const sold = R.filter(r => r[4] > 0), A = R.filter(r => r[7][0] === 'A');
  const dead = R.filter(r => r[12] != null), deadV = dead.reduce((a, r) => a + r[9], 0);
  const lowG = R.filter(r => r[8] != null && r[8] < 1 && r[9] > 0);
  const mxz = R.filter(r => r[13] >= 5 && r[14] / r[13] >= 0.5);
  const M = {}; R.forEach(r => { M[r[7]] = (M[r[7]] || 0) + 1; });
  const tag = {AA: 'yulduzlar', AC: "narxni ko'r", CA: 'marjali', CC: 'chiqarish?'};
  const bg = {AA: '#DCFCE7', AB: '#ECFDF3', BA: '#ECFDF3', AC: '#FEF3C7', CC: '#FDECEA', BC: '#FEF9E7', CB: '#FEF9E7'};
  const abc = `<div class="card"><div class="sh"><span class="label">ABC: savdo × marja</span><span class="hint">SKU soni · bossangiz — ro'yxat</span></div>
    <div class="tvabc"><div></div><div class="hd">Marja A</div><div class="hd">Marja B</div><div class="hd">Marja C</div>
    ${['A', 'B', 'C'].map(s => `<div class="hd">Savdo ${s}</div>` + ['A', 'B', 'C'].map(m => { const k = s + m;
      return `<button class="c${TV.cell === k ? ' on' : ''}" data-cell="${k}" style="background:${bg[k] || 'var(--card-2)'}">${nf0.format(M[k] || 0)}${tag[k] ? `<small>${tag[k]}</small>` : ''}</button>`; }).join('')).join('')}</div></div>`;
  const F = {all: R, dead, low: lowG, mx: mxz}[TV.f] || R;
  const L = TV.cell ? F.filter(r => r[7] === TV.cell) : F;
  const chips = [['all', `Hammasi ${R.length}`], ['dead', `💀 O'lik ${dead.length}`], ['low', `⚠ Past GMROI ${lowG.length}`], ['mx', `🧩 Matritsada, sotilmayapti ${mxz.length}`]];
  const tg = c => `<span class="tvt t${c}">${c}</span>`;
  const item = r => { const mp = r[4] ? r[5] / r[4] * 100 : null, gm = r[8];
    let note = '';
    if (r[12] != null) note = `💀 ${r[12] < 0 ? 'hech qachon sotilmagan' : `${r[12]} kundan beri sotilmagan`} · qoldiq ${tvMoney(r[9])}`;
    else if (r[13] >= 5 && r[14] / r[13] >= 0.5) note = `🧩 ${r[13]} filial matritsasida, ${r[14]} tasida 60 kun sotilmagan — matritsadan chiqarish taklifi`;
    else if (r[7] === 'AC' || (r[7][0] === 'A' && mp != null && mp < 5)) note = "⚠ Ko'p sotiladi, marja past — narx yoki bonusni ko'rib chiqing";
    else if (gm != null && gm < 1 && r[9] > 0) note = "⚠ GMROI 1 dan past — qoldiq pulini oqlamayapti";
    return `<button class="tvit" data-tvp="${r[0]}"><span class="t"><b>${esc(r[1])}${tg(r[7])}${r[13] ? `<span class="tvt tX">matritsada ${r[13]}</span>` : ''}</b><b class="num">${r[4] ? tvMoney(r[4]) : '0'}</b></span>
      <span class="m4"><span>marja<b class="${mp != null && mp < 5 ? 'bad' : ''}">${mp == null ? '—' : nf1.format(mp) + '%'}</b></span><span>GMROI<b class="${gm != null && gm < 1 ? 'bad' : ''}">${gm == null ? '—' : nf1.format(gm)}</b></span>
      <span>qoldiq<b>${r[9] ? tvMoney(r[9]) : '—'}</b></span><span>${r[12] != null ? 'sotuvsiz' : 'kunga'}<b class="${r[12] != null ? 'bad' : ''}">${r[12] != null ? (r[12] < 0 ? '∞' : r[12] + ' kun') : r[11] == null ? '—' : nf0.format(Math.round(r[11]))}</b></span></span>
      ${note ? `<span class="tvn">${note}</span>` : ''}</button>`; };
  host.innerHTML = `<div class="flhd">${tvPerBtn()}<span class="hint">${dm(d.from)}–${dm(d.to)} · ${d.days} kun</span></div>
    <div class="tvk3"><div><span>SKU (qoldiq yoki savdo)</span><b>${nf0.format(R.length)}</b><span>sotilgan ${nf0.format(sold.length)}</span></div>
      <div><span>A guruh</span><b>${nf0.format(A.length)} SKU</b><span>savdoning 80%</span></div>
      <div><span class="bad">O'lik qoldiq</span><b class="bad">${nf0.format(dead.length)} SKU</b><span>${tvMoney(deadV)} · ${TV_DEAD} kun sotuvsiz</span></div></div>
    ${abc}
    <div class="tvch">${chips.map(([k, l]) => `<button data-tf="${k}" aria-pressed="${TV.f === k}">${l}</button>`).join('')}${TV.cell ? `<button class="x" id="tvCx">✕ ${TV.cell}</button>` : ''}</div>
    ${L.length ? `<div class="ablock">${L.slice(0, TV.lim).map(item).join('')}${L.length > TV.lim ? `<button class="more" id="tvMore">yana ${L.length - TV.lim} ta</button>` : ''}</div>` : `<div class="card"><div class="empty">Bu guruhda SKU yo'q</div></div>`}
    <button class="btn mxzx" id="tvX">⬇ Excel — botga yuborish (${R.length} SKU)</button>
    <div class="hint">ABC — davr savdosi va marjasining 80% / 95% chegarasi. GMROI — yillik marja ÷ o'rtacha qoldiq (tannarxda): 1 dan past — qoldiq pulini oqlamayapti. O'lik — qoldig'i bor, ${TV_DEAD} kun sotilmagan. Matritsada sotilmayapti — kamida 5 filial matritsasida, yarmidan ko'pida ${TV_DEAD} kun savdo yo'q. Qoldiq — filial tannarxi + ombor (A narx × kurs).</div>`;
  tvPerWire(host);
  host.querySelectorAll('[data-cell]').forEach(b => b.onclick = () => { TV.cell = TV.cell === b.dataset.cell ? null : b.dataset.cell; TV.lim = 40; tvAssort(host); });
  host.querySelectorAll('[data-tf]').forEach(b => b.onclick = () => { TV.f = b.dataset.tf; TV.lim = 40; tvAssort(host); });
  const cx = $('tvCx'); if (cx) cx.onclick = () => { TV.cell = null; tvAssort(host); };
  const mo = $('tvMore'); if (mo) mo.onclick = () => { TV.lim += 60; tvAssort(host); };
  host.querySelectorAll('[data-tvp]').forEach(b => b.onclick = () => qCard(+b.dataset.tvp));
  const x = $('tvX');
  if (x) x.onclick = async () => { const t0 = x.textContent; x.disabled = true; x.textContent = '⏳ Tayyorlanmoqda…';
    try { await api('assort/export', {...filters(), period: TV.per}); x.textContent = '✅ Botga yuborildi'; } catch (e) { x.textContent = '❌ ' + e.message; }
    setTimeout(() => { x.disabled = false; x.textContent = t0; }, 4000); };
}
const TV_DEAD = 60;
function tvPrice(host) {
  const d = TV.pr, I = d.items;
  const sgn = (v, f) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${f(Math.abs(v))}`;
  const dSum = I.reduce((a, i) => a + (i.aa - i.ab) * i.na, 0), mSum = I.reduce((a, i) => a + (i.ma - i.mb) * i.na, 0);
  const up = I.filter(i => i.ch > 0).length, dn = I.length - up;
  const L = I.filter(i => TV.pf === 'all' || (TV.pf === 'dn' ? i.ch < 0 : TV.pf === 'up' ? i.ch > 0 : i.verdict === 'bad'));
  const V = {good: ['g2', '✅ foydali'], bad: ['r', '❌ zararli'], shaky: ['y', '⚠ ishonchsiz'], flat: ['', "≈ o'zgarmadi"]};
  const pc = (a, b) => (b > 0 ? (a / b - 1) * 100 : null);
  const cls = v => (v == null ? '' : v > 0 ? 'gd' : v < 0 ? 'bd' : '');
  const box = (l, b, a, f, dv, dvTxt) => `<span>${l}<b>${f(b)} → ${f(a)}</b><em class="${cls(dv)}">${dvTxt}</em></span>`;
  const mpB = i => (i.ab ? i.mb / i.ab * 100 : 0), mpA = i => (i.aa ? i.ma / i.aa * 100 : 0);
  const mln = v => nf1.format(v / 1e6);
  const item = i => { const q = pc(i.qa, i.qb), a = pc(i.aa, i.ab), m = pc(i.ma, i.mb), pp = mpA(i) - mpB(i), op = TV.open === i.pid;
    const why = i.verdict === 'shaky' ? `⚠ keyingi davrda qoldig'i bor filiallar ${i.cov_b} → ${i.cov_a} — natijaga OOS ta'sir qilgan bo'lishi mumkin`
      : i.verdict === 'bad' && i.ch < 0 ? "arzonlashtirish savdoni yetarli oshirmadi — narxni qaytarishni ko'rib chiqing"
      : i.verdict === 'bad' ? 'qimmatlashtirish savdoni tushirdi — marja summasi kamaydi' : '';
    return `<button class="tvit" data-prp="${i.pid}"><span class="t"><b>${esc(i.name)}</b><span class="qp2 ${V[i.verdict][0]}">${V[i.verdict][1]}</span></span>
      <span class="tvn0">${dm(i.date)} · narx <b>${nf0.format(i.pb)} → ${nf0.format(i.pa)}</b> <em class="${i.ch < 0 ? 'bd' : 'gd'}">${sgn(i.ch * 100, x => nf1.format(x))}%</em></span>
      <span class="m4 pr">${box('dona/kun', i.qb, i.qa, x => nf1.format(x), q, q == null ? '' : sgn(q, x => nf0.format(x)) + '%')}${box('savdo/kun', i.ab, i.aa, mln, a, a == null ? '' : sgn(a, x => nf0.format(x)) + '%')}
        ${box('marja %', mpB(i), mpA(i), x => nf1.format(x), pp, sgn(pp, x => nf1.format(x)) + ' pp')}${box('marja/kun', i.mb, i.ma, mln, m, m == null ? '' : sgn(m, x => nf0.format(x)) + '%')}</span>
      <span class="tvn">${i.el != null ? `elastiklik ${nf1.format(i.el)} · ` : ''}oldin ${i.nb} kun · keyin ${i.na} kun${why ? '<br>' + why : ''}</span>
      ${op ? `<span class="tvchart" data-prc="${i.pid}"></span>` : ''}</button>`; };
  host.innerHTML = `<div class="flhd">${tvPerBtn()}<span class="hint">${dm(d.from)}–${dm(d.to)}</span></div>
    <div class="tvk3"><div><span>Narxi o'zgardi</span><b>${nf0.format(I.length)} SKU</b><span>▲ ${up} · ▼ ${dn}</span></div>
      <div><span>Savdoga ta'sir</span><b class="${dSum >= 0 ? 'good' : 'bad'}">${sgn(dSum, smoney)}</b><span>keyingi kunlar jami</span></div>
      <div><span>Marjaga ta'sir</span><b class="${mSum >= 0 ? 'good' : 'bad'}">${sgn(mSum, smoney)}</b><span>keyingi kunlar jami</span></div></div>
    <div class="tvch">${[['all', 'Hammasi'], ['dn', '▼ Arzonlashgan'], ['up', '▲ Qimmatlashgan'], ['bad', '❌ Zararli']].map(([k, l]) => `<button data-pf="${k}" aria-pressed="${TV.pf === k}">${l}</button>`).join('')}</div>
    ${L.length ? `<div class="ablock">${L.map(item).join('')}</div>` : `<div class="card"><div class="empty">${I.length ? "Bu guruhda SKU yo'q" : "Bu davrda narxi barqaror o'zgargan SKU topilmadi"}</div></div>`}
    <div class="hint">Narx — kunlik o'rtacha sotuv narxi (savdo ÷ dona, bonussiz); kamida 3% va 5 savdo kunidan ortiq barqaror o'zgarish. Oldin / keyin — o'zgarishgacha 14 kun va keyingi kunlar (ko'pi 14), kunlik o'rtacha (savdosiz kunlar ham hisobda); savdo/kun va marja/kun — mln so'm. Ta'sir — (keyin − oldin) × keyingi kunlar soni. SKU'ni bossangiz — kunlik narx va savdo grafigi.</div>`;
  tvPerWire(host);
  host.querySelectorAll('[data-pf]').forEach(b => b.onclick = () => { TV.pf = b.dataset.pf; tvPrice(host); });
  host.querySelectorAll('[data-prp]').forEach(b => b.onclick = e => { if (e.target.closest('.tvchart')) return; const k = +b.dataset.prp; TV.open = TV.open === k ? null : k; tvPrice(host); });
  const ch = host.querySelector('[data-prc]');
  if (ch) { const i = I.find(x => x.pid === +ch.dataset.prc), S = i.series;
    mxChart(ch, {dates: S.map(x => x[0]), line: S.map(x => x[1]), bars: S.map(x => x[2]), h: 150, label: 'Narx va savdo',
      fmtAx: t => nf1.format(t / 1e6) + 'm', tip: k => `${dm(S[k][0])} · narx ${nf0.format(S[k][1])} · ${nf1.format(S[k][2])} dona`}); }
}

// ---------------------------------------------------------------- boshqaruv
$('catBtn').onclick = openCatSheet;
$('perBtn').onclick = openPeriodSheet;
$('filBtn').onclick = openFilterSheet;
$('topFil').onclick = openFilterSheet;
const reloadQirqim = () => { STALE.Qirqim = true; loadTab('Qirqim'); };
$('rowsDim').onchange = e => { st.rows = e.target.value; if (st.cols === st.rows) st.cols = ''; st.showAll = false; reloadQirqim(); };
$('colsDim').onchange = e => { st.cols = e.target.value === st.rows ? '' : e.target.value; st.showAll = false; reloadQirqim(); };
$('sortBy').onchange = e => { st.sort = e.target.value; resetTree(); reloadQirqim(); };
$('treeBy').onchange = e => { st.treeBy = e.target.value; resetTree(); reloadQirqim(); };
document.querySelectorAll('#brMode button').forEach(b => b.onclick = () => { if (st.mode === b.dataset.m) return; st.mode = b.dataset.m; resetTree(); renderBreakdown(); reloadQirqim(); });
function syncBack() {
  const nb = $('navBack');
  if (nb) {
    const prev = NAV.length ? allScopes().find(c => c.key === NAV[NAV.length - 1].cat) : null;
    nb.hidden = !prev || VIEW !== 'analytics';
    if (prev) nb.textContent = `‹ ${prev.name}`;
  }
  if (!(tg && tg.BackButton)) return;
  const qd = (typeof QS !== 'undefined' && QS.detail && TAB === 'Qoldiq') || (typeof MX !== 'undefined' && MX.br && TAB === 'Matritsa');
  (sheetOpen() || VIEW === 'upload' || qd || (NAV.length && VIEW === 'analytics')) ? tg.BackButton.show() : tg.BackButton.hide();
}
function navBack() {
  const p = NAV.pop(); if (!p) return;
  st.cat = p.cat; st.f = p.f; st.aExpand = {}; st.aOpen = null; st.rows = 'region'; st.cols = ''; LIST_ALL = false;
  resetView(); syncBack(); load().then(() => window.scrollTo(0, p.y || 0));
}
$('navBack').onclick = navBack;
if (tg && tg.BackButton) tg.BackButton.onClick(() => {
  if (sheetOpen()) closeSheet(); else if (VIEW === 'upload') setView('analytics');
  else if (TAB === 'Qoldiq' && QS.detail) closeDetail(); else if (TAB === 'Matritsa' && MX.br) mxBack();
  else if (NAV.length) navBack(); });
document.querySelectorAll('#chartMetric button').forEach(b => b.onclick = () => {
  st.chartMetric = b.dataset.m;
  document.querySelectorAll('#chartMetric button').forEach(x => x.setAttribute('aria-pressed', x === b));
  renderChart();
});
let rz; window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => { if (TAB === 'Umumiy') renderChart(); }, 150); });


// ---------------------------------------------------------------- REJA: yillik reja va bajarilishi
const MONTHS = ['Yanvar', 'Fevral', 'Mart', 'Aprel', 'May', 'Iyun', 'Iyul', 'Avgust', 'Sentabr', 'Oktabr', 'Noyabr', 'Dekabr'];
const MSHORT = ['Yan', 'Fev', 'Mar', 'Apr', 'May', 'Iyn', 'Iyl', 'Avg', 'Sen', 'Okt', 'Noy', 'Dek'];
const PL = {data: null, year: null, mode: 'month', metric: 'amount', month: null, loading: false};
const dim = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();          // m: 0..11
const plCls = p => (p == null ? 'flat' : p >= 100 ? 'up' : p >= 95 ? 'warn' : 'down');
const plCol = p => (p == null ? 'var(--so)' : p >= 100 ? 'var(--good)' : p >= 95 ? 'var(--s4)' : 'var(--bad)');
const plPill = p => `<span class="pill ${plCls(p)}">${p == null ? '—' : pct(p)}</span>`;
const sum = a => a.reduce((s, v) => s + (v || 0), 0);
// o'tgan kunlar: oyning nechta kuni uchun fakt bor — [data_from, data_to] oralig'ida
// (bazada ma'lumot yil o'rtasidan boshlansa, undan oldingi oylar rejasi hisobga olinmaydi)
function elapsed(y, m) {
  const to = PL.data.data_to, fr = PL.data.data_from; if (!to) return 0;
  const a = `${y}-${String(m + 1).padStart(2, '0')}-01`, b = `${y}-${String(m + 1).padStart(2, '0')}-${String(dim(y, m)).padStart(2, '0')}`;
  const lo = fr && fr > a ? fr : a, hi = to < b ? to : b;
  return hi < lo ? 0 : diffDays(lo, hi) + 1;
}
// bitta qator (kategoriya / guruh / jami) uchun tanlangan rejimdagi hisob
function plCalc(c) {
  const y = PL.year, pk = PL.metric === 'gross' ? 'plan_gross' : 'plan_amount', fk = PL.metric === 'gross' ? 'fact_gross' : 'fact_amount';
  const P = c[pk], F = c[fk];
  const hasPlan = P.some(v => v != null);
  if (PL.mode === 'month') {
    const m = PL.month, e = elapsed(y, m), D = dim(y, m), full = P[m];
    const per = full != null ? full * e / D : null, fact = F[m] || 0;
    return {hasPlan: full != null, full, per, fact, pct: per ? fact / per * 100 : null, fullPct: full ? fact / full * 100 : null,
            expPct: e / D * 100, forecast: e ? fact / e * D : null, need: e < D && full != null ? Math.max(0, full - fact) / (D - e) : null,
            nowDaily: e ? fact / e : null, factAmt: c.fact_amount[m] || 0, planAmt: c.plan_amount[m],
            factG: c.fact_gross[m] || 0, planG: c.plan_gross[m]};
  }
  let per = 0, fact = 0, elD = 0, perA = 0, perG = 0, fA = 0, fG = 0;
  for (let m = 0; m < 12; m++) {
    const e = elapsed(y, m), D = dim(y, m);
    if (!e) continue;
    per += (P[m] || 0) * e / D; fact += F[m] || 0; elD += e;
    perA += (c.plan_amount[m] || 0) * e / D; perG += (c.plan_gross[m] || 0) * e / D;
    fA += c.fact_amount[m] || 0; fG += c.fact_gross[m] || 0;
  }
  const full = hasPlan ? sum(P) : null, yd = (y % 4 === 0 ? 366 : 365);
  const base = {hasPlan, full, per: hasPlan ? per : null, fact, factAmt: fA, planAmt: perA, factG: fG, planG: perG,
                forecast: elD ? fact / elD * yd : null, expPct: full ? per / full * 100 : null, fullPct: full ? fact / full * 100 : null};
  base.pct = PL.mode === 'year' ? base.fullPct : (base.per ? fact / base.per * 100 : null);
  return base;
}
// bugungi tugallanmagan kun shu tanlangan davrga tegishlimi
const plPartialOn = () => { const p = PL.data && PL.data.partial; if (!p || +p.slice(0, 4) !== PL.year) return false;
  return PL.mode !== 'month' || +p.slice(5, 7) - 1 === PL.month; };
function plSumRows(rows, name) {
  const z = () => Array(12).fill(null);
  const o = {name, plan_amount: z(), plan_gross: z(), fact_amount: Array(12).fill(0), fact_gross: Array(12).fill(0),
             today_amount: sum(rows.map(c => c.today_amount)), today_gross: sum(rows.map(c => c.today_gross))};
  for (const c of rows) for (let m = 0; m < 12; m++) {
    for (const k of ['plan_amount', 'plan_gross']) if (c[k][m] != null) o[k][m] = (o[k][m] || 0) + c[k][m];
    o.fact_amount[m] += c.fact_amount[m] || 0; o.fact_gross[m] += c.fact_gross[m] || 0;
  }
  return o;
}
function ring(p, size = 84, sub = '') {
  const r = size / 2 - 7, C = 2 * Math.PI * r, d = C * Math.min(p || 0, 100) / 100, c = size / 2;
  return `<svg class="ring" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" role="img" aria-label="Bajarilish ${pct(p)}">
    <circle cx="${c}" cy="${c}" r="${r}" stroke="var(--card-2)" stroke-width="9" fill="none"/>
    <circle cx="${c}" cy="${c}" r="${r}" stroke="${plCol(p)}" stroke-width="9" fill="none" stroke-linecap="round" stroke-dasharray="${d.toFixed(1)} ${C.toFixed(1)}" transform="rotate(-90 ${c} ${c})"/>
    <text class="rt" x="${c}" y="${c + (sub ? 2 : 5)}" text-anchor="middle" style="font-size:${(size * (p != null && p >= 100 ? .15 : .165)).toFixed(1)}px">${p == null ? '—' : nf1.format(p) + '%'}</text>
    ${sub ? `<text class="rs" x="${c}" y="${c + 15}" text-anchor="middle">${sub}</text>` : ''}</svg>`;
}
function periodLabel() {
  const y = PL.year;
  if (PL.mode === 'month') return `${MONTHS[PL.month]} ${y}`;
  const to = PL.data.data_to;
  const last = to && +to.slice(0, 4) === y ? dm(to) : '31.12';
  return PL.mode === 'ytd' ? `01.01–${last} ${y}` : `${y} yil`;
}
function plChart(total) {
  const y = PL.year, pk = PL.metric === 'gross' ? 'plan_gross' : 'plan_amount', fk = PL.metric === 'gross' ? 'fact_gross' : 'fact_amount';
  const P = total[pk], F = total[fk];
  const W = 360, H = 170, L = 30, B = 22, T = 8;
  const max = Math.max(...P.map(v => v || 0), ...F, 1);
  const step = niceStep(max / 3), top = Math.ceil(max / step) * step;
  const yy = v => T + (H - T - B) * (1 - v / top), bw = (W - L) / 12;
  let g = '';
  for (let v = 0; v <= top + 1; v += step) g += `<line x1="${L}" x2="${W}" y1="${yy(v)}" y2="${yy(v)}" stroke="var(--line)" ${v ? 'stroke-dasharray="2 3"' : ''}/><text class="ax" x="${L - 4}" y="${yy(v) + 3}" text-anchor="end">${nf0.format(v / 1e9)}</text>`;
  for (let m = 0; m < 12; m++) {
    const x = L + m * bw, e = elapsed(y, m), D = dim(y, m);
    if (P[m]) g += `<rect x="${x + 3}" y="${yy(P[m])}" width="${bw - 6}" height="${yy(0) - yy(P[m])}" rx="3" fill="var(--card-2)" stroke="var(--line)"/>`;
    if (F[m]) { const pp = P[m] ? F[m] / (P[m] * e / D) * 100 : null;
      g += `<rect x="${x + 7}" y="${yy(F[m])}" width="${bw - 14}" height="${yy(0) - yy(F[m])}" rx="2" fill="${P[m] ? plCol(pp) : 'var(--accent)'}"><title>${MONTHS[m]}: fakt ${money(F[m])}${P[m] ? ` · reja ${money(P[m])} · ${pct(pp)}` : ''}</title></rect>`; }
    g += `<text class="ax" x="${x + bw / 2}" y="${H - 7}" text-anchor="middle" ${PL.mode === 'month' && m === PL.month ? 'style="font-weight:700;fill:var(--ink)"' : ''}>${MSHORT[m]}</text>`;
  }
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Oylar bo'yicha reja va fakt">${g}</svg>`;
}
function renderPlanCtl() {
  const d = PL.data;
  const yrs = d.years.length > 1 ? `<select id="plYear" aria-label="Yil">${d.years.map(y => `<option ${y === PL.year ? 'selected' : ''}>${y}</option>`).join('')}</select>` : `<span class="tchip">${PL.year}</span>`;
  const mon = PL.mode === 'month' ? `<select id="plMon" aria-label="Oy">${MONTHS.map((n, i) => `<option value="${i}" ${i === PL.month ? 'selected' : ''}>${n}</option>`).join('')}</select>` : '';
  $('plCtl').innerHTML = `${yrs}<span class="mseg" id="plMode"><button data-v="month" aria-pressed="${PL.mode === 'month'}">Oy</button><button data-v="ytd" aria-pressed="${PL.mode === 'ytd'}">Yil boshidan</button><button data-v="year" aria-pressed="${PL.mode === 'year'}">Yil</button></span>${mon}
    <span class="mseg" id="plMet"><button data-v="amount" aria-pressed="${PL.metric === 'amount'}">Savdo</button><button data-v="gross" aria-pressed="${PL.metric === 'gross'}">Gross</button></span>`;
  const y = $('plYear'); if (y) y.onchange = () => loadPlan(+y.value);
  const m = $('plMon'); if (m) m.onchange = () => { PL.month = +m.value; renderPlan(); };
  $('plMode').querySelectorAll('button').forEach(b => b.onclick = () => { PL.mode = b.dataset.v; renderPlan(); });
  $('plMet').querySelectorAll('button').forEach(b => b.onclick = () => { PL.metric = b.dataset.v; renderPlan(); });
}
function renderPlan() {
  const host = $('plBody'), d = PL.data;
  if (!d) return;
  if (!d.cats.length) {
    $('plCtl').innerHTML = '';
    host.innerHTML = `<div class="card"><div class="empty">Reja hali yuklanmagan.<br>${META.can_upload ? "«📥» bo'limidan reja faylini yuklang: Гурух | Категория | январь … декабрь | Жами, sarlavha ustida yil. Gross marja rejasi — shu formatda «Маржа» nomli ikkinchi varaqda." : 'Administrator reja faylini yuklashini kuting.'}</div></div>`;
    return;
  }
  renderPlanCtl();
  const isG = PL.metric === 'gross';
  if (isG && !d.cats.some(c => c.plan_gross.some(v => v != null))) {
    host.innerHTML = `<div class="card"><div class="empty">Gross marja rejasi yuklanmagan — reja faylida «Маржа» nomli varaq qo'shing (format xuddi savdo varag'idek).</div></div>`;
    return;
  }
  // spravochnikda yo'q kategoriyalarning fakti yo'q — jami va guruh bajarilishiga qo'shilmaydi, alohida ko'rsatiladi
  const live = d.cats.filter(c => c.in_db), orphan = d.cats.filter(c => !c.in_db);
  if (!live.length) { host.innerHTML = `<div class="card"><div class="empty">Rejadagi kategoriyalar tovar spravochnigida hali yo'q — fakt chiqishi uchun spravochnikni yuklang.</div></div>`; return; }
  const groups = {};
  live.forEach(c => (groups[c.grp] = groups[c.grp] || []).push(c));
  const gnames = Object.keys(groups).sort();
  const total = plSumRows(live, 'Jami'), T = plCalc(total);
  const mode = PL.mode, perWord = mode === 'year' ? 'yillik reja' : 'davr rejasi';
  const fullWord = mode === 'month' ? 'oylik' : 'yillik';
  const grossLine = c => {
    const fp = c.factAmt ? c.factG / c.factAmt * 100 : null, pp = c.planAmt && c.planG ? c.planG / c.planAmt * 100 : null;
    return fp == null && pp == null ? '' : `gross ${pct(fp)}${pp != null ? ` · reja ${pct(pp)}` : ''}`;
  };
  const head = `<div class="card"><div class="sh"><span class="label">${esc(periodLabel())} · ${esc(gnames.join(' + '))} · ${isG ? 'gross marja' : 'savdo'}</span>
      ${T.expPct != null && mode !== 'ytd' ? `<span class="pill warn">kutilgan ${pct(T.expPct)}</span>` : ''}</div>
    <div class="plh">${ring(T.pct, 72, mode === 'year' ? 'yillikdan' : 'bajarildi')}
      <div class="tx"><span class="v">${money(T.fact)}</span>
        <span class="p">${mode === 'year' ? `yillik reja <b>${money(T.full)}</b> · davrgacha ${money(T.per)}` : `${perWord} <b>${money(T.per)}</b> · ${fullWord} ${money(T.full)}`}</span>
        ${T.forecast != null ? `<span class="p">prognoz <b>${money(T.forecast)}</b>${T.full ? ` (${pct(T.forecast / T.full * 100)})` : ''}</span>` : ''}
        ${mode === 'month' && T.need != null ? `<span class="p">kunlik kerak <b>${money(T.need)}</b> · hozir ${money(T.nowDaily)}</span>` : ''}
        ${mode !== 'month' && mode !== 'year' && T.full ? `<span class="p">yillik rejaning <b>${pct(T.fullPct)}</b> · kutilgan ${pct(T.expPct)}</span>` : ''}
        ${isG ? `<span class="p">${grossLine(T)}</span>` : ''}
        ${plPartialOn() ? `<span class="p plpart">⏳ bugun (${dm(d.partial)}) hozircha <b>${money(isG ? total.today_gross : total.today_amount)}</b> — kun tugamagan, hisobga kirmagan</span>` : ''}
        ${mode !== 'month' && d.data_from && d.data_from > `${PL.year}-01-01` && d.data_from.slice(0, 4) == PL.year ? `<span class="hint">⚠ bazada savdo ${dm(d.data_from)} dan bor — davr rejasi shu kundan hisoblandi</span>` : ''}</div></div></div>`;
  const gcards = `<div class="plgs">${gnames.map(g => { const c = plCalc(plSumRows(groups[g], g));
    return `<div class="plg ${gnames.length === 1 ? 'solo' : ''}">${ring(c.pct, 80)}<b>${esc(g)}</b>
      <span class="p">${money(c.fact)} / ${money(mode === 'year' ? c.full : c.per)}</span>
      <span class="p">${isG ? grossLine(c) : `gross ${pct(c.factAmt ? c.factG / c.factAmt * 100 : null)}${c.planAmt && c.planG ? ` · reja ${pct(c.planG / c.planAmt * 100)}` : ''}`}</span></div>`; }).join('')}</div>`;
  const chart = `<div class="card plc"><div class="sh"><span class="label">Oylar bo'yicha · mlrd so'm</span><span class="hint">kulrang — reja</span></div>${plChart(total)}
    <div class="legend"><span><i style="background:var(--good)"></i>≥100%</span><span><i style="background:var(--s4)"></i>95–100%</span><span><i style="background:var(--bad)"></i>&lt;95%</span></div></div>`;
  const col3 = mode === 'year' ? 'Yillik reja' : 'Davr reja';
  const bn = v => (v == null ? '—' : nf2.format(v / 1e9));      // jadvalda — mlrd so'm
  const row = (c, cls, nameHtml) => `${nameHtml}<span class="${cls}">${c.hasPlan ? bn(mode === 'year' ? c.full : c.per) : '—'}</span><span class="${cls}"><b>${bn(c.fact)}</b>${isG && c.factAmt ? `<span class="s2">${pct(c.factG / c.factAmt * 100)}</span>` : ''}</span><span class="${cls}">${c.hasPlan ? plPill(c.pct) : '—'}</span>`;
  let rows = '';
  for (const g of gnames) {
    rows += row(plCalc(plSumRows(groups[g], g)), 'g', `<span class="n g">${esc(g)}</span>`);
    for (const c of groups[g])
      rows += row(plCalc(c), '', `<button class="n" data-cid="${c.id}" title="Kategoriya ko'rsatkichlariga o'tish">${esc(c.name)}</button>`);
  }
  rows += row(T, 'g', `<span class="n g">Jami</span>`);
  const table = `<div class="card"><div class="sh"><span class="label">Kategoriyalar · ${isG ? 'gross marja' : 'savdo'}</span><span class="hint">bosilsa — kategoriyaga o'tadi</span></div>
    <div class="plt"><span class="n h">Kategoriya</span><span class="h">${col3}</span><span class="h">Fakt</span><span class="h">%</span>${rows}</div>
    <span class="hint">summalar — mlrd so'm</span>
    ${orphan.length ? `<span class="hint">⚠ Rejada bor, tovar spravochnigida yo'q (fakt yo'q, jamiga qo'shilmadi): ${orphan.map(c => `${esc(c.name)} (${esc(c.grp)}, ${PL.mode === 'month' ? MONTHS[PL.month].toLowerCase() : 'yillik'} reja ${money(PL.mode === 'month' ? c[isG ? 'plan_gross' : 'plan_amount'][PL.month] : sum(c[isG ? 'plan_gross' : 'plan_amount']))})`).join(', ')}</span>` : ''}</div>`;
  const note = `<p class="foot">Davr rejasi = oylik reja × o'tgan kunlar / oy kunlari (ma'lumot ${dm(d.data_to)} gacha${d.partial ? `; bugungi ${dm(d.partial)} — kun tugamagani uchun hisobga kirmagan` : ''}). Bajarilish = fakt / davr rejasi.
    Prognoz — hozirgi o'rtacha kunlik sur'at bilan. Reja oy × kategoriya bo'yicha, shuning uchun hudud/brend filtrlari bu yerda qo'llanmaydi.</p>`;
  host.innerHTML = head + `<div class="card dyn pldaily" id="plDaily"></div>` + (gnames.length > 1 ? gcards : '') + chart + table + note;
  plDaily(live);
  stockPlanCard(host);                       // qoldiq rejaga yetadimi (joriy oy, savdo)
  host.querySelectorAll('button[data-cid]').forEach(b => b.onclick = () => {
    const c = META.categories.find(x => String(x.id) === b.dataset.cid); if (!c) return;
    goCategory(c); setTab('Umumiy');
  });
}
// ---------------------------------------------------------------- reja: kunlik chart (tanlangan oy)
Object.assign(PL, {dm: 'd', dd: {}});
async function plDaily(live) {
  const box = $('plDaily'); if (!box || !PL.data) return;
  const d = PL.data, y = PL.year, m = PL.month, D = dim(y, m), e = elapsed(y, m), isG = PL.metric === 'gross';
  const total = plSumRows(live, 'Jami'), full = total[isG ? 'plan_gross' : 'plan_amount'][m];
  const head = `<div class="sh"><h2>Kunlik dinamika</h2><div class="seg mini" id="plDm">${[['d', 'Kunlik'], ['c', 'Jamlanma']]
    .map(([k, l]) => `<button data-v="${k}" aria-pressed="${PL.dm === k}">${l}</button>`).join('')}</div></div>`;
  const wire = () => box.querySelectorAll('#plDm [data-v]').forEach(b => b.onclick = () => { if (PL.dm === b.dataset.v) return; PL.dm = b.dataset.v; plDaily(live); });
  if (full == null) { box.innerHTML = head + `<div class="empty">${MONTHS[m]} uchun ${isG ? 'gross ' : ''}reja yo'q</div>`; wire(); return; }
  const mm = String(m + 1).padStart(2, '0'), from = `${y}-${mm}-01`;
  const to = e ? (d.data_to < `${y}-${mm}-${String(D).padStart(2, '0')}` ? d.data_to : `${y}-${mm}-${String(D).padStart(2, '0')}`) : null;
  const ids = live.map(c => c.id).sort((a, b) => a - b);
  const pday = d.partial && d.partial.slice(0, 7) === `${y}-${mm}` ? d.partial : null;
  const toF = pday || to;
  const key = [y, m, st.cur, ids.join(','), toF].join('|');
  if (toF && !PL.dd[key]) {
    box.innerHTML = head + `<div class="chartwrap"><div class="empty">Yuklanmoqda…</div></div>`; wire();
    try {
      const r = await api('daily', {scope: 'a:', category_ids: ids, date_from: from, date_to: toF, compare: 'none', cur: st.cur});
      PL.dd[key] = r.series;
    } catch (err) { if ($('plDaily') === box) box.querySelector('.chartwrap').innerHTML = `<div class="errbox">${esc(err.message)}</div>`; return; }
    if ($('plDaily') !== box || PL.data !== d || PL.month !== m) return;
  }
  const ser = toF ? PL.dd[key] : [];
  const pi = pday ? +pday.slice(8, 10) - 1 : -1;                         // bugun (tugallanmagan) — alohida
  const all = [...Array(D)].map((_, i) => { const s = ser.find(p => +p.date.slice(8, 10) === i + 1); return s ? (isG ? s.margin : s.amount) : null; });
  const today = pi >= 0 ? all[pi] || 0 : null;
  const fact = all.map((v, i) => (i === pi ? null : v));
  const nf = fact.reduce((n, v, i) => (v != null ? i + 1 : n), 0);          // oxirgi faktli kun
  const per = full / D, got = sum(fact.slice(0, nf));
  const need = nf < D ? Math.max(0, full - got) / (D - nf) : null;
  const usd = st.cur === 'usd', div = usd ? 1e3 : 1e9, unit = usd ? 'ming $' : "mlrd so'm";
  const cum = PL.dm === 'c';
  let c = 0; const cf = fact.map(v => (v == null ? null : (c += v)));
  const fc = nf ? got / nf * D : null;
  const W = Math.max(280, box.clientWidth - 28 || 340), H = 190, L = 40, R = 12, T = 12, Bm = 22;
  const x = i => L + (W - L - R) * (i + 0.5) / D;
  const vals = cum ? [full, fc || 0, got + (today || 0)] : [...fact.map(v => v || 0), per, need || 0, today || 0];
  const step = niceStep(Math.max(...vals, 1) / 4), hi = Math.ceil(Math.max(...vals, 1) / step) * step;
  const yy = v => T + (H - T - Bm) * (1 - v / hi);
  const ax = v => { const t = v / div; return t >= 10 || t === 0 ? nf0.format(t) : nf1.format(t); };
  let g = '';
  for (let v = 0; v <= hi + step / 2; v += step) g += `<line x1="${L}" x2="${W - R}" y1="${yy(v)}" y2="${yy(v)}" stroke="var(--line)" stroke-width="1" ${v ? 'stroke-dasharray="2 3"' : ''}/>
    <text x="${L - 5}" y="${yy(v) + 4}" text-anchor="end" font-size="10" fill="var(--muted)">${ax(v)}</text>`;
  [1, 5, 10, 15, 20, 25, D].forEach(dd => { if (dd <= D && (dd === D || D - dd >= 3)) g += `<text x="${x(dd - 1)}" y="${H - 6}" text-anchor="middle" font-size="10" fill="var(--muted)">${String(dd).padStart(2, '0')}.${mm}</text>`; });
  let body = '', leg = '', sub = '';
  if (!cum) {
    const bw = (W - L - R) / D * 0.66;
    body = `<defs><pattern id="plHatch" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
        <rect width="4" height="4" fill="var(--accent)" fill-opacity=".15"/><line x1="0" y1="0" x2="0" y2="4" stroke="var(--accent)" stroke-width="1.6"/></pattern></defs>` + fact.map((v, i) => i === pi
      ? `<rect x="${x(i) - bw / 2}" y="${yy(today)}" width="${bw}" height="${Math.max(1, H - Bm - yy(today))}" rx="1.5" fill="url(#plHatch)"/>`
      : v != null
      ? `<rect x="${x(i) - bw / 2}" y="${yy(v)}" width="${bw}" height="${Math.max(0, H - Bm - yy(v))}" rx="1.5" fill="${v >= per ? 'var(--good)' : 'var(--s4)'}"/>`
      : `<rect x="${x(i) - bw / 2}" y="${yy(per)}" width="${bw}" height="${H - Bm - yy(per)}" rx="1.5" fill="var(--line)" fill-opacity=".7"/>`).join('')
      + `<line x1="${L}" x2="${W - R}" y1="${yy(per)}" y2="${yy(per)}" stroke="var(--ink)" stroke-width="1.5" stroke-dasharray="5 3"/>`
      + (need != null && nf ? `<line x1="${x(nf) - bw}" x2="${W - R}" y1="${yy(need)}" y2="${yy(need)}" stroke="var(--bad)" stroke-width="1.6"/>` : '');
    leg = `<span><i style="background:var(--good);height:8px"></i>≥ kunlik reja</span><span><i style="background:var(--s4);height:8px"></i>kam</span>${pi >= 0 ? `<span><i style="background:var(--accent);opacity:.45;height:8px"></i>bugun (to'liq emas)</span>` : ''}
      <span><i style="background:var(--ink)"></i>kunlik reja ${money(per)}</span>${need != null && nf ? `<span><i style="background:var(--bad)"></i>kerak ${money(need)}</span>` : ''}`;
    sub = `${MONTHS[m]} · ${unit} · ustunni bossangiz — kun: fakt / reja`;
  } else {
    const P = (a, o = 0) => a.map((v, i) => `${i ? 'L' : 'M'}${x(i + o).toFixed(1)},${yy(v).toFixed(1)}`).join('');
    const cp = [...Array(D)].map((_, i) => per * (i + 1)), cfv = cf.slice(0, nf);
    body = `<path d="${P(cp)}" fill="none" stroke="var(--ink)" stroke-width="1.5" stroke-dasharray="5 3"/>`;
    if (nf) {
      body += `<path d="${P(cfv)}L${x(nf - 1)},${yy(0)}L${x(0)},${yy(0)}Z" fill="var(--accent)" fill-opacity=".1"/>
        <path d="${P(cfv)}" fill="none" stroke="var(--accent)" stroke-width="2.4" stroke-linejoin="round"/>
        <circle cx="${x(nf - 1)}" cy="${yy(got)}" r="4" fill="var(--accent)" stroke="var(--card)" stroke-width="2"/>`;
      if (pi >= 0) body += `<circle cx="${x(pi)}" cy="${yy(got + today)}" r="3.5" fill="var(--card)" stroke="var(--accent)" stroke-width="1.6" stroke-dasharray="2 1.5"/>`;
      if (nf < D) body += `<path d="M${x(nf - 1)},${yy(got)}L${x(D - 1)},${yy(fc)}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-dasharray="2 3"/>
        <circle cx="${x(D - 1)}" cy="${yy(fc)}" r="3.5" fill="var(--card)" stroke="var(--accent)" stroke-width="2"/>`;
    }
    leg = `<span><i style="background:var(--accent)"></i>fakt (jamlanma)</span>${nf && nf < D ? `<span><i style="background:var(--accent);opacity:.5"></i>prognoz ${money(fc)}</span>` : ''}<span><i style="background:var(--ink)"></i>reja ${money(full)}</span>`;
    sub = `${MONTHS[m]} · o'q: ${unit}${nf ? ` · ${String(nf).padStart(2, '0')}.${mm} holatida: fakt ${money(got)} / davr rejasi ${money(per * nf)}` : ''}`;
  }
  box.innerHTML = head + `<div class="hint">${sub}</div><div class="legend">${leg}</div>
    <div class="chartwrap"><svg viewBox="0 0 ${W} ${H}" style="height:${H}px" role="img" aria-label="Kunlik reja va fakt">${g}${body}
      <g class="hov" visibility="hidden"><line class="hl" y1="${T}" y2="${H - Bm}" stroke="var(--muted)" stroke-width="1"/></g>
      <rect x="${L}" y="0" width="${W - L - R}" height="${H}" fill="transparent" class="hit"/></svg><div class="tip" hidden></div></div>`;
  wire();
  const svg = box.querySelector('svg'), tip = box.querySelector('.tip'), hov = svg.querySelector('.hov');
  const move = ev => {
    const rect = svg.getBoundingClientRect(), px = (ev.clientX - rect.left) * W / rect.width;
    const i = Math.max(0, Math.min(D - 1, Math.round((px - L) / (W - L - R) * D - 0.5)));
    hov.setAttribute('visibility', 'visible');
    hov.querySelector('.hl').setAttribute('x1', x(i)); hov.querySelector('.hl').setAttribute('x2', x(i));
    const dt = `<b>${String(i + 1).padStart(2, '0')}.${mm}</b>`;
    tip.innerHTML = i === pi ? `${dt} · bugun, kun tugamagan<br>hozircha ${money(today)}${cum ? ` · jamlanma ${money(got + today)}` : ''}` : cum ? `${dt} · jamlanma<br>fakt ${cf[i] != null ? money(cf[i]) : '—'} · reja ${money(per * (i + 1))}`
      : `${dt}<br>fakt ${fact[i] != null ? money(fact[i]) : '—'} · reja ${money(per)}${fact[i] != null && per ? ` (${pct(fact[i] / per * 100)})` : ''}`;
    tip.hidden = false;
    tip.style.left = Math.max(80, Math.min(rect.width - 80, x(i) / W * rect.width)) + 'px';
  };
  const hit = svg.querySelector('.hit');
  hit.addEventListener('pointermove', move); hit.addEventListener('pointerdown', move);
  hit.addEventListener('pointerleave', () => { hov.setAttribute('visibility', 'hidden'); tip.hidden = true; });
}
async function loadPlan(year) {
  PL.loading = true;
  $('plBody').classList.add('loading');
  try {
    const d = await api('plan?cur=' + st.cur + (year ? `&year=${year}` : ''));
    PL.data = d; PL.year = d.year; PL.dd = {};
    if (PL.month == null || year) {
      const to = d.data_to;
      PL.month = to && +to.slice(0, 4) === d.year ? +to.slice(5, 7) - 1 : 11;
    }
    renderPlan();
  } catch (e) { $('plBody').innerHTML = `<div class="errbox">${esc(e.message)}</div>`; }
  finally { PL.loading = false; $('plBody').classList.remove('loading'); }
}

// ---------------------------------------------------------------- tablar: Umumiy / Qirqim / Tovarlar
let TAB = 'Umumiy';
function setTab(t) {
  TAB = t;
  ['Umumiy', 'Qirqim', 'Tovarlar', 'Qoldiq', 'Reja', 'Matritsa', 'Taminot'].forEach(x => { $('pane' + x).hidden = x !== t; });
  $('perBtn').hidden = t === 'Matritsa'; $('metricSeg').hidden = t === 'Matritsa' || t === 'Taminot';   // matritsa — joriy holat, davrga bog'liq emas
  $('topAnalytics').classList.toggle('mxhide', t === 'Matritsa');     // matritsada Filtr — sarlavha yonida
  $('topFil').hidden = t !== 'Matritsa'; if (t === 'Matritsa') mxFilBtn();
  tmSigUpd();
  const rj = t === 'Reja';                            // reja — kategoriya/davr/filtrga bog'liq emas
  $('catBtn').hidden = rj; $('topAnalytics').hidden = rj; $('upTitle').hidden = !rj;
  if (rj) { $('upTitle').textContent = 'Reja bajarilishi'; $('tmeta').textContent = META.data_to ? `ma'lumot ${dm(META.data_to)} gacha` : ''; }
  else updMeta();
  if (rj && !PL.data && !PL.loading) loadPlan();
  if (rj) rjSync();
  document.querySelectorAll('#tabbar button').forEach(b => b.setAttribute('aria-pressed', b.dataset.t === t));
  window.scrollTo(0, 0);
  if (t === 'Umumiy') renderChart();                 // yashirin paytda kenglik 0 bo'ladi — qayta chizamiz
  if (STALE[t]) loadTab(t);
  syncBack();
  try { tg && tg.HapticFeedback && tg.HapticFeedback.selectionChanged(); } catch (e) {}
}
document.querySelectorAll('#tabbar button').forEach(b => b.onclick = () => { if (TAB !== b.dataset.t) setTab(b.dataset.t); });

// ---------------------------------------------------------------- bo'limlar: Tahlil / Yuklash
let VIEW = 'analytics';
let NEED_REFRESH = false;   // yangi fayl yuklangach tahlil qayta o'qiladi
function setView(v) {
  VIEW = v;
  $('upBtn').textContent = v === 'upload' ? '📊' : '📥';
  $('upBtn').title = v === 'upload' ? 'Tahlilga qaytish' : 'Fayl yuklash';
  $('topAnalytics').hidden = v !== 'analytics';
  $('catBtn').hidden = v !== 'analytics';
  $('upTitle').hidden = v === 'analytics';
  $('upTitle').textContent = 'Fayl yuklash';
  updMeta();
  $('viewAnalytics').hidden = v !== 'analytics';
  $('viewUpload').hidden = v !== 'upload';
  $('tabbar').hidden = v !== 'analytics';
  $('topFil').hidden = v !== 'analytics' || TAB !== 'Matritsa';
  tmSigUpd();
  if (v === 'upload') { if (PK.sec === 't') loadHistory(); pkLoad(); }
  if (v === 'analytics' && NEED_REFRESH) { NEED_REFRESH = false; PL.data = null; refreshMeta(); }
  if (v === 'analytics' && TAB === 'Reja') setTab('Reja');
  syncBack();
  window.scrollTo(0, 0);
}
$('upBtn').onclick = () => setView(VIEW === 'upload' ? 'analytics' : 'upload');

// ---------------------------------------------------------------- yuklash
let UP = null;          // joriy job
let upTimer = null;
const STEP_NAMES = [['upload', 'Yuklash'], ['checking', 'Tekshiruv'], ['checked', 'Tasdiqlash'], ['loading', 'Bazaga yozish'], ['done', 'Tayyor']];
function stepsHtml(cur, failed) {
  const order = STEP_NAMES.map(s => s[0]);
  const ci = order.indexOf(cur);
  return `<div class="steps">${STEP_NAMES.map(([k, t], i) =>
    `<span class="step ${failed && i === ci ? 'err' : i < ci || cur === 'done' ? 'ok' : i === ci ? 'on' : ''}">${i + 1}. ${t}</span>`).join('')}</div>`;
}
// hisobot: asosiy qism (birinchi bo'sh qatorgacha) ko'rinadi, qolgani yig'ilgan — botdagi xabar bilan bir xil
function repFold(t) {
  // sarlavha (1-qator) + sana va qiymat qatorlari ko'rinadi, qolgani «Batafsil» ichida (botdagi xabar bilan bir xil qoida)
  const s = String(t || '').replace(/^\n+|\n+$/g, ''), br = x => x.join('<br>');
  const L = s.split('\n'), keep = /^(sana|sanalar|davr)(?![a-z'ʻ])|qiymati|tannarxda|^jami:|^📦|hisob oyi/i, head = [L[0]], rest = [];
  for (const ln of L.slice(1)) (keep.test(ln.replace(/<[^>]+>/g, '').trim()) ? head : rest).push(ln);
  while (rest.length && !rest[0].trim()) rest.shift();
  while (rest.length && !rest[rest.length - 1].trim()) rest.pop();
  if (rest.filter(x => x.trim()).length < 2) return br(L);
  return `${br(head)}<details class="repmore"><summary>Batafsil</summary>${br(rest)}</details>`;
}
const reportHtml = t => `<div class="report">${repFold(t)}</div>`;
function renderUp(state, extra) {
  const host = $('upState');
  if (!state) { host.innerHTML = ''; return; }
  const j = UP || {};
  const mbv = j.size_mb ?? extra?.size; const mbs = mbv == null ? '' : mbv < 0.1 ? '<0,1' : nf1.format(mbv);
  const head = `<div class="uphead"><b>${esc(j.file_name || extra?.name || '')}</b><span class="hint num">${mbs} MB${j.kind_name ? ' · ' + esc(j.kind_name) : ''}</span></div>`;
  let body = '';
  if (state === 'upload') body = `<div class="pbar"><span style="width:${extra.pct}%"></span></div><div class="hint num">Serverga yuborilmoqda… ${extra.pct}%</div>`;
  else if (state === 'checking') body = `<div class="pbar indet"><span></span></div><div class="hint">Fayl tekshirilmoqda — katta fayllarda 20–60 soniya…</div>`;
  const xl = j.missing ? `<button class="btn xl" id="upMissing">📎 Spravochnikda yo'qlar — Excel'ni botga yuborish</button>` : '';
  if (state === 'checked') body = reportHtml(j.report) + xl +
    `<div class="upbtns"><button class="btn" id="upCancel">Bekor qilish</button><button class="btn primary" id="upConfirm">Tasdiqlash va yuklash</button></div>`;
  else if (state === 'loading') body = `<div class="pbar indet"><span></span></div><div class="hint">Bazaga yozilmoqda…</div>`;
  else if (state === 'done') body = reportHtml(j.report) + `<div class="hint num">${j.elapsed ?? ''} s · hisobot botga ham yuborildi${j.missing ? " · spravochnikda yo'qlar Excel'i ham botda" : ''}</div>${xl}
    <div class="upbtns"><button class="btn" id="upAgain">Yana fayl yuklash</button><button class="btn primary" id="upGo">Tahlilga o'tish</button></div>`;
  else if (state === 'part') { const P = j.part || {};
    body = `<div class="pkok card" style="margin:6px 0">🧩 <b>${P.k}/${P.n} qism qabul qilindi</b><div class="hint">Qolgan qism(lar): <b>${(P.missing || []).join(', ')}</b>. Keyingi qismni tanlang — hammasi kelgach bitta fayl sifatida tekshiriladi va yuklanadi (sanalar ustma-ust yozilmaydi). Qismlar 12 soat saqlanadi.</div></div>`; }
  else if (state === 'failed') body = `<div class="errbox">${esc(j.error || extra?.error || 'Xato')}</div>
    <div class="upbtns"><button class="btn primary" id="upAgain">Boshqa fayl tanlash</button></div>`;
  host.innerHTML = `<div class="upcard">${head}${stepsHtml(state === 'failed' ? (j.status_before || 'checking') : state, state === 'failed')}${body}</div>`;
  const c = $('upConfirm'); if (c) c.onclick = confirmUpload;
  const x = $('upCancel'); if (x) x.onclick = cancelUpload;
  const a = $('upAgain'); if (a) a.onclick = () => { UP = null; renderUp(null); $('drop').hidden = false; };
  const g = $('upGo'); if (g) g.onclick = () => setView('analytics');
  const xb = $('upMissing'); if (xb) xb.onclick = () => sendMissing(xb, `upload/${j.id}/missing`);
  $('drop').hidden = !['failed', 'done', 'part'].includes(state) && !!state;
  if (state === 'done' || state === 'failed') $('drop').hidden = true;
}
function uploadFile(file) {
  if (!file) return;
  if (!/\.(xlsx|xlsm)$/i.test(file.name)) { UP = null; renderUp('failed', {error: 'Faqat .xlsx fayl qabul qilinadi', name: file.name}); return; }
  const maxMb = META.max_upload_mb || 100;
  const sizeMb = +(file.size / 1048576).toFixed(1);
  if (sizeMb > maxMb) { UP = null; renderUp('failed', {error: `Fayl ${maxMb} MB dan katta (${sizeMb} MB)`, name: file.name, size: sizeMb}); return; }
  UP = null;
  renderUp('upload', {pct: 0, name: file.name, size: sizeMb});
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/upload');
  if (tg && tg.initData) xhr.setRequestHeader('Authorization', 'tma ' + tg.initData);
  xhr.upload.onprogress = e => { if (e.lengthComputable) renderUp('upload', {pct: Math.round(e.loaded / e.total * 100), name: file.name, size: sizeMb}); };
  xhr.onload = () => {
    let res = {}; try { res = JSON.parse(xhr.responseText); } catch (e) {}
    if (xhr.status >= 200 && xhr.status < 300) { UP = res; renderUp('checking'); poll(); }
    else { UP = {file_name: file.name, size_mb: sizeMb, status_before: 'upload'}; renderUp('failed', {error: typeof res.detail === 'string' ? res.detail : `Xato ${xhr.status}`}); }
  };
  xhr.onerror = () => { UP = {file_name: file.name, size_mb: sizeMb, status_before: 'upload'}; renderUp('failed', {error: 'Tarmoq xatosi — internetni tekshirib, qayta urinib ko\'ring'}); };
  xhr.send((() => { const fd = new FormData(); fd.append('file', file); return fd; })());
}
// ✂️ katta faylni ≤ 20 MB bo'laklarga bo'lish — /api/split (bazaga yozilmaydi, bo'laklar botga keladi)
function splitFile(file) {
  const st = $('splitSt'); if (!file || !st) return;
  const show = h => { st.innerHTML = h; };
  if (!/\.(xlsx|xlsm)$/i.test(file.name)) return show(`<div class="errbox">Faqat .xlsx fayl</div>`);
  const mb = +(file.size / 1048576).toFixed(1);
  if (mb <= 20) return show(`<div class="hint">«${esc(file.name)}» — ${nf1.format(mb)} MB, 20 MB dan kichik: bo'lish shart emas.</div>`);
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/split');
  if (tg && tg.initData) xhr.setRequestHeader('Authorization', 'tma ' + tg.initData);
  xhr.upload.onprogress = e => { if (e.lengthComputable) show(`<div class="hint">⬆ ${esc(file.name)} · ${nf1.format(mb)} MB · ${Math.round(e.loaded / e.total * 100)}%</div>`); };
  const done = j => {
    if (j.status === 'failed') return show(`<div class="errbox">${esc(j.error || 'Xato')}</div>`);
    const list = (j.parts || []).map((p, i) => `${i < (j.sent || 0) ? '✅' : '⏳'} ${esc(p.name)} · ${nf0.format(p.rows)} qator · ${nf1.format(p.mb)} MB`).join('<br>');
    if (j.status === 'splitting') return show(`<div class="hint">✂️ Bo'linmoqda… (${nf1.format(j.size_mb)} MB — 1 daqiqagacha)</div>`);
    show(`<div class="hint">${j.status === 'done' ? `<b>✅ ${j.parts.length} ta bo'lak botga yuborildi</b>` : `📨 Botga yuborilmoqda: ${j.sent || 0}/${j.parts.length}`}<br>${list}</div>`);
  };
  const tick = id => setTimeout(async () => {
    let j; try { j = await api('split/' + id); } catch (e) { return show(`<div class="errbox">${esc(e.message)}</div>`); }
    done(j); if (j.status === 'splitting' || j.status === 'sending') tick(id);
  }, 2000);
  xhr.onload = () => {
    let r = {}; try { r = JSON.parse(xhr.responseText); } catch (e) {}
    if (xhr.status >= 200 && xhr.status < 300) { done(r); tick(r.id); }
    else show(`<div class="errbox">${esc(typeof r.detail === 'string' ? r.detail : 'Xato ' + xhr.status)}</div>`);
  };
  xhr.onerror = () => show(`<div class="errbox">Tarmoq xatosi — qayta urinib ko'ring</div>`);
  show(`<div class="hint">⬆ ${esc(file.name)} · ${nf1.format(mb)} MB · 0%</div>`);
  const fd = new FormData(); fd.append('file', file); xhr.send(fd);
}
{ const si = $('splitIn'); if (si) si.onchange = () => { splitFile(si.files[0]); si.value = ''; }; }
function poll() {
  clearTimeout(upTimer);
  upTimer = setTimeout(async () => {
    if (!UP) return;
    try {
      const prev = UP.status;
      UP = await api('upload/' + UP.id);
      if (UP.status === 'failed') UP.status_before = prev;
      renderUp(UP.status);
      if (UP.status === 'checking' || UP.status === 'loading') poll();
      if (UP.status === 'done') { NEED_REFRESH = true; loadHistory(); pkLoad(); try { tg && tg.HapticFeedback && tg.HapticFeedback.notificationOccurred('success'); } catch (e) {} }
    } catch (e) { UP.status_before = UP.status; UP.error = e.message; renderUp('failed'); }
  }, 1500);
}
async function confirmUpload() {
  const b = $('upConfirm'); if (b) b.disabled = true;
  try { UP = await api('upload/' + UP.id + '/confirm', {}); renderUp('loading'); poll(); }
  catch (e) { UP.status_before = 'checked'; UP.error = e.message; renderUp('failed'); }
}
async function cancelUpload() {
  try { await fetch('/api/upload/' + UP.id, {method: 'DELETE', headers: tg && tg.initData ? {'Authorization': 'tma ' + tg.initData} : {}}); } catch (e) {}
  UP = null; renderUp(null); $('drop').hidden = false;
}
async function sendMissing(btn, path) {
  const t = btn.textContent; btn.disabled = true; btn.textContent = 'Yuborilmoqda…';
  try { await api(path, {}); btn.textContent = '✅ Botga yuborildi — chatni oching'; try { tg && tg.HapticFeedback && tg.HapticFeedback.notificationOccurred('success'); } catch (e) {} }
  catch (e) { btn.textContent = '❌ ' + e.message; btn.disabled = false; setTimeout(() => { btn.textContent = t; }, 4000); }
}
// ---------------------------------------------------------------- 📥 bo'limlari + ⏳ kutayotgan tovarlar (qo'lda to'ldirish)
const PK = {sec: 'u', kind: 'id', kir: null, bind: null, grp: null, last: null, list: null, lim: 30, form: null, f: null, cat: {}, res: null, busy: false, sg: null, ck: new Set(), tab: null};
function upSec(k) {
  PK.sec = k;
  $('upSeg').querySelectorAll('[data-u]').forEach(b => b.setAttribute('aria-pressed', b.dataset.u === k));
  $('upU').hidden = k !== 'u'; $('upK').hidden = k !== 'k'; $('upT').hidden = k !== 't'; $('upE').hidden = k !== 'e';
  if (k === 't') loadHistory();
  if (k === 'e') edRender();
  if (k === 'k') { if (PK.form) pkRenderForm(); else pkRenderList(); }
  window.scrollTo(0, 0);
}
$('upSeg').querySelectorAll('[data-u]').forEach(b => b.onclick = () => upSec(b.dataset.u));
const pkChips = x => [x.sales_amount ? `<span class="pkc s">savdo ${x.sales_days} kun · ${money(x.sales_amount)}</span>` : '',
  x.stock_qty ? `<span class="pkc q">qoldiq ${nf0.format(Math.round(x.stock_qty))} dona${x.stock_amount ? ' · ' + money(x.stock_amount) : ''}</span>` : '',
  x.mx_branches ? `<span class="pkc x">matritsa ${x.mx_branches} filial</span>` : ''].join('');
async function pkLoad() {
  if (!META || !META.can_upload) return;
  try { PK.list = await api('pending/list'); } catch (e) { PK.list = {items: [], err: e.message}; }
  try { PK.kir = await api('pending/kirim'); } catch (e) { PK.kir = {items: []}; }
  const L = PK.list, nk = PK.kir.items.length, n = L.items.length + nk;
  $('upKn').textContent = n ? ` · ${n}` : '';
  $('upKsum').innerHTML = n ? `<div class="card pksum"><span>⏳ <b>${n} ta tovar</b> spravochnikda yo'q${nk ? ` (shundan kirimda nomi topilmagan — ${nk})` : ''}${L.sum.amount || L.sum.stock ? ` — ${[L.sum.amount ? 'savdo ' + money(L.sum.amount) : '', L.sum.stock ? 'qoldiq ' + nf0.format(Math.round(L.sum.stock)) + ' dona' : ''].filter(Boolean).join(', ')} kutmoqda` : ''}</span>
      <button class="pkgo" id="pkSumGo">Ko'rish ›</button></div>` : '';
  const g = $('pkSumGo'); if (g) g.onclick = () => upSec('k');
  if (PK.sec === 'k' && !PK.form && !PK.bind) pkRenderList();
}
// kutayotganlar kategoriya bo'yicha (fayldagi kategoriya nomi): savdo summasi, keyin qoldiq summasi
const pkKey = x => (x.category || '').trim() || '—';
const pkOrd = (a, b) => ((a.sales_amount > 0 ? 0 : 1) - (b.sales_amount > 0 ? 0 : 1)) || (b.sales_amount - a.sales_amount) || (b.stock_amount - a.stock_amount) || (b.stock_qty - a.stock_qty);
function pkGroups() {
  const G = {};
  for (const x of PK.list.items) {
    const k = pkKey(x), g = G[k] || (G[k] = {key: k, n: 0, sales_amount: 0, stock_amount: 0, stock_qty: 0, mx: 0, items: []});
    g.n++; g.sales_amount += x.sales_amount; g.stock_amount += x.stock_amount; g.stock_qty += x.stock_qty; g.mx += x.mx_branches ? 1 : 0; g.items.push(x);
  }
  const inBot = new Set((META.categories || []).map(c => (c.name || '').trim().toLowerCase()));
  return Object.values(G).map(g => ({...g, known: inBot.has(g.key.toLowerCase())})).sort(pkOrd);
}
function pkRenderIds() {
  const host = $('pkBody'), L = PK.list;
  if (!L) { host.innerHTML = `<div class="empty">Yuklanmoqda…</div>`; return; }
  if (L.err) { host.innerHTML = `<div class="errbox">${esc(L.err)}</div>`; return; }
  const res = PK.res ? `<div class="card pkok">${PK.res}</div>` : '';
  if (!L.items.length) { PK.grp = null; host.innerHTML = res + `<div class="card"><div class="empty">Kutayotgan tovar yo'q 👍</div></div>`; return; }
  const G = pkGroups(), g = PK.grp != null ? G.find(x => x.key === PK.grp) : null;
  if (PK.grp != null && !g) PK.grp = null;
  const money2 = x => [x.sales_amount ? `savdo <b>${money(x.sales_amount)}</b>` : '', x.stock_amount ? `qoldiq <b>${money(x.stock_amount)}</b>` : (x.stock_qty ? `qoldiq <b>${nf0.format(Math.round(x.stock_qty))} dona</b>` : ''),
    x.mx ? `matritsada ${x.mx}` : ''].filter(Boolean).join(' · ');
  if (!g) {
    const ign = (L.ignored || []);
    host.innerHTML = res + `<div class="sh"><h2>⏳ Kutayotgan tovarlar <span class="hint">${L.items.length}</span></h2><span class="hint">${G.length} kategoriya</span></div>
      <div class="hint pkh">Kategoriyani tanlang — ichida o'xshash tovardan tayyor takliflarni birdaniga tasdiqlaysiz yoki birma-bir to'ldirasiz${L.branches ? ` · noma'lum filiallar (${L.branches}) — botda /yangi` : ''}</div>
      <div class="pkl">${G.map(x => { const ns = x.items.filter(i => i.sug).length, own = !x.known && x.key !== '—';
        return `<div class="pkr pkcat" data-g="${esc(x.key)}" role="button"><div><b>${esc(x.key === '—' ? 'Kategoriyasi ko\'rsatilmagan' : x.key)} <span class="pkn">${x.n}</span></b>
          <span class="m">${money2(x)}${ns ? ` · ✅ ${ns} tasiga tayyor taklif` : ''}</span>${own ? `<span class="pkc x">botda bunday kategoriya yo'q</span>` : ''}</div>
          ${own ? `<button class="pkig" data-ig="${esc(x.key)}">🙈 Kuzatilmaydi</button>` : '<span class="pkar">›</span>'}</div>`; }).join('')}</div>
      ${ign.length ? `<details class="pkigl"${PK.igOpen ? ' open' : ''}><summary>🙈 Kuzatilmaydigan kategoriyalar (${ign.length})</summary>
        <div class="hint">Bu kategoriyalar SKU'lari ro'yxatda va Excel'da so'ralmaydi; savdosi saqlanib turadi.</div>
        ${ign.map(x => `<div class="pkigr"><span><b>${esc(x.category)}</b> <span class="hint">${x.n ? `${x.n} SKU${x.amount ? ' · ' + money(x.amount) : ''}` : 'hozir SKU yo\'q'}</span></span>
          <button class="lnk" data-unig="${esc(x.category)}">Qaytarish</button></div>`).join('')}</details>` : ''}
      <div class="hint">«🙈 Kuzatilmaydi» — botda bunday kategoriya yo'q bo'lsa chiqadi: shu kategoriya SKU'lari ro'yxatdan chiqadi va keyingi fayllarda ham so'ralmaydi.</div>`;
    host.querySelectorAll('[data-g]').forEach(b => b.onclick = () => { PK.grp = b.dataset.g; PK.lim = 30; PK.res = null; PK.tab = null; PK.sg = null; pkRenderList(); window.scrollTo(0, 0); });
    host.querySelectorAll('[data-ig]').forEach(b => b.onclick = e => { e.stopPropagation(); pkIgnore(b.dataset.ig, true); });
    host.querySelectorAll('[data-unig]').forEach(b => b.onclick = () => pkIgnore(b.dataset.unig, false));
    const dl = host.querySelector('.pkigl'); if (dl) dl.ontoggle = () => { PK.igOpen = dl.open; };
    return;
  }
  const items = g.items.slice().sort(pkOrd);
  if (!PK.sg || PK.sg.key !== g.key) pkSugLoad(g.key);
  const SG = PK.sg && PK.sg.key === g.key && PK.sg.items ? PK.sg : null, live = new Set(items.map(i => i.id));
  const sitems = SG ? SG.items.filter(i => i.sug && live.has(i.id)) : [], sids = new Set(sitems.map(i => i.id));
  const tab = sitems.length ? (PK.tab || 's') : 'n';
  const head = `<button class="tchip back" id="pkGback">‹ Kategoriyalar</button>` + res + `<div class="sh" style="margin-top:8px"><h2>${esc(g.key === '—' ? 'Kategoriyasi ko\'rsatilmagan' : g.key)} <span class="hint">${g.n}</span></h2><span class="hint">savdo bo'yicha</span></div>`
    + (sitems.length ? `<div class="seg mini pksub"><button data-tab="s" aria-pressed="${tab === 's'}">✅ Taklif bor ${sitems.length}</button><button data-tab="n" aria-pressed="${tab === 'n'}">Taklifsiz ${items.length - sitems.length}</button></div>` : '')
    + (!SG ? `<div class="hint pkh">Takliflar hisoblanmoqda…</div>` : '');
  if (tab === 's') {
    const ck = PK.ck, nck = sitems.filter(i => ck.has(i.id)).length;
    // tezkor belgilash: ≥ 90% (ziddiyatsiz) va ≥ 80% (nomdan tuzatilgan raqam bilan ham; «nomga mos emas» — yo'q)
    const allOn = sitems.length && sitems.every(i => ck.has(i.id)), nhard = sitems.filter(i => !i.sug.auto).length;
    host.innerHTML = head + `<div class="pkbh"><span class="hint">O'xshash tovardan: kategoriya, brend, status, xususiyatlar</span>
        <span class="pkthr"><button class="lnk" id="pkAll">${allOn ? '☐ belgilarni olish' : '☑ hammasi'} <span class="pkn">${sitems.length}</span></button></span></div>
      <div class="pkbl">${sitems.slice(0, PK.lim).map(x => { const s = x.sug, on = ck.has(x.id), sc = s.score >= SG.auto ? 'g' : 'y';
        return `<div class="pkbr" data-bo="${x.id}"><button class="pkck${on ? ' on' : ''}" data-ck="${x.id}" aria-pressed="${on}">${on ? '✓' : ''}</button>
          <div class="pkbx"><b>${esc(x.name || '—')}</b><span class="m">ID ${x.id}${x.sales_amount ? ' · savdo ' + money(x.sales_amount) : x.stock_qty ? ` · qoldiq ${nf0.format(Math.round(x.stock_qty))} dona` : ''}</span>
          <div class="pkbs"><div>← <b>${esc(s.sug.name)}</b> <span class="pksc ${sc}">${s.score}%</span>${s.warn ? ` · <span class="${s.auto ? 'm2' : 'wr'}">${esc(s.warn)}</span>` : ''}</div>
            <span class="m">${[s.brand ? (s.bn ? `<b>${esc(s.brand)}</b> (nomdan)` : esc(s.brand)) : '<span class="wr">brend yo\'q</span>', ...s.vals.map(v => v[1] ? `<b>${esc(v[0])}</b> (nomdan)` : esc(v[0]))].join(' · ')}</span></div></div></div>`; }).join('')}</div>
      ${sitems.length > PK.lim ? `<button class="more" id="pkMore">Yana ${sitems.length - PK.lim} ta ▾</button>` : ''}
      <div class="hint pkh">O'xshashi topilganlar belgilangan; diagonal, litr, BTU va brend tovar nomidan olinadi. ${nhard ? `Belgisizlar (${nhard}) — nomdagi raqam yoki brend aniqlanmagan, tekshirib belgilang. ` : ''}Qatorni bossangiz — oddiy forma (tuzatib saqlash).</div>
      <div id="pkErr"></div>
      <div class="pkbar"><button class="btn" id="pkClr"${nck ? '' : ' disabled'}>Tozalash</button><button class="btn primary" id="pkBulk"${nck && !PK.busy ? '' : ' disabled'}>${PK.busy ? 'Saqlanmoqda…' : `✓ Tanlangan ${nck} tasini saqlash`}</button></div>`;
    host.querySelectorAll('[data-ck]').forEach(b => b.onclick = e => { e.stopPropagation(); const id = +b.dataset.ck; ck.has(id) ? ck.delete(id) : ck.add(id); pkRenderList(); });
    host.querySelectorAll('[data-bo]').forEach(b => b.onclick = () => pkOpen(+b.dataset.bo));
    $('pkAll').onclick = () => { sitems.forEach(i => allOn ? ck.delete(i.id) : ck.add(i.id)); pkRenderList(); };
    $('pkClr').onclick = () => { ck.clear(); pkRenderList(); };
    $('pkBulk').onclick = () => pkBulkSave(sitems.filter(i => ck.has(i.id)));
  } else {
    const rest = items.filter(i => !sids.has(i.id));
    host.innerHTML = head + `<div class="hint pkh">${money2(g)}</div>
    <div class="pkl">${rest.slice(0, PK.lim).map(x => `<div class="pkr"><div><b>${esc(x.name || '—')}</b>
        <span class="m">ID ${x.id}${x.brand ? ` · ${esc(x.brand)}` : ''}</span><div>${pkChips(x)}</div></div>
        <button class="pkgo" data-pk="${x.id}">To'ldirish</button></div>`).join('')}
    ${rest.length > PK.lim ? `<button class="more" id="pkMore">Yana ${rest.length - PK.lim} ta ▾</button>` : ''}</div>`;
    host.querySelectorAll('[data-pk]').forEach(b => b.onclick = () => pkOpen(+b.dataset.pk));
  }
  $('pkGback').onclick = () => { PK.grp = null; PK.res = null; pkRenderList(); window.scrollTo(0, 0); };
  host.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => { PK.tab = b.dataset.tab; PK.lim = 30; pkRenderList(); });
  const mo = $('pkMore'); if (mo) mo.onclick = () => { PK.lim += 30; pkRenderList(); };
}
// takliflar (eng o'xshash tovardan) — kategoriyaga kirganda bir marta; ≥ 90% va ziddiyatsizlar belgilanadi
async function pkSugLoad(key) {
  PK.sg = {key, items: null}; PK.ck = new Set();
  try {
    const r = await api(`pending/suggest?cat=${encodeURIComponent(key)}`);
    if (!PK.sg || PK.sg.key !== key) return;
    PK.sg = {key, items: r.items, auto: r.auto};
    r.items.forEach(i => { if (i.sug && i.sug.auto) PK.ck.add(i.id); });
  } catch (e) { if (PK.sg && PK.sg.key === key) PK.sg = {key, items: [], auto: 90}; }
  if (PK.sec === 'k' && !PK.form && !PK.bind && PK.grp === key) pkRenderList();
}
async function pkBulkSave(sel) {
  if (!sel.length || PK.busy) return;
  const bad = sel.filter(i => !i.sug.brand);
  if (bad.length) { $('pkErr').innerHTML = `<div class="errbox">${bad.length} ta tovarda brend yo'q — ularni oching va brendni yozing</div>`; return; }
  PK.busy = true; pkRenderList();
  try {
    const r = await api('pending/save_bulk', {items: sel.map(i => ({product_id: i.id, name: i.name, category_id: i.sug.category_id, brand: i.sug.brand,
                                                                     status: i.sug.status || null, attrs: i.sug.attrs}))});
    const parts = [r.sales_rows ? `savdo ${nf0.format(r.sales_rows)} qator (${money(r.sales_amount)})` : '',
                   r.stock_rows ? `qoldiq ${nf0.format(Math.round(r.stock_qty))} dona` : '', r.rec_rows ? `kirim ${nf0.format(Math.round(r.rec_qty))} dona` : '', r.mx_rows ? `matritsa ${nf0.format(r.mx_rows)} qator` : ''].filter(Boolean);
    PK.res = `<b>✅ Saqlandi: ${nf0.format(r.saved)} ta tovar</b><div class="hint">${parts.length ? 'Ulandi: ' + parts.join(' · ') : ''}${r.errors.length ? `<br>⚠ ${r.errors.length} tasi saqlanmadi: ${r.errors.slice(0, 3).map(e => `${e.id} — ${esc(e.err)}`).join('; ')}` : ''}</div>`;
    NEED_REFRESH = true;
    try { tg && tg.HapticFeedback && tg.HapticFeedback.notificationOccurred('success'); } catch (e) {}
    const done = new Set(sel.map(i => i.id).filter(id => !r.errors.some(e => e.id === id)));
    PK.list.items = PK.list.items.filter(i => !done.has(i.id)); done.forEach(id => PK.ck.delete(id));
    PK.busy = false; pkRenderList(); window.scrollTo(0, 0); pkLoad();
  } catch (e) { PK.busy = false; pkRenderList(); $('pkErr').innerHTML = `<div class="errbox">${esc(e.message)}</div>`; }
}
async function pkIgnore(cat, on) {
  try { await api('pending/ignore', {cat, on}); } catch (e) { PK.res = `<span class="wr">${esc(e.message)}</span>`; pkRenderList(); return; }
  PK.res = on ? `🙈 <b>${esc(cat)}</b> kuzatilmaydi — pastdagi ro'yxatdan qaytarish mumkin` : `↩ <b>${esc(cat)}</b> qaytarildi`;
  if (on) PK.list.items = PK.list.items.filter(i => pkKey(i) !== cat);
  pkRenderList(); pkLoad();
}
// --- kirim faylida nomi topilmagan tovarlar: bog'lash ---
function pkSubSeg() {
  const n1 = PK.list ? PK.list.items.length : 0, ki = PK.kir ? PK.kir.items : [];
  const n2 = ki.filter(x => x.src !== 'a').length, n3 = ki.filter(x => x.src === 'a').length;
  if (!n2 && !n3 && PK.kind === 'id' && !META.can_upload) return '';
  const b = (k, l, n) => `<button data-pkk="${k}" aria-pressed="${(PK.kind || 'id') === k}">${l} · ${n}</button>`;
  return `<div class="seg mini pksub">${b('id', "Tovar ID'lar", n1)}${b('kir', 'Kirim nomi', n2)}${b('art', 'Artel kodi', n3)}</div>`;
}
function pkBdSeg() {
  const ki = PK.kir ? PK.kir.items.filter(x => (x.src === 'a') === (PK.kind === 'art')).length : 0;
  return `<div class="seg mini pksub" id="pkBd"><button data-bd="0" aria-pressed="${!PK.bd}">Bog'lanmagan · ${ki}</button><button data-bd="1" aria-pressed="${!!PK.bd}">Bog'langan${PK.bl && PK.bl.kind === PK.kind ? ' · ' + nf0.format(PK.bl.total) : ''}</button></div>`;
}
function pkRenderList() {
  const host = $('pkBody');
  if (PK.bind) return pkRenderBind();
  if (PK.kind === 'kir' || PK.kind === 'art') { pkRenderKir(); host.insertAdjacentHTML('afterbegin', pkBdSeg()); }
  else pkRenderIds();
  host.querySelectorAll('[data-bd]').forEach(b => b.onclick = () => { const v = b.dataset.bd === '1'; if (!!PK.bd === v) return; PK.bd = v; PK.res = null; pkRenderList(); });
  host.insertAdjacentHTML('afterbegin', pkSubSeg());
  host.querySelectorAll('[data-pkk]').forEach(b => b.onclick = () => { if (PK.kind === b.dataset.pkk) return; PK.kind = b.dataset.pkk; PK.res = null; PK.bl = null; pkRenderList(); window.scrollTo(0, 0); });
}
function pkRenderKir() {
  const host = $('pkBody'), art = PK.kind === 'art';
  const res = PK.res ? `<div class="card pkok">${PK.res}</div>` : '';
  if (!PK.kir) { host.innerHTML = `<div class="empty">Yuklanmoqda…</div>`; return; }
  if (PK.bd) return pkRenderBound();
  const K = {items: PK.kir.items.filter(x => (x.src === 'a') === art)};
  if (!K.items.length) { host.innerHTML = res + `<div class="card"><div class="empty">${art ? "Bog'lanmagan Artel kodi yo'q 👍" : "Kirimda nomi topilmagan tovar yo'q 👍"}</div></div>`; return; }
  host.innerHTML = res + `<div class="hint pkh">${art ? "Artel jo'natmasidagi kod «Artel kodi ↔ Товар ид» jadvalida yo'q. Bog'lasangiz — jo'natmalari darhol ulanadi va kod eslab qolinadi (jadvalni qayta yuklasangiz ham bo'ladi)."
      : "Omborga kirim faylidagi tovar nomi spravochnikda topilmadi. Bog'lasangiz — kirimi darhol ulanadi, nom va «Товар коди» eslab qolinadi."}</div>
    <div class="pkl">${K.items.map((x, i) => `<div class="pkr"><div><b>${esc(x.name)}</b>
      <span class="m">${x.src === 'a' ? `Artel kodi ${esc(x.codes)}` : `${esc(x.cat || '—')} · ${esc(x.brand || '—')}${x.codes ? ` · kod ${esc(x.codes)}` : ''}`}</span>
      <div><span class="pkc q">${x.src === 'a' ? "jo'natma" : 'kirim'} ${nf0.format(Math.round(x.qty))} dona${x.usd ? ' · ' + usd(x.usd) : ''}</span>${x.orders ? `<span class="pkc">${x.orders} ${x.src === 'a' ? 'hujjat' : 'zakaz'}</span>` : ''}</div></div>
      <button class="pkgo" data-kb="${i}">Bog'lash</button></div>`).join('')}</div>`;
  host.querySelectorAll('[data-kb]').forEach(b => b.onclick = () => pkBindOpen(K.items[+b.dataset.kb]));
}
// --- bog'langanlar: Artel kodi / kirim nomi → tovar (qayta bog'lash, o'chirish) ---
async function pkBoundLoad() {
  const kind = PK.kind, q = PK.bq || '', seq = PK.bseq = (PK.bseq || 0) + 1;
  try { const r = await api(`pending/bound?kind=${kind === 'art' ? 'art' : 'kir'}&q=${encodeURIComponent(q)}`); if (seq !== PK.bseq) return; PK.bl = {...r, kind, q}; }
  catch (e) { if (seq === PK.bseq) PK.bl = {items: [], total: 0, kind, q, err: e.message}; }
  if (PK.bd && !PK.bind && PK.kind === kind) pkRenderList();
}
function pkRenderBound() {
  const host = $('pkBody'), art = PK.kind === 'art', L = PK.bl;
  const res = PK.res ? `<div class="card pkok">${PK.res}</div>` : '';
  if (!L || L.kind !== PK.kind || L.q !== (PK.bq || '')) { if (!L || L.kind !== PK.kind) host.innerHTML = res + `<div class="empty">Yuklanmoqda…</div>`; pkBoundLoad(); if (!L || L.kind !== PK.kind) return; }
  const fmt = s => (s ? new Date(s).toLocaleString('ru-RU', {day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'}) : '');
  const how = x => (x.src === 'manual' ? `<span class="bdchip m">qo'lda${x.by ? ' · ' + esc(x.by) : ''} · ${fmt(x.at)}</span>`
    : x.src === 'map' ? `<span class="bdchip g">jadvaldan · ${fmt(x.at)}</span>` : `<span class="bdchip">${fmt(x.at)}</span>`);
  host.innerHTML = res + `<input class="pkin" id="pkBq" placeholder="🔍 ${art ? 'Artel kodi, Artel nomi' : 'Kirim faylidagi nom'} yoki bizdagi tovar / ID" value="${esc(PK.bq || '')}" autocomplete="off">
    <div class="hint pkh">${art ? "Xato ulangan bo'lsa — «↺ Qayta bog'lash»: jo'natmalari darhol yangi tovarga o'tadi (Zakaz, Yo'lda qayta hisoblanadi)."
      : "Xato ulangan bo'lsa — «↺ Qayta bog'lash». Keyingi kirim fayllarida yangi tovarga tushadi; allaqachon yuklangan kirimni to'g'rilash uchun o'sha kunlar faylini qayta yuklang."}</div>
    ${L.err ? `<div class="errbox">${esc(L.err)}</div>` : ''}
    <div class="pkl">${L.items.map((x, i) => `<div class="pkr"><div><b>${esc(x.name || x.code)}</b>
        <span class="m">${art ? `Artel kodi ${esc(x.code)}${x.docs ? ` · ${x.docs} hujjat · ${nf0.format(Math.round(x.qty || 0))} dona` : ''}` : 'kirim faylidagi nom'}</span>
        <div class="bdarrow">→ <b>${esc(x.pname)}</b> · ID ${x.pid}</div><div>${how(x)}</div></div>
      <button class="pkgo" data-rb="${i}">↺ Qayta bog'lash</button></div>`).join('') || `<div class="card"><div class="empty">${PK.bq ? 'Topilmadi' : "Bog'langan yo'q"}</div></div>`}</div>
    ${L.items.length < L.total && !PK.bq ? `<div class="hint" style="text-align:center">Oxirgi ${L.items.length} tasi · jami ${nf0.format(L.total)} — qidiruvdan foydalaning</div>` : ''}`;
  let t = null;
  const bi = $('pkBq');
  if (PK.bfocus) { bi.focus(); bi.setSelectionRange(bi.value.length, bi.value.length); }
  bi.oninput = e => { PK.bfocus = true; clearTimeout(t); t = setTimeout(() => { PK.bq = e.target.value.trim(); pkBoundLoad(); }, 350); };
  bi.onblur = () => { PK.bfocus = false; };
  host.querySelectorAll('[data-rb]').forEach(b => b.onclick = () => { const x = L.items[+b.dataset.rb];
    pkBindOpen({...x, how: x.src, src: art ? 'a' : undefined, codes: x.code, orders: x.docs || 0, qty: x.qty || 0, usd: 0}, true); });
}
async function pkBindOpen(x, re) {
  PK.bind = {x, re: !!re, cand: null, sel: null, q: '', found: null, err: null};
  PK.res = null; pkRenderBind(); window.scrollTo(0, 0);
  try { PK.bind.cand = (await api((re ? 'pending/bound/cand?key=' : 'pending/kirim/cand?key=') + encodeURIComponent(x.key))).similar.filter(c => !re || c.id !== x.pid); }
  catch (e) { PK.bind.cand = []; PK.bind.err = e.message; }
  if (PK.bind && PK.bind.x === x) pkRenderBind();   // avtomatik tanlanmaydi — model kodi 1 harfga farq qilishi mumkin
}
function pkRenderBind() {
  const B = PK.bind, x = B.x;
  const opt = c => `<button class="pkcand${B.sel === c.id ? ' on' : ''}" data-sel="${c.id}"><span><b>${esc(c.name)}</b><br><span class="hint">ID ${c.id} · ${esc(c.cat || '')}${c.score != null ? ` · ${c.score}% o'xshash` : ''}</span></span>${B.sel === c.id ? '<span>✓</span>' : ''}</button>`;
  const selName = ((B.cand || []).concat(B.found || []).find(c => c.id === B.sel) || {}).name;
  $('pkBody').innerHTML = `<button class="tchip back" id="pkBback">‹ ${x.src === 'a' ? 'Artel kodi' : 'Kirim nomi'}${B.re ? " · Bog'langan" : ''}</button>
  <div class="card pkform">
    <div><b class="pkt">${esc(x.name)}</b><div class="hint">${x.src === 'a' ? `Artel jo'natmasida · kod ${esc(x.codes)}` : B.re ? 'kirim faylidagi nom' : `kirim faylida${x.codes ? ` · kod ${esc(x.codes)}` : ''} · ${esc(x.cat || '—')} · ${esc(x.brand || '—')}`}</div>
      ${x.qty ? `<div><span class="pkc q">${x.src === 'a' ? "jo'natma" : 'kirim'} ${nf0.format(Math.round(x.qty))} dona${x.usd ? ' · ' + usd(x.usd) : ''}</span>${x.orders ? `<span class="pkc">${x.orders} ${x.src === 'a' ? 'hujjat' : 'zakaz'}</span>` : ''}</div>` : ''}</div>
    ${B.re ? `<div class="bdcmp"><span>Hozir:<b class="old">${esc(x.pname)}</b><span class="hint">ID ${x.pid}</span></span>
      <span>Yangi:<b>${selName ? esc(selName) : '— tanlang —'}</b>${B.sel ? `<span class="hint">ID ${B.sel}</span>` : ''}</span></div>` : ''}
    <div class="hint">Spravochnikdagi qaysi tovar?${B.cand && B.cand.length ? ' (nomi o\'xshashlari)' : ''}</div>
    ${B.cand == null ? '<div class="empty">Yuklanmoqda…</div>' : B.cand.length ? B.cand.map(opt).join('') : `<div class="hint">O'xshash nom topilmadi — qidiring</div>`}
    <input class="pkin" id="pkQ" placeholder="🔍 Boshqa tovarni nomi yoki ID bo'yicha qidirish" value="${esc(B.q)}">
    ${B.found ? (B.found.length ? B.found.map(opt).join('') : `<div class="hint">Topilmadi</div>`) : ''}
    <div id="pkErr">${B.err ? `<div class="errbox">${esc(B.err)}</div>` : ''}</div>
    <button class="btn primary" id="pkBind" ${B.sel ? '' : 'disabled'}>${PK.busy ? 'Saqlanmoqda…' : B.re ? "↺ Qayta bog'lash" : "Bog'lash"}</button>
    ${B.re ? `<button class="btn" id="pkUnbind" ${PK.busy ? 'disabled' : ''}>✕ Bog'lanishni o'chirish${x.src === 'a' ? ' (kod «Bog\'lanmagan»ga qaytadi)' : ''}</button>`
      : `<div class="pknew"><span class="hint">Spravochnikda umuman yo'q bo'lsa — yangi tovar:</span>
      <div class="pkbtns"><input class="pkin" id="pkNewId" inputmode="numeric" placeholder="Товар Ид"><button class="btn" id="pkNewGo">Yangi tovar ›</button></div></div>`}
  </div>`;
  $('pkBback').onclick = () => { PK.bind = null; pkRenderList(); window.scrollTo(0, 0); };
  document.querySelectorAll('[data-sel]').forEach(b => b.onclick = () => { B.sel = +b.dataset.sel; pkRenderBind(); });
  let t = null;
  $('pkQ').oninput = e => { B.q = e.target.value; clearTimeout(t); t = setTimeout(async () => {
    if (B.q.trim().length < 2) { B.found = null; pkRenderBind(); return; }
    try { const r = await api('pending/search?q=' + encodeURIComponent(B.q.trim())); if (PK.bind === B) { B.found = r.items; pkRenderBind(); const i = $('pkQ'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); } } catch (er) {}
  }, 350); };
  $('pkBind').onclick = async () => {
    if (!B.sel || PK.busy) return;
    if (B.re) return pkRebind(B, B.sel);
    PK.busy = true; pkRenderBind();
    try {
      const r = await api('pending/kirim/bind', {key: x.key, product_id: B.sel});
      const nm = ((B.cand || []).concat(B.found || []).find(c => c.id === B.sel) || {}).name || B.sel;
      PK.res = `<b>✅ Bog'landi: ${esc(x.name)}</b><div class="hint">→ ${esc(nm)} · ${x.src === 'a' ? `jo'natmalar ulandi: ${nf0.format(r.ship_rows || 0)} qator` : r.rec_rows ? `kirim ulandi: ${nf0.format(Math.round(r.rec_qty))} dona` : 'kirim ulandi'} · keyingi fayllarda o'zi taniydi</div>`;
      if (x.src === 'a') { SH.o = null; SH.t = null; }
      PK.bind = null; NEED_REFRESH = true; PK.kir.items = PK.kir.items.filter(i => i.key !== x.key);
      pkRenderList(); window.scrollTo(0, 0); pkLoad();
    } catch (e) { B.err = e.message; }
    PK.busy = false; if (PK.bind) pkRenderBind();
  };
  const ub = $('pkUnbind'); if (ub) ub.onclick = () => pkRebind(B, null);
  const ng = $('pkNewGo'); if (ng) ng.onclick = () => { const id = +($('pkNewId').value || '').trim(); if (!(id > 0)) { B.err = 'Товар Ид ni yozing (raqam)'; pkRenderBind(); return; } PK.bind = null; pkOpen(id, false, x.key); };
}
async function pkRebind(B, pid) {
  if (PK.busy) return;
  const x = B.x;
  PK.busy = true; pkRenderBind();
  try {
    const r = await api('pending/rebind', {key: x.key, product_id: pid});
    const nm = pid ? (((B.cand || []).concat(B.found || []).find(c => c.id === pid) || {}).name || 'ID ' + pid) : null;
    PK.res = pid ? `<b>↺ Qayta bog'landi: ${esc(x.name || x.code)}</b><div class="hint">${esc(x.pname)} → <b>${esc(nm)}</b>${x.src === 'a' ? ` · jo'natmalar ko'chdi: ${nf0.format(r.rows || 0)} qator` : ''}</div>`
      : `<b>✕ Bog'lanish o'chirildi: ${esc(x.name || x.code)}</b><div class="hint">${x.src === 'a' ? "kod «Bog'lanmagan»ga qaytdi" : "keyingi kirim faylida qayta so'raladi"}</div>`;
    PK.bind = null; PK.bl = null; NEED_REFRESH = true;
    if (x.src === 'a' && typeof SH !== 'undefined') { SH.o = null; SH.t = null; }
    if (typeof MX !== 'undefined') MX.od = null;
    pkRenderList(); window.scrollTo(0, 0); pkLoad();
  } catch (e) { B.err = e.message; }
  PK.busy = false; if (PK.bind) pkRenderBind();
}
async function pkCat(cid) {
  if (!cid) return null;
  if (!PK.cat[cid]) PK.cat[cid] = await api('pending/cat/' + cid);
  return PK.cat[cid];
}
async function pkOpen(id, keepRes, kirKey) {
  if (!keepRes) PK.res = null;
  $('pkBody').innerHTML = `<div class="empty">Yuklanmoqda…</div>`; window.scrollTo(0, 0);
  try {
    const d = await api('pending/item/' + id + (kirKey ? '?kirim=' + encodeURIComponent(kirKey) : ''));
    d.kirim = kirKey || null;
    PK.form = d; PK.fq = ""; PK.fr = null; PK.fall = false;
    const last = PK.last && PK.last.grp === PK.grp ? PK.last : null;   // shu kategoriyada oldingi saqlangan tovar
    PK.f = {name: d.item.name || '', category_id: d.cat_id || (last && last.category_id) || null, brand: d.item.brand || '',
            status: (last && last.status) || '', attrs: {}};
    PK.nv = null;
    await pkCat(PK.f.category_id);
    await pkNv(PK.f.category_id);
  } catch (e) { PK.form = null; $('pkBody').innerHTML = `<div class="errbox">${esc(e.message)}</div>`; return; }
  pkRenderForm();
}
function pkBack() { PK.form = null; PK.f = null; pkRenderList(); window.scrollTo(0, 0); }
// o'xshash tovarni qo'lda qidirish (/api/pending/find)
function pkFindHtml() {
  const R = PK.fr;
  if (!PK.fq || PK.fq.length < 2) return '';
  if (!R) return `<div class="hint">Qidirilmoqda…</div>`;
  if (!R.length) return `<div class="hint">«${esc(PK.fq)}» bo'yicha tovar topilmadi</div>`;
  return R.map((s, i) => `<button class="pkcp" data-cf="${i}"><b>${esc(s.name)}</b> <span class="hint">ID ${s.id} · ${esc(s.cat || '')} · ${esc(s.brand || '')}</span></button>`).join('');
}
async function pkFindRun() {
  const q = PK.fq || '', cid = PK.fall ? null : PK.f.category_id;
  if (q.length < 2) return;
  try { const r = await api('pending/find?q=' + encodeURIComponent(q) + (cid ? '&cat=' + cid : '')); if (PK.fq !== q) return; PK.fr = r.items; }
  catch (e) { PK.fr = []; }
}
function pkFindWire() {
  const i = $('pkFind'); if (!i) return;
  const wire = () => document.querySelectorAll('[data-cf]').forEach(b => b.onclick = () => pkCopy(PK.fr[+b.dataset.cf]));
  let tm = null;
  i.oninput = () => {
    clearTimeout(tm); PK.fq = i.value.trim(); PK.fr = null;
    tm = setTimeout(async () => {
      const q = PK.fq;
      await pkFindRun();
      const box = $('pkFindR'); if (box) { box.innerHTML = pkFindHtml(); wire(); }
    }, 350);
  };
  const fa = $('pkFall');
  if (fa) fa.onclick = async () => { PK.fall = !PK.fall; PK.fr = null; await pkFindRun(); pkRenderForm(); };
  wire();
}
async function pkCopy(s) {
  const f = PK.f;
  f.category_id = s.category_id; f.status = s.status || f.status;
  // brend: fayldagisi → tovar nomidagisi → o'xshash tovarniki
  f.brand = (PK.form.item.brand || '').trim() || (PK.nv && PK.nv.brand) || s.brand || f.brand;
  await pkCat(s.category_id);
  f.attrs = {};
  for (const [k, v] of Object.entries(s.attrs || {})) if (/^a\d+$/.test(k) && v != null) f.attrs[+k.slice(1)] = String(v);
  await pkNv(s.category_id, s.id);          // nomdan olinadigan asosiy xususiyatlar o'z holicha qoladi
  pkRenderForm();
}
// tovar nomidan olinadigan qiymatlar (diagonal, litr, BTU…) va brend — formaga tavsiya sifatida yoziladi
async function pkNv(cid, src) {
  const f = PK.f;
  if (!cid || !f) return;
  try {
    const r = await api(`pending/nameval?name=${encodeURIComponent(f.name || PK.form.item.name || '')}&cat=${cid}${src ? '&src=' + src : ''}`);
    PK.nv = {cid, attrs: r.attrs || {}, brand: r.brand || null};
  } catch (e) { PK.nv = {cid, attrs: {}, brand: null}; return; }
  for (const [k, v] of Object.entries(PK.nv.attrs)) f.attrs[+k] = String(v);
  if (!f.brand.trim() && PK.nv.brand) f.brand = PK.nv.brand;
}
const pkFromName = (slot) => PK.nv && PK.nv.cid === PK.f.category_id && PK.nv.attrs[slot] != null && String(PK.nv.attrs[slot]) === String(PK.f.attrs[slot] ?? '');
// Ro'yxatli maydon (datalist o'rniga): bosilganda — hamma variantlar (yozilgan qiymat o'chirilmasdan ham),
// yozilsa — filtrlanadi; variant tanlansa qiymat almashadi. Yangi qiymatni yozish ham mumkin.
function comboWire(root) {
  if (!root) return;
  root.querySelectorAll('input[list]').forEach(inp => {
    const dl = document.getElementById(inp.getAttribute('list'));
    const opts = dl ? [...dl.options].map(o => o.value).filter(Boolean) : [];
    inp.removeAttribute('list');
    if (!opts.length) return;
    inp.classList.add('cbx'); inp.setAttribute('autocomplete', 'off');
    const box = document.createElement('div'); box.className = 'cbl'; box.hidden = true; inp.after(box);
    let typed = false;
    const show = () => {
      const q = typed ? inp.value.trim().toLowerCase() : '';
      const L = opts.filter(v => !q || v.toLowerCase().includes(q)).slice(0, 60);
      box.innerHTML = L.map(v => `<button type="button" data-v="${esc(v)}" class="${v === inp.value ? 'on' : ''}">${esc(v)}</button>`).join('');
      box.hidden = !L.length;
    };
    inp.addEventListener('focus', () => { typed = false; show(); });
    inp.addEventListener('click', () => { if (box.hidden) { typed = false; show(); } });
    inp.addEventListener('input', () => { if (inp.dataset.cbset) return; typed = true; show(); });
    inp.addEventListener('blur', () => setTimeout(() => { box.hidden = true; }, 150));
    box.addEventListener('pointerdown', e => e.preventDefault());     // fokus inputda qoladi
    box.addEventListener('click', e => {
      const b = e.target.closest('[data-v]'); if (!b) return;
      inp.value = b.dataset.v; inp.dataset.cbset = '1';
      inp.dispatchEvent(new Event('input', {bubbles: true}));
      delete inp.dataset.cbset; box.hidden = true; typed = false; inp.blur();
    });
  });
}
function pkRenderForm() {
  const d = PK.form, f = PK.f, x = d.item, C = PK.cat[f.category_id];
  const grp = {}; d.categories.forEach(c => (grp[c.grp] = grp[c.grp] || []).push(c));
  const dl = (id, vals) => `<datalist id="${id}">${(vals || []).map(v => `<option value="${esc(v)}">`).join('')}</datalist>`;
  const attrsHtml = !f.category_id ? `<div class="hint">Avval kategoriyani tanlang — xususiyatlar shundan keyin chiqadi</div>`
    : !C ? `<div class="empty">Yuklanmoqda…</div>`
    : !C.attrs.length ? `<div class="hint">Bu kategoriyada xususiyat yo'q</div>`
    : `<div class="pkg2">${C.attrs.map(a => `<div class="pkf"><label>${esc(a.name)}${a.unit ? ', ' + esc(a.unit) : ''}${pkFromName(a.slot) ? ' <span class="pknm">nomdan</span>' : ''}</label>
        <input class="pkin${pkFromName(a.slot) ? ' nm' : ''}" data-a="${a.slot}" ${a.type === 'number' ? 'inputmode="decimal"' : ''} list="pkA${a.slot}" value="${esc(f.attrs[a.slot] ?? '')}" placeholder="${a.values.length ? 'tanlang' : ''}">
        ${dl('pkA' + a.slot, a.values)}</div>`).join('')}</div>
      <div class="hint">Ro'yxatda — bazadagi mavjud qiymatlar; yangisini ham yozish mumkin</div>`;
  $('pkBody').innerHTML = `<button class="tchip back" id="pkBack">‹ ${esc(PK.grp == null ? 'Kutayotganlar' : (PK.grp === '—' ? "Kategoriyasi ko'rsatilmagan" : PK.grp))}</button>
  ${PK.res ? `<div class="card pkok" style="margin-top:8px">${PK.res}</div>` : ''}
  <div class="card pkform">
    <div><b class="pkt">${esc(x.name || '—')}</b><div class="hint">ID ${x.id}${x.category || x.brand ? ` · faylda: ${esc(x.category || '—')} · ${esc(x.brand || '—')}` : ''}</div><div>${pkChips(x)}</div></div>
    <div class="pksim"><span class="hint">📋 O'xshash tovardan to'ldirish — kategoriya, brend, status va xususiyatlar ko'chiriladi${d.similar.length ? ':' : ''}</span>
      ${d.similar.map((s, i) => `<button class="pkcp" data-cp="${i}"><b>${esc(s.name)}</b> <span class="hint">${s.score}% · ID ${s.id}</span></button>`).join('')}
      <input class="pkin" id="pkFind" type="search" autocomplete="off" placeholder="🔍 O'zim qidiraman: model yoki tovar ID" value="${esc(PK.fq || '')}">
      ${f.category_id ? `<span class="hint pkfc">${PK.fall ? 'butun spravochnikdan' : `faqat «${esc((d.categories.find(c => c.id === f.category_id) || {}).name || '')}» ichida`} · <button class="lnk" id="pkFall">${PK.fall ? 'shu kategoriya ichida' : 'hammasidan qidirish'}</button></span>` : ''}
      <div id="pkFindR">${pkFindHtml()}</div></div>
    <div class="pkf"><label>Tovar nomi *</label><input class="pkin" id="pkName" value="${esc(f.name)}"></div>
    <div class="pkg2">
      <div class="pkf"><label>Kategoriya *</label><select class="pkin" id="pkCat"><option value="">— tanlang —</option>
        ${Object.keys(grp).map(g => `<optgroup label="${esc(g)}">${grp[g].map(c => `<option value="${c.id}" ${c.id === f.category_id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</optgroup>`).join('')}</select></div>
      <div class="pkf"><label>Brend *${PK.nv && PK.nv.brand && f.brand === PK.nv.brand && !(x.brand || '').trim() ? ' <span class="pknm">nomdan</span>' : ''}</label><input class="pkin" id="pkBrand" list="pkBr" value="${esc(f.brand)}">${dl('pkBr', C ? C.brands : [])}</div>
    </div>
    <div class="pkf"><label>Status</label><div class="pkst">${d.statuses.map(s => `<button class="${s === f.status ? 'on' : ''}" data-st="${esc(s)}">${esc(s)}</button>`).join('')}
      <input class="pkin sm" id="pkStatus" placeholder="boshqa" value="${d.statuses.includes(f.status) ? '' : esc(f.status)}"></div></div>
    <div class="pksec">Xususiyatlar${C && f.category_id ? ' — ' + esc((d.categories.find(c => c.id === f.category_id) || {}).name || '') : ''}</div>
    ${attrsHtml}
    <div id="pkErr"></div>
    <div class="pkbtns"><button class="btn" id="pkSave" ${PK.busy ? 'disabled' : ''}>${PK.busy ? 'Saqlanmoqda…' : 'Saqlash'}</button>
      <button class="btn primary" id="pkNext" ${PK.busy ? 'disabled' : ''}>Saqlash va keyingisi ›</button></div>
  </div>`;
  $('pkBack').onclick = pkBack;
  $('pkName').oninput = e => { f.name = e.target.value; };
  $('pkBrand').oninput = e => { f.brand = e.target.value; };
  $('pkStatus').oninput = e => { f.status = e.target.value; document.querySelectorAll('.pkst [data-st]').forEach(b => b.classList.remove('on')); };
  document.querySelectorAll('.pkst [data-st]').forEach(b => b.onclick = () => { f.status = f.status === b.dataset.st ? '' : b.dataset.st; pkRenderForm(); });
  document.querySelectorAll('.pkin[data-a]').forEach(i => i.oninput = () => { f.attrs[+i.dataset.a] = i.value; });
  $('pkCat').onchange = async e => { f.category_id = +e.target.value || null; f.attrs = {}; PK.fr = null; pkRenderForm(); if (f.category_id) { await pkCat(f.category_id); await pkNv(f.category_id); } await pkFindRun(); pkRenderForm(); };
  document.querySelectorAll('[data-cp]').forEach(b => b.onclick = () => pkCopy(d.similar[+b.dataset.cp]));
  pkFindWire();
  $('pkSave').onclick = () => pkSave(false);
  comboWire($('pkBody'));
  $('pkNext').onclick = () => pkSave(true);
}
async function pkSave(next) {
  const f = PK.f, x = PK.form.item, err = m => { $('pkErr').innerHTML = `<div class="errbox">${esc(m)}</div>`; };
  if (!f.name.trim()) return err('Tovar nomini yozing');
  if (!f.category_id) return err('Kategoriyani tanlang');
  if (!f.brand.trim()) return err('Brendni yozing');
  PK.busy = true; pkRenderForm();
  try {
    const r = await api('pending/save', {product_id: x.id, name: f.name.trim(), category_id: f.category_id, brand: f.brand.trim(),
                                         status: f.status || null, attrs: f.attrs, kirim_key: PK.form.kirim || null});
    const parts = [r.sales_rows ? `savdo ${nf0.format(r.sales_rows)} qator (${money(r.sales_amount)})` : '',
                   r.stock_rows ? `qoldiq ${nf0.format(Math.round(r.stock_qty))} dona` : '', r.rec_rows ? `kirim ${nf0.format(Math.round(r.rec_qty))} dona` : '', r.mx_rows ? `matritsa ${nf0.format(r.mx_rows)} qator` : ''].filter(Boolean);
    PK.res = `<b>✅ Saqlandi: ${esc(f.name)}</b><div class="hint">${parts.length ? 'Ulandi: ' + parts.join(' · ') : 'Kutayotgan qator yo\'q edi'}</div>`;
    NEED_REFRESH = true;
    try { tg && tg.HapticFeedback && tg.HapticFeedback.notificationOccurred('success'); } catch (e) {}
    PK.last = {grp: PK.grp, category_id: f.category_id, status: f.status};
    PK.busy = false; PK.form = null; PK.f = null;
    PK.list.items = PK.list.items.filter(i => i.id !== x.id);          // darhol ro'yxatdan chiqadi
    const rest = PK.grp != null ? PK.list.items.filter(i => pkKey(i) === PK.grp).sort(pkOrd) : [];
    if (next && rest.length) pkOpen(rest[0].id, true); else { pkRenderList(); window.scrollTo(0, 0); }
    pkLoad();
  } catch (e) { PK.busy = false; pkRenderForm(); err(e.message); }
}
// ============================================================ ✏️ TOVARLAR (024_edits.sql)
// Spravochnikdagi tovarni fayl yuklamay tahrirlash. Qo'lda o'zgartirilgan maydon keyingi spravochnik faylida
// saqlanib qoladi; fayldagi farq ko'rsatiladi va «↺ fayldagiga qaytarish» mumkin.
const ED = {q: '', items: null, seq: 0, d: null, f: null, busy: false, res: null, focus: false};
const ED_BASE = {name: 'Tovar nomi', category_id: 'Kategoriya', brand: 'Brend', status: 'Status'};
async function edSearch() {
  const q = ED.q, seq = ++ED.seq;
  if (q.length < 2) { ED.items = null; return edRender(); }
  try { const r = await api('pending/prod/search?q=' + encodeURIComponent(q)); if (seq !== ED.seq) return; ED.items = r.items; }
  catch (e) { if (seq === ED.seq) ED.items = {err: e.message}; }
  if (!ED.d) edRender();
}
function edRender() {
  const host = $('edBody');
  if (!host) return;
  if (ED.d) return edRenderForm();
  const it = ED.items;
  host.innerHTML = `${ED.res ? `<div class="card pkok">${ED.res}</div>` : ''}
    <div class="hint pkh">Spravochnikdagi istalgan tovar: nomi, kategoriyasi, brendi, statusi va xususiyatlari — fayl yuklamasdan. Qo'lda o'zgartirilgani keyingi spravochnik faylida saqlanib qoladi.</div>
    <input class="pkin" id="edQ" placeholder="🔍 Tovar nomi yoki ID" value="${esc(ED.q)}" autocomplete="off">
    ${!it ? `<div class="hint" style="text-align:center;margin-top:8px">Kamida 2 ta harf yoki ID yozing</div>`
      : it.err ? `<div class="errbox">${esc(it.err)}</div>`
      : it.length ? `<div class="pkl">${it.map(x => `<div class="pkr"><div><b>${esc(x.name)}</b><span class="m">ID ${x.id} · ${esc(x.cat)} · ${esc(x.brand || '—')}${x.status ? ' · ' + esc(x.status) : ''}</span>
          <div>${x.chips.map(c => `<span class="bdchip">${esc(c)}</span>`).join('')}${x.edited ? `<span class="bdchip m">✏️ qo'lda o'zgartirilgan</span>` : ''}${x.diff ? `<span class="bdchip y">faylda boshqacha</span>` : ''}</div></div>
          <button class="pkgo" data-ed="${x.id}">✏️ Tahrirlash</button></div>`).join('')}</div>`
      : `<div class="card"><div class="empty">Topilmadi</div></div>`}`;
  const i = $('edQ');
  if (ED.focus) { i.focus(); i.setSelectionRange(i.value.length, i.value.length); }
  let t = null;
  i.oninput = e => { ED.focus = true; clearTimeout(t); t = setTimeout(() => { ED.q = e.target.value.trim(); edSearch(); }, 350); };
  i.onblur = () => { ED.focus = false; };
  host.querySelectorAll('[data-ed]').forEach(b => b.onclick = () => edOpen(+b.dataset.ed));
}
async function edOpen(id, keepRes) {
  if (!keepRes) ED.res = null;
  $('edBody').innerHTML = `<div class="empty">Yuklanmoqda…</div>`; window.scrollTo(0, 0);
  try {
    const d = await api('pending/prod/' + id);
    ED.d = d;
    const x = d.item;
    ED.f = {name: x.name, category_id: x.category_id, brand: x.brand || '', status: x.status || '', attrs: {}};
    for (const [k, v] of Object.entries(x.attrs || {})) ED.f.attrs[+k] = v == null ? '' : String(v);
    await pkCat(x.category_id);
  } catch (e) { ED.d = null; $('edBody').innerHTML = `<div class="errbox">${esc(e.message)}</div>`; return; }
  edRenderForm();
}
function edRenderForm() {
  const d = ED.d, f = ED.f, x = d.item, C = PK.cat[f.category_id], E = d.edits || {vals: {}, diff: {}};
  const grp = {}; d.categories.forEach(c => (grp[c.grp] = grp[c.grp] || []).push(c));
  const dl = (id, vals) => `<datalist id="${id}">${(vals || []).map(v => `<option value="${esc(v)}">`).join('')}</datalist>`;
  const ed = k => (k in E.vals ? ' edm' : '');
  const lab = k => (k in E.vals ? ` <span class="bdchip m">✏️ qo'lda</span>` : '');
  const catName = id => (d.categories.find(c => c.id === +id) || {}).name || id;
  const diffRow = (k, label) => (k in E.diff ? `<div class="edd"><span>Faylda: <b>${esc(k === 'category_id' ? catName(E.diff[k]) : (E.diff[k] ?? '—'))}</b></span><button data-rv="${k}">↺ fayldagiga qaytarish</button></div>` : '');
  const attrsHtml = !C ? `<div class="empty">Yuklanmoqda…</div>`
    : !C.attrs.length ? `<div class="hint">Bu kategoriyada xususiyat yo'q</div>`
    : `<div class="pkg2">${C.attrs.map(a => `<div class="pkf"><label>${esc(a.name)}${a.unit ? ', ' + esc(a.unit) : ''}${lab('a' + a.slot)}</label>
        <input class="pkin${ed('a' + a.slot)}" data-a="${a.slot}" ${a.type === 'number' ? 'inputmode="decimal"' : ''} list="edA${a.slot}" value="${esc(f.attrs[a.slot] ?? '')}">
        ${dl('edA' + a.slot, a.values)}${diffRow('a' + a.slot)}</div>`).join('')}</div>`;
  const ndiff = Object.keys(E.diff || {}).length, nval = Object.keys(E.vals || {}).length;
  $('edBody').innerHTML = `<button class="tchip back" id="edBack">‹ Qidiruv</button>
  ${ED.res ? `<div class="card pkok" style="margin-top:8px">${ED.res}</div>` : ''}
  <div class="card pkform">
    <div><b class="pkt">${esc(x.name)}</b><div class="hint">ID ${x.id}${x.file ? ` · spravochnik: ${esc(x.file)}` : ''}${nval ? ` · qo'lda o'zgartirilgan: ${nval} maydon` : ''}</div></div>
    ${ndiff ? `<div class="edd"><span>⚠ Oxirgi spravochnik faylida ${ndiff} ta maydon boshqacha — sizniki saqlab qolindi</span><button data-rv="*">↺ hammasini fayldagiga</button></div>` : ''}
    <div class="pkf"><label>Tovar nomi *${lab('name')}</label><input class="pkin${ed('name')}" id="edName" value="${esc(f.name)}">${diffRow('name')}</div>
    <div class="pkg2">
      <div class="pkf"><label>Kategoriya *${lab('category_id')}</label><select class="pkin${ed('category_id')}" id="edCat">
        ${Object.keys(grp).map(g => `<optgroup label="${esc(g)}">${grp[g].map(c => `<option value="${c.id}" ${c.id === f.category_id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</optgroup>`).join('')}</select>${diffRow('category_id')}</div>
      <div class="pkf"><label>Brend *${lab('brand')}</label><input class="pkin${ed('brand')}" id="edBrand" list="edBr" value="${esc(f.brand)}">${dl('edBr', C ? C.brands : [])}${diffRow('brand')}</div>
    </div>
    <div class="pkf"><label>Status${lab('status')}</label><div class="pkst">${d.statuses.map(s => `<button class="${s === f.status ? 'on' : ''}" data-st="${esc(s)}">${esc(s)}</button>`).join('')}
      <input class="pkin sm" id="edStatus" placeholder="boshqa" value="${d.statuses.includes(f.status) ? '' : esc(f.status)}"></div>${diffRow('status')}</div>
    <div class="pksec">Xususiyatlar — ${esc(catName(f.category_id))}</div>
    ${attrsHtml}
    <div id="edErr"></div>
    <button class="btn primary" id="edSave" ${ED.busy ? 'disabled' : ''}>${ED.busy ? 'Saqlanmoqda…' : 'Saqlash'}</button>
    <div class="hint">O'zgarish darhol barcha tablarga kiradi (filtr, Qirqim, Tovarlar). Qo'lda o'zgartirilgan maydon keyingi spravochnik faylida saqlanib qoladi; faylda boshqacha bo'lsa — shu yerda ko'rsatiladi.</div>
  </div>`;
  $('edBack').onclick = () => { ED.d = null; ED.f = null; edRender(); window.scrollTo(0, 0); };
  $('edName').oninput = e => { f.name = e.target.value; };
  $('edBrand').oninput = e => { f.brand = e.target.value; };
  $('edStatus').oninput = e => { f.status = e.target.value; document.querySelectorAll('#edBody .pkst [data-st]').forEach(b => b.classList.remove('on')); };
  document.querySelectorAll('#edBody .pkst [data-st]').forEach(b => b.onclick = () => { f.status = f.status === b.dataset.st ? '' : b.dataset.st; edRenderForm(); });
  document.querySelectorAll('#edBody .pkin[data-a]').forEach(i => i.oninput = () => { f.attrs[+i.dataset.a] = i.value; });
  $('edCat').onchange = async e => { f.category_id = +e.target.value; f.attrs = {}; edRenderForm(); await pkCat(f.category_id); edRenderForm(); };
  document.querySelectorAll('#edBody [data-rv]').forEach(b => b.onclick = async () => {
    b.disabled = true;
    try { await api(`pending/prod/${x.id}/revert`, {field: b.dataset.rv}); ED.res = `<b>↺ Fayldagi qiymat qaytarildi</b>`; NEED_REFRESH = true; edOpen(x.id, true); }
    catch (er) { b.disabled = false; $('edErr').innerHTML = `<div class="errbox">${esc(er.message)}</div>`; }
  });
  $('edSave').onclick = edSave;
  comboWire($('edBody'));
}
async function edSave() {
  const f = ED.f, x = ED.d.item, err = m => { $('edErr').innerHTML = `<div class="errbox">${esc(m)}</div>`; };
  if (!f.name.trim()) return err('Tovar nomini yozing');
  if (!f.brand.trim()) return err('Brendni yozing');
  ED.busy = true; edRenderForm();
  try {
    const r = await api('pending/prod/' + x.id, {name: f.name.trim(), category_id: f.category_id, brand: f.brand.trim(), status: f.status || null, attrs: f.attrs});
    const C = PK.cat[f.category_id] || {attrs: []};
    const nm = k => ED_BASE[k] || ((C.attrs.find(a => 'a' + a.slot === k) || {}).name) || k;
    ED.res = r.changed.length ? `<b>✅ Saqlandi</b><div class="hint">O'zgardi: ${r.changed.map(nm).map(esc).join(', ')}</div>` : `<b>O'zgarish yo'q</b>`;
    if (r.changed.length) { NEED_REFRESH = true; ED.items = null; if (ED.q) edSearch(); }
    try { tg && tg.HapticFeedback && tg.HapticFeedback.notificationOccurred('success'); } catch (e) {}
    ED.busy = false; edOpen(x.id, true);
  } catch (e) { ED.busy = false; edRenderForm(); err(e.message); }
}
async function loadHistory() {
  const host = $('upHist');
  let data;
  try { data = await api('uploads?limit=30'); } catch (e) { host.innerHTML = `<div class="errbox">${esc(e.message)}</div>`; return; }
  const fmt = s => { if (!s) return ''; const d = new Date(s); return d.toLocaleString('ru-RU', {day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'}); };
  const stName = {done: 'yuklandi', failed: 'xato', started: 'jarayonda'};
  host.innerHTML = data.uploads.length ? data.uploads.map(u => `<button class="hrow" data-id="${u.id}">
      <span class="hk">${esc(u.kind_name)}${u.period ? ` · <span class="num">${esc(u.period)}</span>` : ''}</span>
      <span class="st ${u.status}">${stName[u.status] || u.status}</span>
      <span class="hm num">#${u.id} · ${fmt(u.started_at)} · ${esc(u.file_name || '')}${u.rows_loaded != null ? ` · ${nf0.format(u.rows_loaded)} qator` : ''}</span>
      ${u.missing ? `<span class="xlbtn" role="button" tabindex="0" data-u="${u.id}">📎 Spravochnikda yo'q: ${u.missing} ta — Excel'ni botga yuborish</span>` : ''}
      ${u.text || u.error ? `<span class="report" hidden>${u.text ? repFold(u.text) : esc(u.error)}</span>` : ''}
    </button>`).join('') : `<div class="empty">Hali yuklash bo'lmagan.</div>`;
  host.querySelectorAll('.hrow').forEach(b => b.onclick = e => { if (e.target.closest('details')) return; const r = b.querySelector('.report'); if (r) r.hidden = !r.hidden; });
  host.querySelectorAll('.xlbtn').forEach(x => x.onclick = e => { e.stopPropagation(); sendMissing(x, `uploads/${x.dataset.u}/missing`); });
}
async function refreshMeta() {
  try { META = await api('meta'); updMeta(); } catch (e) {}
  if ((!st.cat || !allScopes().some(c => c.key === st.cat)) && META.categories.length) st.cat = defaultScope();
  resetView();
  if (META.data_to) { if (st.preset) [st.from, st.to] = presetRange(st.preset); load(); }
}
(() => {
  const drop = $('drop'), inp = $('fileIn');
  inp.onchange = () => { uploadFile(inp.files[0]); inp.value = ''; };
  ['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', e => { const f = e.dataTransfer.files && e.dataTransfer.files[0]; if (f) uploadFile(f); });
  $('upRefresh').onclick = loadHistory;
  const exp = (id, path) => { const b = $(id); b.onclick = async () => {
    const html0 = b.innerHTML; b.disabled = true; b.innerHTML = 'Tayyorlanmoqda…';
    try { await api(path, {}); b.innerHTML = '✅ Botga yuborildi<small>chatni oching</small>'; try { tg && tg.HapticFeedback && tg.HapticFeedback.notificationOccurred('success'); } catch (e) {} }
    catch (e) { b.innerHTML = `❌ ${esc(e.message)}`; }
    setTimeout(() => { b.innerHTML = html0; b.disabled = false; }, 4000);
  }; };
  exp('expProducts', 'export/products'); exp('expPending', 'export/pending');
})();

async function init() {
  try { META = await api('meta'); }
  catch (e) { showError(e); return; }
  if (META.can_upload) { $('upBtn').hidden = false; $('upLimit').textContent = `.xlsx, ${META.max_upload_mb} MB gacha`; }
  if (!META.categories.length || !META.data_to) {
    $('kpis').innerHTML = `<div class="errbox">${!META.categories.length ? "Hali kategoriya yo'q" : "Bazada hali savdo yo'q"} — ${META.can_upload ? "«📥 Yuklash» bo'limidan fayllarni yuklang: tovar spravochnigi, filial spravochnigi, keyin savdo." : "administrator ma'lumot yuklashini kuting."}</div>`;
    if (META.can_upload) setView('upload');
    return;
  }
  updMeta();
  if (META.fx_rate) $('fxInfo').textContent = ` Dollar kursi: ${nf0.format(META.fx_rate)} so'm (tannarx = soni × kirim narxi × kurs).`;
  st.cat = defaultScope();
  [st.from, st.to] = presetRange(st.preset);
  load();
}
// ============================================================ TA'MINOT
// ⚠ Signallar · Zakaz · Yo'lda · Kirim · Prognoz · Ta'minotchi (021_receipts.sql). Hozircha: Kirim va signallar.
const TM = {sec: 'o', sv: 'q', dim: 'cat', open: new Set(), data: null, sig: null, sigF: 'new', sigOpen: null, seq: 0, lim: 30};
const TM_SEC = [['s', '⚠'], ['o', 'Oqim'], ['z', 'Zakaz'], ['y', "Yo'lda"], ['k', 'Kirim'], ['p', 'Prognoz'], ['t', "Ta'minotchi"]];
const TM_WAIT = {
  z: ["Ta'minotchiga zakazlar", "ochiq zakazlar, kechikkanlar, qisman kelganlar va Matritsa → Zakaz bilan bog'lash", '2_taminotchiga_zakaz'],
  y: ["Yo'ldagi tovarlar", "kelish taqvimi, «kelguncha qoldiq tugaydi» SKU'lar", '3_yoldagi_tovarlar'],
  p: ['Oylik kirim prognozi', "prognoz bajarilishi, orqada qolgan SKU'lar, prognozdan tashqari kirim", '1_kirim_prognozi'],
  t: ["Ta'minotchilar reytingi", "o'z vaqtida va to'liq yetkazish, haqiqiy muddat (zakaz fayli kerak)", '2_taminotchiga_zakaz'],
};
function loadSupplyTab() { STALE.Taminot = false; TM.data = null; TM.sig = null; FL.d = null; NX.d = null; SUP.g = null; SUP.r = null; SH.o = null; SH.t = null; renderTm(); }
function tmSeg() {
  tmSigUpd();
  // signallar — tablar orasida emas, tepada «Filtr» yonidagi qizil tugmada (tmSigBtn)
  return `<div class="seg tmseg" id="tmSeg">${TM_SEC.filter(([k]) => k !== 's').map(([k, l]) => `<button data-s="${k}" aria-pressed="${TM.sec === k}">${l}</button>`).join('')}</div>`;
}
function tmSigUpd() {
  const b = $('tmSigBtn'); if (!b) return;
  b.hidden = TAB !== 'Taminot' || $('viewAnalytics').hidden;
  const n = TM.sig ? TM.sig.count.new : 0;
  b.textContent = n ? `⚠ ${nf0.format(n)} signal` : '⚠ Signallar';
  b.classList.toggle('hot', !!n);
  b.setAttribute('aria-pressed', TM.sec === 's');
}
$('tmSigBtn').onclick = () => { if (TM.sec === 's') return; TM.sec = 's'; renderTm(); window.scrollTo(0, 0); };
function tmWire(host) {
  host.querySelectorAll('#tmSeg [data-s]').forEach(b => b.onclick = () => { if (TM.sec === b.dataset.s) return; TM.sec = b.dataset.s; renderTm(); window.scrollTo(0, 0); });
}
async function renderTm() {
  const host = $('tmBody'), seq = ++TM.seq;
  if (!TM.sig) api('supply/signals?status=all', filters()).then(r => { if (seq !== TM.seq && TM.sig) return; TM.sig = r; const s = $('tmSeg'); if (s) { s.outerHTML = tmSeg(); tmWire(host); } if (TM.sec === 's' && TM.sv === 'l') renderTm(); }).catch(() => {});
  if (TM.sec === 's') return (TM.sv || 'q') === 'q' ? tmNmx(host) : tmSignals(host);
  if (TM.sec === 'o') return tmOqim(host);
  if (TM.sec === 't') return tmSup(host);
  if (TM.sec === 'z') return tmZakaz(host);
  if (TM.sec === 'y') return tmYolda(host);
  if (TM.sec !== 'k') {
    const w = TM_WAIT[TM.sec];
    host.innerHTML = `${tmSeg()}<div class="card tmwait"><b>${w[0]}</b><span>${w[1]}</span>
      <span class="hint">Bu bo'lim «${w[2]}» fayli botga yuklangach ishlaydi. Fayl formatini kelishib olamiz — shablon bor.</span></div>`;
    return tmWire(host);
  }
  if (!TM.data) {
    host.innerHTML = `${tmSeg()}<div class="empty">Yuklanmoqda…</div>`; tmWire(host);
    try {
      // davr — kirimning o'z oxirgi sanasidan (savdo boshqa kunda tugashi mumkin)
      const F = filters();
      if (st.preset && TM.last) [F.date_from, F.date_to] = presetRange(st.preset, TM.last);
      let d = await api('supply/kirim', F);
      if (st.preset && d.last && d.last !== TM.last) {
        TM.last = d.last; [F.date_from, F.date_to] = presetRange(st.preset, d.last);
        if (F.date_to !== d.to) d = await api('supply/kirim', F);
      }
      if (seq !== TM.seq) return; TM.data = d;
    }
    catch (e) { if (seq === TM.seq) { host.innerHTML = `${tmSeg()}<div class="errbox">${esc(e.message)}</div>`; tmWire(host); } return; }
  }
  tmKirim(host);
}
function tmAgg(d) {
  const P = d.prods, S = d.sups, W = d.whs;
  const key = {cat: r => P[r[0]] ? P[r[0]][1] : 0, sup: r => r[2], wh: r => r[1], brand: r => P[r[0]] ? P[r[0]][3] || '—' : '—', mx: r => r[r.length - 1] ?? 2}[TM.dim];
  const nm = {cat: (k, r) => P[r[0]] ? P[r[0]][2] : '—', sup: k => S[k] || '—', wh: k => W[k] || '—', brand: k => k, mx: k => ['🚫 Nematritsa', 'Matritsada', 'Matritsasiz kategoriya'][k]}[TM.dim];
  const G = new Map();
  const g = (r) => { const k = key(r); if (!G.has(k)) G.set(k, {k, name: nm(k, r), usd: 0, qty: 0, pu: 0, pq: 0, mu: [0, 0, 0], ord: new Set(), sku: new Map()}); return G.get(k); };
  for (const r of d.rows) {
    const x = g(r), m = r[6] ?? 2; x.usd += r[5]; x.qty += r[4]; x.mu[m] += r[5]; if (d.orders[r[3]]) x.ord.add(r[3]);
    const s = x.sku.get(r[0]) || {pid: r[0], usd: 0, qty: 0, mu: [0, 0, 0], wh: new Map(), wm: new Map()}; s.usd += r[5]; s.qty += r[4]; s.mu[m] += r[5];
    s.wh.set(r[1], (s.wh.get(r[1]) || 0) + r[4]); s.wm.set(r[1], m); x.sku.set(r[0], s);
  }
  for (const r of d.prev || []) { const x = g([r[0], r[1], r[2], 0, 0, 0, r[5]]); x.pu += r[4]; x.pq += r[3]; }
  return [...G.values()].filter(x => x.qty || x.pq).sort((a, b) => b.usd - a.usd || b.pu - a.pu);
}
function tmChart(daily) {
  if (!daily || daily.length < 2) return '';
  const W = 340, H = 120, n = daily.length, mx = Math.max(...daily.map(x => x[1]), 1), bw = (W - 16) / n;
  const bars = daily.map((x, i) => { const h = x[1] / mx * (H - 22); return `<rect x="${8 + i * bw + bw * .16}" y="${H - 18 - h}" width="${bw * .68}" height="${Math.max(0, h)}" rx="1.5" fill="var(--accent)"><title>${dm(x[0])} · ${usd(x[1])} · ${nf0.format(x[2])} dona</title></rect>`; }).join('');
  const step = Math.max(1, Math.ceil(n / 6));
  let lbl = ''; for (let i = 0; i < n; i += step) lbl += `<text x="${8 + i * bw + bw / 2}" y="${H - 4}" font-size="9.5" fill="var(--muted)" text-anchor="middle">${dm(daily[i][0])}</text>`;
  return `<div class="card"><div class="sh"><span class="label">Kunlik kirim · $</span><span class="hint" id="tmTip">ustunni bossangiz — kun</span></div>
    <svg viewBox="0 0 ${W} ${H}" class="tmbars" style="width:100%;height:${H}px;display:block">${bars}${lbl}</svg></div>`;
}
function tmKirim(host) {
  const d = TM.data;
  if (!d.has) {
    host.innerHTML = `${tmSeg()}<div class="card tmwait"><b>Omborga kirim hali yuklanmagan</b><span>«📥» orqali kirim faylini yuklang (kirim_tovarlar_….xlsx) — ustunlar: Буюртма коди, Таъминотчи, Омбор, Товар коди, Товар, Миқдори, Кабул вақти…</span></div>`;
    return tmWire(host);
  }
  const G = tmAgg(d), T = G.reduce((a, x) => ({usd: a.usd + x.usd, qty: a.qty + x.qty, pu: a.pu + x.pu, mu: a.mu.map((v, i) => v + x.mu[i])}), {usd: 0, qty: 0, pu: 0, mu: [0, 0, 0]});
  // matritsa bo'yicha: 1 — matritsada, 0 — nematritsa, 2 — kategoriyasi matritsada yo'q
  const mxBar = (mu, tot) => `<span class="tmmx">${[1, 0, 2].map(i => mu[i] > 0 ? `<i class="m${i}" style="width:${(mu[i] / (tot || 1) * 100).toFixed(1)}%"></i>` : '').join('')}</span>`;
  const mpct = (v, tot) => (tot ? Math.round(v / tot * 100) : 0) + '%';
  const ords = new Set(d.rows.map(r => r[3]).filter(i => d.orders[i])), sups = new Set(d.rows.map(r => r[2]));
  const noOrd = d.rows.filter(r => !d.orders[r[3]]).reduce((a, r) => a + r[5], 0);
  const dp = (c, p) => (p > 0 ? (c - p) / p * 100 : null);
  const pill2 = v => (v == null ? '' : `<span class="num ${v >= 0 ? 'good' : 'bad'}">${v >= 0 ? '▲' : '▼'} ${nf1.format(Math.abs(v))}%</span>`);
  const cw = d.cmp ? `${CMP_SHORT[st.compare]} ${dm(d.cmp[0])}–${dm(d.cmp[1])}` : '';
  const skuRow = s => { const p = d.prods[s.pid] || ['ID ' + s.pid]; const wh = [...s.wh.entries()].sort((a, b) => b[1] - a[1]).map(([w, q]) => `${s.wm.get(w) === 0 ? '<b class="bad">🚫 ' : ''}${esc((d.whs[w] || '').replace(/ омбори$/, ''))} ${nf0.format(q)}${s.wm.get(w) === 0 ? '</b>' : ''}`).join(' · ');
    const tag = TM.dim === 'mx' ? '' : s.mu[1] === 0 && s.mu[0] > 0 ? '<span class="pill2 r">nematritsa</span>' : s.mu[0] > 0 ? '<span class="pill2 y">qisman nematritsa</span>' : '';
    return `<div class="tmrow"><span class="a"><b>${esc(p[0])}</b>${tag}<span class="h">${wh}</span></span><span class="r"><b class="num">${usd(s.usd)}</b><span class="h num">${nf0.format(s.qty)} dona</span></span></div>`; };
  const rows = G.slice(0, TM.lim).map(x => { const op = TM.open.has(x.k);
    return `<button class="tmrow tmb" data-k="${esc(String(x.k))}"><span class="a"><b>${op ? '▾' : '▸'} ${esc(x.name || '—')}</b><span class="h">${nf0.format(x.qty)} dona${x.ord.size ? ` · ${x.ord.size} zakaz` : ''}</span>
      ${TM.dim === 'mx' ? '' : x.mu[0] + x.mu[1] > 0 ? `${mxBar(x.mu, x.usd)}<span class="h">matritsa ${mpct(x.mu[1], x.usd)}${x.mu[0] ? ` · <b class="bad">nematritsa ${usd(x.mu[0])} (${mpct(x.mu[0], x.usd)})</b>` : ''}${x.mu[2] ? ` · matritsasiz ${mpct(x.mu[2], x.usd)}` : ''}</span>` : `<span class="h">kategoriya matritsada yo'q</span>`}</span>
      <span class="r"><b class="num">${usd(x.usd)}</b><span class="h">${d.cmp && T.pu ? pill2(dp(x.usd, x.pu)) || '<span class="hint">yangi</span>' : ''}</span></span></button>
      ${op ? `<div class="tmsub">${[...x.sku.values()].sort((a, b) => b.usd - a.usd).slice(0, 40).map(skuRow).join('')}</div>` : ''}`; }).join('');
  host.innerHTML = `${tmSeg()}
    <div class="hint">${dm(d.from)}–${dm(d.to)}${cw ? ' · solishtirish: ' + cw : ''} · kirim ${dm(d.last)} gacha</div>
    <div class="kpis mxk">
      <div class="kpi mxhero"><span class="l">Kirim</span><span class="v num">${usd(T.usd)}</span><span class="p num">${d.cmp ? (T.pu ? `${pill2(dp(T.usd, T.pu))} · ${CMP_SHORT[st.compare]} ${usd(T.pu)}` : `${CMP_SHORT[st.compare]}: kirim ma'lumoti yo'q`) : ''}</span></div>
      <div class="kpi"><span class="l">Dona</span><span class="v num">${nf0.format(T.qty)}</span><span class="p num">${ords.size} zakaz · ${sups.size} ta'minotchi</span></div>
      <div class="kpi"><span class="l">Zakazsiz kirim</span><span class="v num">${usd(noOrd)}</span><span class="p">«Буюртма коди» bo'sh</span></div>
      <button class="kpi tmkb" id="tmPend"><span class="l">⏳ Nomi topilmagan ›</span><span class="v num ${d.pending.skus ? 'bad' : ''}">${d.pending.skus} tovar</span><span class="p num">${nf0.format(d.pending.qty)} dona · hisobga kirmagan</span></button>
    </div>
    <div class="card tmmxc"><div class="sh"><span class="label">Matritsa bo'yicha kirim</span><span class="hint">ombor filiallari matritsasi</span></div>
      ${mxBar(T.mu, T.usd)}
      <div class="tmmxl"><span><i class="m1"></i>Matritsada <b class="num">${usd(T.mu[1])}</b> <span class="hint">${mpct(T.mu[1], T.usd)}</span></span>
        <span><i class="m0"></i>Nematritsa <b class="num bad">${usd(T.mu[0])}</b> <span class="hint">${mpct(T.mu[0], T.usd)}</span></span>
        ${T.mu[2] ? `<span><i class="m2"></i>Matritsasiz kategoriya <b class="num">${usd(T.mu[2])}</b> <span class="hint">${mpct(T.mu[2], T.usd)}</span></span>` : ''}</div></div>
    ${tmChart(d.daily)}
    <div class="tmgrp"><span class="seg mini" id="tmDim">${[['cat', 'Kategoriya'], ['mx', 'Matritsa'], ['sup', "Ta'minotchi"], ['wh', 'Ombor'], ['brand', 'Brend']].map(([k, l]) => `<button data-d="${k}" aria-pressed="${TM.dim === k}">${l}</button>`).join('')}</span></div>
    ${G.length ? `<div class="ablock">${rows}</div>${G.length > TM.lim ? `<button class="more" id="tmMore">Yana ${G.length - TM.lim} ta ▾</button>` : ''}` : `<div class="card"><div class="empty">Bu davrda kirim yo'q</div></div>`}`;
  tmWire(host);
  host.querySelectorAll('#tmDim [data-d]').forEach(b => b.onclick = () => { if (TM.dim === b.dataset.d) return; TM.dim = b.dataset.d; TM.open.clear(); TM.lim = 30; tmKirim(host); });
  host.querySelectorAll('.tmb[data-k]').forEach(b => b.onclick = () => { const k = G.find(x => String(x.k) === b.dataset.k).k; TM.open.has(k) ? TM.open.delete(k) : TM.open.add(k); tmKirim(host); });
  const mo = $('tmMore'); if (mo) mo.onclick = () => { TM.lim += 30; tmKirim(host); };
  const pe = $('tmPend'); if (pe) pe.onclick = () => { if (!META.can_upload) return; PK.kind = 'kir'; PK.form = null; PK.bind = null; setView('upload'); upSec('k'); };
  host.querySelectorAll('.tmbars rect').forEach((r, i) => r.addEventListener('pointerdown', () => { const x = d.daily[i]; $('tmTip').textContent = `${dm(x[0])} · ${usd(x[1])} · ${nf0.format(x[2])} dona`; }));
}
// nega «matritsada yo'q» (api_supply._mx_hints)
const mxWhy = m => !m ? '' : m.k === 'sim' ? `<br><b class="bad">⚠ Matritsada o'xshashi bor: ${esc(m.name)}${m.id ? ` (ID ${m.id})` : ' (ID bog\'lanmagan)'}, ${m.n} filial — shu tovar (ID) emas</b>`
  : m.k === 'id' ? `<br><b class="bad">⚠ Matritsada shu nom boshqa ID bilan: ${m.id} (${m.n} filial) — spravochnikda ikki ID, kirim boshqasiga tushgan</b>`
  : m.k === 'pend' ? `<br><b class="bad">⚠ Matritsada bor (${m.n} filial), lekin ID bog'lanmagan${m.ext ? ` (Товар ИД ${m.ext})` : ''} — 📥 → ⏳ Kutayotgan</b>`
  : `<br>matritsada faqat boshqa omborlar filiallarida (${m.n} filial)`;
// «ko'rildi» — ro'yxat va kun bo'yicha blokda bir xil (signal id bo'yicha)
function tmSeenSync(id, seen, note) {
  const x = TM.sig && TM.sig.items.find(i => i.id === id);
  if (x) { if (!!x.seen !== seen) TM.sig.count.new += seen ? -1 : 1; x.seen = seen ? new Date().toISOString() : null; if (note) x.note = note; }
  if (TM.sd) TM.sd.d.days.forEach(dd => dd.items.forEach(i => { if (i.sid === id) { i.seen = seen; if (note) i.note = note; } }));
  // tanlangan holat («Yangi»/«Ko'rilgan») bo'yicha kun bloki ham qayta olinadi
  if (TM.sd && TM.sigF !== 'all') TM.sd = null;
  tmSigUpd();
}
// signal berilgan kirimlar kun bo'yicha — tepadagi davr filtri bilan (signallar ro'yxati esa davrga bog'liq emas)
async function tmSigDays() {
  const box = $('tmSd'); if (!box) return;
  const F = filters(), key = JSON.stringify([F, TM.sigF]);
  if (!TM.sd || TM.sd.key !== key) {
    box.innerHTML = `<div class="sec"><h2>📅 Kun bo'yicha kirimlar</h2></div><div class="empty">Yuklanmoqda…</div>`;
    try { const r = await api('supply/signals/days?status=' + TM.sigF, F); TM.sd = {key, d: r}; }
    catch (e) { box.innerHTML = `<div class="errbox">${esc(e.message)}</div>`; return; }
    if (!$('tmSd')) return;
  }
  const d = TM.sd.d; TM.sdo = TM.sdo || new Set();
  const per = `${dm(d.from)}–${dm(d.to)}`;
  box.innerHTML = `<div class="sec"><h2>📅 Kun bo'yicha kirimlar</h2><span class="hint">${per} · ${TM.sigF === 'new' ? 'yangi' : TM.sigF === 'seen' ? "ko'rilgan" : 'hammasi'}</span></div>
    ${d.days.length ? `<div class="ablock">${d.days.map(x => { const op = TM.sdo.has(x.date);
      return `<button class="tmrow tmsg l1" data-sd="${x.date}"><span class="a"><b>${op ? '▾' : '▸'} ${dm(x.date)}</b><span class="h">${x.items.length} tovar×ombor</span></span>
        <span class="r"><b class="num">${usd(x.usd)}</b><span class="h num">${nf0.format(x.qty)} dona</span></span></button>
        ${op ? `<div class="tmsub">${x.items.map(i => { const ok = TM.sdOpen === x.date + '|' + i.sid;
          return `<div class="tmrow l3 tmsdr${i.seen ? ' seen' : ''}" data-sdr="${x.date}|${i.sid}"><span class="a"><b>${esc(i.name || 'ID ' + i.pid)}</b>
          <span class="h">${esc(i.wh || '—')} · ${nf0.format(i.qty)} dona${i.sup ? ' · ' + esc(i.sup) : ''}</span>
          <span class="h">${esc(i.cat || '')} · ${esc(i.brand || '')}${i.ord ? ' · ' + esc(i.ord) : ''}</span>
          ${i.note ? `<span class="h">💬 ${esc(i.note)}</span>` : ''}
          ${ok ? `<span class="tmsact"><input class="pkin sm" id="tmSdNote" placeholder="izoh (ixtiyoriy)" value="${esc(i.note || '')}"><button class="pkgo" data-sdseen="${i.sid}">${i.seen ? '↺ Yangi qilish' : "✓ Ko'rildi"}</button></span>
            <span class="h">Signal — shu ombor × tovar × oy uchun bitta: belgilansa, oyning boshqa kunlaridagi kirimlari ham ko'rilgan bo'ladi.</span>` : ''}</span>
          <span class="r"><b class="num">${i.usd ? usd(i.usd) : ''}</b>${i.seen ? '<span class="h">✓</span>' : ''}</span></div>`; }).join('')}</div>` : ''}`; }).join('')}</div>
      <div class="hint">Jami ${usd(d.usd)} · ${nf0.format(d.qty)} dona · ${d.n} qator. Davr — tepadagi «${esc(periodText())}» filtri; bir kunda bir nechta kirim bo'lsa — qo'shiladi.</div>`
      : `<div class="card"><div class="empty">${per} davrida signal berilgan kirim yo'q</div></div>`}`;
  box.querySelectorAll('[data-sd]').forEach(b => b.onclick = () => { const k = b.dataset.sd; TM.sdo.has(k) ? TM.sdo.delete(k) : TM.sdo.add(k); tmSigDays(); });
  box.querySelectorAll('[data-sdr]').forEach(r => r.onclick = e => { if (e.target.closest('.tmsact')) return; const k = r.dataset.sdr; TM.sdOpen = TM.sdOpen === k ? null : k; tmSigDays(); });
  box.querySelectorAll('[data-sdseen]').forEach(b => b.onclick = async e => {
    e.stopPropagation(); const id = +b.dataset.sdseen, note = ($('tmSdNote') || {}).value || null;
    const row = d.days.flatMap(x => x.items).find(i => i.sid === id), was = !!row.seen;
    try { await api(`supply/signals/${id}/seen`, {note, unseen: was}); } catch (er) { b.textContent = '❌ ' + er.message; return; }
    tmSeenSync(id, !was, note); TM.sdOpen = null;
    tmSignals($('tmBody'));
  });
}
function tmSignals(host) {
  const S = TM.sig;
  if (!S) { host.innerHTML = `${tmSeg()}<div class="empty">Yuklanmoqda…</div>`; return tmWire(host); }
  const items = S.items.filter(x => TM.sigF === 'all' || (TM.sigF === 'new' ? !x.seen : x.seen));
  TM.so = TM.so || new Set();
  // kategoriya → brend → tovar → ombor (har ombor qatori — bitta signal)
  const C = new Map();
  for (const x of items) {
    const D = x.data || {}, ck = x.cat || '—', bk = x.brand || '—', pk = x.pid;
    const c = C.get(ck) || {k: 'c|' + ck, name: ck, usd: 0, qty: 0, ids: [], B: new Map()}; C.set(ck, c);
    const b = c.B.get(bk) || {k: c.k + '|' + bk, name: bk, usd: 0, qty: 0, ids: [], P: new Map()}; c.B.set(bk, b);
    const p = b.P.get(pk) || {k: b.k + '|' + pk, name: x.name || 'ID ' + pk, usd: 0, qty: 0, ids: [], W: [], pid: pk, mx: x.mx}; b.P.set(pk, p);
    for (const g of [c, b, p]) { g.usd += D.usd || 0; g.qty += D.qty || 0; g.ids.push(x.id); }
    p.W.push(x);
  }
  const by = m => [...m.values()].sort((a, b) => b.usd - a.usd || b.qty - a.qty);
  const head = (g, lvl, sub) => { const op = TM.so.has(g.k);
    return `<button class="tmrow tmsg l${lvl}" data-tk="${esc(g.k)}"><span class="a"><b>${op ? '▾' : '▸'} ${esc(g.name)}</b><span class="h">${sub}</span></span>
      <span class="r"><b class="num">${g.usd ? usd(g.usd) : ''}</b><span class="h num">${nf0.format(g.qty)} dona</span></span></button>`; };
  const whRow = x => { const D = x.data || {}, op = TM.sigOpen === x.id, ord = String(D.order || '').split(', ').filter(Boolean);
    return `<div class="tmrow tmsig l4${x.seen ? ' seen' : ''}" data-sid="${x.id}"><span class="a"><b>${esc(x.wh || '—')}</b>
      <span class="h">${nf0.format(D.qty || 0)} dona${D.date ? (x.kind === 'ship_nomx' ? ` · Artel hujjati ${dm(D.date)} · ${esc(D.stage || '')} (hali kelmagan)` : ` · oxirgi kirim ${dm(D.date)}`) : ''}${D.supplier ? ' · ' + esc(D.supplier) : ''}</span>
      ${ord.length ? `<span class="h">${esc(ord.slice(0, 3).join(', '))}${ord.length > 3 ? ` +${ord.length - 3}` : ''}</span>` : ''}
      ${x.note ? `<span class="h">💬 ${esc(x.note)}</span>` : ''}
      ${op ? `<span class="tmsact"><input class="pkin sm" id="tmNote" placeholder="izoh (ixtiyoriy)" value="${esc(x.note || '')}"><button class="pkgo" data-seen="${x.id}">${x.seen ? '↺ Yangi qilish' : "✓ Ko'rildi"}</button></span>` : ''}</span>
      <span class="r"><b class="num">${D.usd ? usd(D.usd) : ''}</b>${x.seen ? '<span class="h">✓</span>' : ''}</span></div>`; };
  const bulk = g => TM.sigF === 'new' ? `<button class="tmbulk" data-bulk="${esc(g.k)}">✓ Hammasi ko'rildi (${g.ids.length})</button>` : '';
  const tree = by(C).map(c => head(c, 1, `${c.B.size} brend · ${c.ids.length} signal`) + (TM.so.has(c.k) ? `<div class="tmsub">${bulk(c)}${by(c.B).map(b =>
      head(b, 2, `${b.P.size} tovar · ${b.ids.length} signal`) + (TM.so.has(b.k) ? by(b.P).map(p =>
        head(p, 3, `ID ${p.pid} · ${p.W.length} omborda${mxWhy(p.mx)}`) + (TM.so.has(p.k) ? p.W.sort((a, b) => (b.data.usd || 0) - (a.data.usd || 0)).map(whRow).join('') : '')).join('') : '')).join('')}</div>` : '')).join('');
  TM.sgIdx = new Map(); for (const c of C.values()) { TM.sgIdx.set(c.k, c.ids); for (const b of c.B.values()) TM.sgIdx.set(b.k, b.ids); }
  const fr = filters();
  host.innerHTML = `${tmSeg()}<div class="flhd">${nxSw()}</div><div class="hint">🚫 matritsada yo'q tovar kirimi — shu ombor filiallarining birortasi matritsasida yo'q · davr: <b>${dm(fr.date_from)}–${dm(fr.date_to)}</b> (shu davrda kirim bo'lganlari; dona va $ — davrdagi kirimlar) · yangilari botga ham keladi</div>
    <div class="tmgrp"><span class="seg mini" id="tmSf">${[['new', `Yangi ${S.count.new}`], ['seen', "Ko'rilgan"], ['all', `Hammasi ${S.count.all}`]].map(([k, l]) => `<button data-f="${k}" aria-pressed="${TM.sigF === k}">${l}</button>`).join('')}</span></div>
    ${items.length ? `<div class="ablock">${tree}</div><div class="hint">Kategoriya → brend → tovar → ombor. Ombor qatorini bossangiz — «✓ Ko'rildi» va izoh. Kirimlar — tanlangan davrdagisi; Artel zakaz/jo'natmalari (hali kelmagan) — davr oxirigacha bo'lganlarning hammasi.</div>
      <button class="btn mxzx" id="tmSx">⬇ Excel — botga yuborish (${items.length})</button>` : `<div class="card"><div class="empty">${TM.sigF === 'new' ? "Yangi signal yo'q 👍" : "Signal yo'q"}</div></div>`}
    <div id="tmSd"></div>`;
  tmWire(host); nxSwWire(host);
  tmSigDays();
  host.querySelectorAll('#tmSf [data-f]').forEach(b => b.onclick = () => { TM.sigF = b.dataset.f; tmSignals(host); });
  const sx = $('tmSx');
  if (sx) sx.onclick = async () => {
    const t0 = sx.textContent; sx.disabled = true; sx.textContent = '⏳ Tayyorlanmoqda…';
    try { await api('supply/signals/export?status=' + TM.sigF, filters()); sx.textContent = '✅ Botga yuborildi'; }
    catch (e) { sx.textContent = '❌ ' + e.message; }
    setTimeout(() => { sx.disabled = false; sx.textContent = t0; }, 4000);
  };
  host.querySelectorAll('[data-tk]').forEach(b => b.onclick = () => { const k = b.dataset.tk; TM.so.has(k) ? TM.so.delete(k) : TM.so.add(k); tmSignals(host); });
  host.querySelectorAll('.tmsig').forEach(r => r.onclick = e => { if (e.target.closest('.tmsact')) return; const id = +r.dataset.sid; TM.sigOpen = TM.sigOpen === id ? null : id; tmSignals(host); });
  host.querySelectorAll('[data-seen]').forEach(b => b.onclick = async e => {
    e.stopPropagation(); const id = +b.dataset.seen, x = S.items.find(i => i.id === id), note = ($('tmNote') || {}).value || null;
    try { await api(`supply/signals/${id}/seen`, {note, unseen: !!x.seen}); } catch (er) { return; }
    tmSeenSync(id, !x.seen, note); TM.sigOpen = null; tmSignals(host);
  });
  host.querySelectorAll('[data-bulk]').forEach(b => b.onclick = async e => {
    e.stopPropagation(); const ids = TM.sgIdx.get(b.dataset.bulk) || []; b.disabled = true;
    try { await api('supply/signals/seen', {ids}); } catch (er) { b.disabled = false; return; }
    const now = new Date().toISOString(); let n = 0;
    for (const x of S.items) if (ids.includes(x.id) && !x.seen) { x.seen = now; n++; }
    S.count.new -= n; tmSignals(host);
  });
}
// ---- Zakaz va Yo'lda (023_shipments.sql) — ta'minotchi jo'natmalari fayli (Artel)
const SH = {o: null, t: null, g: 'w', open: new Set(), seq: 0};
const shWh = (d, wid) => (d.whs[wid] || '—');
const shCap = s => (s ? s[0].toUpperCase() + s.slice(1) : '—');
function shKp(cards) {
  return `<div class="tmkp">${cards.map(([l, v, s, bad]) => `<div class="c"><span class="${bad ? 'bad' : ''}">${l}</span><b class="${bad ? 'bad' : ''}">${v}</b><span>${s}</span></div>`).join('')}</div>`;
}
// fayldagi jami bilan solishtirish: ekranda ko'rinmagan qismlar ($)
function flRecon(d, T) {
  const F = d.file; if (!F || !F.usd) return '';
  const z = T.k[1] + T.y[1] + T.c[1] + T.f[1], ub = (d.unbound && d.unbound.usd) || 0, oth = F.usd - z - F.ns - ub;
  if (F.usd - z < 1) return '';
  const parts = [F.ns > 0.5 ? `spravochnikda yo'q <b>${nf0.format(F.ns_n)} SKU</b> — ${usd(F.ns)}` : '',
                 ub > 0.5 ? `Artel kodi bog'lanmagan — ${usd(ub)}` : '',
                 oth > 0.5 ? `filtrdan tashqari (boshqa kategoriya / brend) — ${usd(oth)}` : ''].filter(Boolean);
  return `<div class="card flrec"><span class="h">Faylda jami (hisob oyi): <b>${usd(F.usd)}</b> · yuqorida ${usd(z)}</span>
    <div class="hint">Ko'rinmadi: ${parts.join(' · ')}${F.ns > 0.5 && META.can_upload ? ". Spravochnikka qo'shilsa — shu yerda chiqadi" : ''}</div></div>`;
}
function shUnb(d) {
  return d.unbound && d.unbound.n ? `<button class="card shunb" id="shUnb">⏳ <b>${d.unbound.n} ta Artel kodi bog'lanmagan</b> (${usd(d.unbound.usd)}) — hisobga kirmadi. ${META.can_upload ? 'Bog\'lash ›' : ''}</button>` : '';
}
function shNoData(host, what) {
  host.innerHTML = `${tmSeg()}<div class="card tmwait"><b>${what}</b><span>Artel jo'natmalari fayli (SAP: ДатаДокум, Материал, КумулКлчЗк, Статус, Номер заказа на поставку…) hali yuklanmagan. 📥 orqali botga yoki shu yerga yuklang — har kuni.</span>
    <span class="hint">«Artel kodi ↔ Товар ид» jadvalini ham bir marta yuklang — tovarlar shu bo'yicha bog'lanadi.</span></div>`;
  tmWire(host);
}
async function shLoad(host, k) {
  const seq = ++SH.seq;
  host.innerHTML = `${tmSeg()}<div class="empty">Yuklanmoqda…</div>`; tmWire(host);
  try { const d = await api(k === 'o' ? 'supply/ship/orders' : 'supply/ship/transit', filters()); if (seq !== SH.seq) return false; SH[k] = d; return true; }
  catch (e) { if (seq === SH.seq) { host.innerHTML = `${tmSeg()}<div class="errbox">${esc(e.message)}</div>`; tmWire(host); } return false; }
}
function shWire(host, again) {
  tmWire(host);
  host.querySelectorAll('[data-so]').forEach(b => b.onclick = () => { const k = b.dataset.so; SH.open.has(k) ? SH.open.delete(k) : SH.open.add(k); again(); });
  const u = $('shUnb');
  if (u) u.onclick = () => { if (!META.can_upload) return; PK.kind = 'art'; PK.form = null; PK.bind = null; setView('upload'); upSec('k'); };
}
const shHead = (k, lvl, name, sub, r1, r2) => { const op = SH.open.has(k);
  return `<button class="tmrow tmsg l${lvl}" data-so="${esc(k)}"><span class="a"><b>${op ? '▾' : '▸'} ${name}</b><span class="h">${sub}</span></span>
    <span class="r"><b class="num">${r1}</b><span class="h num">${r2}</span></span></button>`; };
const shItem = (name, sub, r1, r2, cls = '') => `<div class="tmrow l3 ${cls}"><span class="a"><b>${name}</b><span class="h">${sub}</span></span>
    <span class="r"><b class="num">${r1}</b><span class="h num">${r2}</span></span></div>`;

async function tmYolda(host) {
  if (!SH.t && !(await shLoad(host, 't'))) return;
  if (TM.sec !== 'y') return;
  const d = SH.t;
  if (!d.has) return shNoData(host, "Yo'ldagi tovarlar");
  const P = d.prods, isN = i => i[5] === 0;
  const nmU = d.docs.reduce((a, x) => a + x.items.filter(isN).reduce((b, i) => b + i[4], 0), 0);
  const nmK = new Set(d.docs.flatMap(x => x.items.filter(isN).map(i => i[0]))).size;
  if (SH.ynx && !nmU) SH.ynx = false;
  const docs = SH.ynx ? d.docs.map(x => { const it = x.items.filter(isN); return {...x, items: it, rem: it.reduce((a, i) => a + i[3], 0), rem_usd: it.reduce((a, i) => a + i[4], 0), got: 0}; }).filter(x => x.items.length) : d.docs;
  const W = new Map();
  for (const x of docs) { const w = W.get(x.wid) || {wid: x.wid, docs: [], usd: 0, qty: 0, nm: 0}; w.docs.push(x); w.usd += x.rem_usd; w.qty += x.rem; w.nm += x.items.filter(isN).reduce((a, i) => a + i[4], 0); W.set(x.wid, w); }
  const ws = [...W.values()].sort((a, b) => b.usd - a.usd);
  const T = docs.reduce((a, x) => ({usd: a.usd + x.rem_usd, qty: a.qty + x.rem}), {usd: 0, qty: 0});
  const late = docs.filter(x => x.late), L = late.reduce((a, x) => a + x.rem_usd, 0);
  const lead = w => d.lead[w] != null ? `odatda ${nf1.format(d.lead[w])} kunda yetadi` : `muddat: ~${d.default_lead} kun (tarix kam)`;
  const docRow = (x, k) => {
    const sub = `${x.age} kun yo'lda${x.base ? ` · ${esc(x.base)} bazasidan` : ''}${x.got > 0 ? ` · qisman keldi: ${nf0.format(x.got)} / ${nf0.format(x.qty)}` : ''}`
      + (x.late ? ` <span class="pill2 y">⚠ kechikmoqda</span>` : '');
    return shHead(k, 2, `№ ${x.doc} · ${dm(x.date)}`, sub, usd(x.rem_usd), `${nf0.format(x.rem)} dona`)
      + (SH.open.has(k) ? x.items.map(i => { const p = P[i[0]] || ['ID ' + i[0]];
        return shItem(`${isN(i) ? '<span class="bad">🚫</span> ' : ''}${esc(p[0])}`, `jo'natildi ${nf0.format(i[1])} · keldi ${nf0.format(i[2])}`, usd(i[4]), `${nf0.format(i[3])} dona`); }).join('') : '');
  };
  const tree = ws.map(w => { const k = 'y|' + w.wid;
    return shHead(k, 1, esc(shWh(d, w.wid)), `${w.docs.length} jo'natma · ${lead(w.wid)}${w.nm > 0 && !SH.ynx ? ` · <span class="bad">🚫 nematritsa ${usd(w.nm)}</span>` : ''}`, usd(w.usd), `${nf0.format(w.qty)} dona`)
      + (SH.open.has(k) ? `<div class="tmsub">${w.docs.sort((a, b) => b.late - a.late || a.date.localeCompare(b.date)).map(x => docRow(x, k + '|' + x.doc)).join('')}</div>` : ''); }).join('');
  const D = new Map();
  for (const r of d.direct) { const g = D.get(r[2]) || {k: r[2], usd: 0, qty: 0, rows: []}; g.usd += r[5]; g.qty += r[4]; g.rows.push(r); D.set(r[2], g); }
  const direct = [...D.values()].map(g => { const k = 'yd|' + g.k;
    return shHead(k, 1, `Filialga: ${esc(shCap(g.k))}`, `${new Set(g.rows.map(r => r[0])).size} jo'natma · oxirgi 14 kun · kelgani kirimda ko'rinmaydi`, usd(g.usd), `${nf0.format(g.qty)} dona`)
      + (SH.open.has(k) ? `<div class="tmsub">${g.rows.map(r => shItem(esc((P[r[3]] || ['ID ' + r[3]])[0]), `№ ${r[0]} · ${dm(r[1])}`, usd(r[5]), `${nf0.format(r[4])} dona`)).join('')}</div>` : ''); }).join('');
  host.innerHTML = `${tmSeg()}
    <div class="hint">Artel jo'natmalari (Исполнено) − shu omborga Artel'dan kelgan kirim. Jo'natma fayli ${dm(d.last)} gacha${d.kirim_last ? `, kirim ${dm(d.kirim_last)} gacha` : ''}. Odatdagi muddat — kirim tarixidan.</div>
    <div class="tmkp k3">${[["Yo'lda", usd(T.usd), `${nf0.format(T.qty)} dona`], ['⚠ Kechikmoqda', usd(L), `${late.length} jo'natma`, late.length > 0]].map(([l, v, s2, bad]) => `<div class="c"><span class="${bad ? 'bad' : ''}">${l}</span><b class="${bad ? 'bad' : ''}">${v}</b><span>${s2}</span></div>`).join('')}
      <button class="c shnx${SH.ynx ? ' on' : ''}" id="shYnx" ${nmU ? '' : 'disabled'}><span class="${nmU ? 'bad' : ''}">🚫 Nematritsa</span><b class="${nmU ? 'bad' : ''}">${usd(nmU)}</b><span>${nmK} SKU · ${SH.ynx ? "<span class='bad' style='font-weight:700'>✓ faqat shu</span>" : nmU ? "ko'rish ›" : "yo'q 👍"}</span></button></div>
    ${SH.ynx ? `<div class="card shnxbar"><span>Faqat <b>nematritsa</b> yo'ldagi tovarlar</span><button id="shYnxOff">✕ Hammasi</button></div>` : ''}
    ${shUnb(d)}
    ${ws.length || D.size ? `<div class="ablock">${tree}${direct}</div>` : `<div class="card"><div class="empty">Yo'lda tovar yo'q — jo'natilganlarning hammasi kirim bo'lib kelgan 👍</div></div>`}
    <div class="hint">Ombor → jo'natma (Artel hujjati) → tovar. Tepadagi filtr (kategoriya, brend, joy) ishlaydi; davr — hozirgi holat.</div>`;
  shWire(host, () => tmYolda(host));
  const yb = $('shYnx'); if (yb) yb.onclick = () => { if (!nmU) return; SH.ynx = !SH.ynx; SH.open.clear(); tmYolda(host); };
  const yo = $('shYnxOff'); if (yo) yo.onclick = () => { SH.ynx = false; tmYolda(host); };
}

async function tmZakaz(host) {
  if (!SH.o && !(await shLoad(host, 'o'))) return;
  if (TM.sec !== 'z') return;
  const d = SH.o;
  if (!d.has) return shNoData(host, "Ta'minotchiga zakazlar");
  const P = d.prods, all = d.rows, today = d.today;
  if (SH.nx && !all.some(r => r[9] === 0)) SH.nx = false;
  const rows = SH.nx ? all.filter(r => r[9] === 0) : all;      // «🚫 Matritsada yo'q» kartasi bosilgan
  const age = s => Math.round((Date.parse(today) - Date.parse(s)) / 864e5);
  const T = all.reduce((a, r) => ({usd: a.usd + r[8], qty: a.qty + r[7]}), {usd: 0, qty: 0});
  const nm = all.filter(r => r[9] === 0), NM = nm.reduce((a, r) => a + r[8], 0), nmN = new Set(nm.map(r => r[6] + ':' + r[2])).size;
  const where = r => (r[2] ? shWh(d, r[2]) : r[3] ? 'Filialga: ' + shCap(r[4]) : "Manzil noma'lum: " + shCap(r[4]));
  const grp = (key, name) => { const G = new Map(); for (const r of rows) { const k = key(r); const g = G.get(k) || {k, name: name(r), usd: 0, qty: 0, rows: []}; g.usd += r[8]; g.qty += r[7]; g.rows.push(r); G.set(k, g); } return [...G.values()]; };
  const prodRow = r => { const p = P[r[6]] || ['ID ' + r[6]];
    return shItem(`${r[9] === 0 ? '<span class="bad">🚫</span> ' : ''}${esc(p[0])}`, `ID ${r[6]} · ${SH.g === 'c' ? esc(where(r)) + ' · ' : ''}№ ${r[0]} · ${dm(r[1])}${r[9] === 0 ? (mxWhy((d.mx || {})[r[6]]) || '<br>shu ombor filiallari matritsasida bu ID ham, nomi ham yo\'q') : ''}`, usd(r[8]), `${nf0.format(r[7])} dona`); };
  const docsOf = (g, k0) => { const D = new Map(); for (const r of g.rows) { const x = D.get(r[0]) || {doc: r[0], date: r[1], base: r[5], usd: 0, qty: 0, rows: []}; x.usd += r[8]; x.qty += r[7]; x.rows.push(r); D.set(r[0], x); }
    return [...D.values()].sort((a, b) => a.date.localeCompare(b.date)).map(x => { const k = k0 + '|' + x.doc, a = age(x.date);
      return shHead(k, 2, `№ ${x.doc} · ${dm(x.date)}`, `${a} kundan beri kutilmoqda${x.base ? ` · ${esc(x.base)} bazasi` : ''}${a > 7 ? ' <span class="pill2 y">⏳ uzoq</span>' : ''}${x.rows.some(r => r[9] === 0) ? ' <span class="pill2 nx">🚫 matritsada yo\'q</span>' : ''}`, usd(x.usd), `${nf0.format(x.qty)} dona`)
        + (SH.open.has(k) ? x.rows.sort((a, b) => b[8] - a[8]).map(prodRow).join('') : ''); }).join(''); };
  let groups, sub;
  if (SH.g === 'c') { groups = grp(r => (P[r[6]] || [0, '—'])[1], r => (P[r[6]] || [0, '—'])[1]); sub = g => `${new Set(g.rows.map(r => r[6])).size} tovar · ${new Set(g.rows.map(r => r[0])).size} hujjat`; }
  else if (SH.g === 'd') { groups = grp(r => r[1], r => dm(r[1])).sort((a, b) => b.k.localeCompare(a.k)); sub = g => `${age(g.k)} kun oldin · ${new Set(g.rows.map(r => r[0])).size} hujjat`; }
  else { groups = grp(r => where(r), r => where(r)); sub = g => { const ds = g.rows.map(r => r[1]).sort(); return `${new Set(g.rows.map(r => r[0])).size} hujjat · ${dm(ds[0])}–${dm(ds[ds.length - 1])}`; }; }
  if (SH.g !== 'd') groups.sort((a, b) => b.usd - a.usd);
  const tree = groups.map(g => { const k = 'z' + SH.g + '|' + g.k;
    const gn = SH.nx ? 0 : g.rows.reduce((a, r) => a + (r[9] === 0 ? r[8] : 0), 0);
    return shHead(k, 1, esc(g.name), sub(g) + (gn > 0 ? ` · <span class="bad">🚫 ${usd(gn)}</span>` : ''), usd(g.usd), `${nf0.format(g.qty)} dona`)
      + (SH.open.has(k) ? `<div class="tmsub">${SH.g === 'c' ? g.rows.slice().sort((a, b) => b[8] - a[8]).map(prodRow).join('') : docsOf(g, k)}</div>` : ''); }).join('');
  host.innerHTML = `${tmSeg()}
    <div class="hint">Artel'da «в работе» — buyurtma qilingan, hali jo'natilmagan. Fayl ${dm(d.last)} gacha.</div>
    <div class="tmkp"><div class="c"><span>Zakazda</span><b>${usd(T.usd)}</b><span>${nf0.format(T.qty)} dona · ${new Set(all.map(r => r[0])).size} hujjat</span></div>
      <button class="c shnx${SH.nx ? ' on' : ''}" id="shNx" ${nm.length ? '' : 'disabled'}><span class="${nm.length ? 'bad' : ''}">🚫 Matritsada yo'q</span><b class="${nm.length ? 'bad' : ''}">${usd(NM)}</b>
        <span>${nmN} tovar×ombor · ${SH.nx ? "<span class='bad' style='font-weight:700'>✓ tanlangan</span>" : nm.length ? "ko'rish ›" : 'yo\'q 👍'}</span></button></div>
    ${SH.nx ? `<div class="card shnxbar"><span>Faqat <b>matritsada yo'q</b> zakazlar ko'rsatilmoqda</span><button id="shNxOff">✕ Hammasi</button></div>` : ''}
    ${shUnb(d)}
    <div class="tmgrp"><span class="seg mini" id="shG">${[['w', 'Ombor'], ['c', 'Kategoriya'], ['d', 'Sana']].map(([k, l]) => `<button data-g="${k}" aria-pressed="${SH.g === k}">${l}</button>`).join('')}</span></div>
    ${rows.length ? `<div class="ablock">${tree}</div>` : `<div class="card"><div class="empty">Ochiq zakaz yo'q</div></div>`}
    ${SH.nx ? `<button class="btn mxzx" id="shNxX">⬇ Excel — botga yuborish (${nmN})</button>
      <div class="hint">Excel: ombor, Artel hujjati, sana, necha kundan beri kutilmoqda, kategoriya, brend, tovar, dona, $ va matritsada nega yo'q (sabab).</div>` : ''}
    <div class="hint">⏳ uzoq — 7 kundan ortiq jo'natilmagan. 🚫 — shu ombor filiallarining birortasi matritsasida yo'q${SH.nx ? '' : ' (kartani bossangiz — faqat shular)'}.</div>`;
  shWire(host, () => tmZakaz(host));
  host.querySelectorAll('#shG [data-g]').forEach(b => b.onclick = () => { SH.g = b.dataset.g; tmZakaz(host); });
  const nxb = $('shNx'); if (nxb) nxb.onclick = () => { if (!nm.length) return; SH.nx = !SH.nx; SH.open.clear(); tmZakaz(host); };
  const nxo = $('shNxOff'); if (nxo) nxo.onclick = () => { SH.nx = false; tmZakaz(host); };
  const nxx = $('shNxX');
  if (nxx) nxx.onclick = async () => {
    const t0 = nxx.textContent; nxx.disabled = true; nxx.textContent = '⏳ Tayyorlanmoqda…';
    try { await api('supply/ship/orders_export?nx=1', filters()); nxx.textContent = '✅ Botga yuborildi'; } catch (e) { nxx.textContent = '❌ ' + e.message; }
    setTimeout(() => { nxx.disabled = false; nxx.textContent = t0; }, 4000);
  };
}
// ---- Oqim (api_flow.py): tanlangan davr zakazlari — kirim qilindi / yo'lda / chiqarilmadi (+ filialga to'g'ri)
const FL = {d: null, key: null, g: 'cat', u: 'usd', open: new Set(), seq: 0};
const FL_C = {k: '#15803D', y: 'var(--accent)', c: '#D9A23B', f: '#94A3B8'};
async function tmOqim(host) {
  const F = filters(), key = JSON.stringify(F);
  if (!FL.d || FL.key !== key) {
    const seq = ++FL.seq;
    host.innerHTML = `${tmSeg()}<div class="empty">Yuklanmoqda…</div>`; tmWire(host);
    try {
      // «Shu oy» kabi davr — jo'natma faylining o'z oxirgi sanasidan (savdo boshqa kunda tugashi mumkin)
      const G = {...F};
      if (st.preset && FL.last) [G.date_from, G.date_to] = presetRange(st.preset, FL.last);
      let d = await api('supply/flow', G);
      if (st.preset && d.last && d.last !== FL.last) {
        FL.last = d.last; [G.date_from, G.date_to] = presetRange(st.preset, d.last);
        if (G.date_to !== d.to) d = await api('supply/flow', G);
      }
      if (seq !== FL.seq) return; FL.d = d; FL.key = key; FL.F = G;
    }
    catch (e) { if (seq === FL.seq) { host.innerHTML = `${tmSeg()}<div class="errbox">${esc(e.message)}</div>`; tmWire(host); } return; }
    if (TM.sec !== 'o') return;
  }
  const d = FL.d;
  if (!d.has) return shNoData(host, "Ta'minotchi oqimi");
  const P = d.prods, U = FL.u === 'usd', v = r => (U ? r[4] : r[3]), fmt = x => (U ? usd(x) : nf0.format(x) + ' dona');
  const fk = x => (U ? (x >= 1e6 ? nf1.format(x / 1e6) + 'm' : x >= 1e3 ? nf0.format(x / 1e3) + 'k' : nf0.format(x)) : x >= 1e4 ? nf0.format(x / 1e3) + 'k' : nf0.format(x));
  const T = {k: [0, 0], y: [0, 0], c: [0, 0], f: [0, 0], yl: [0, 0], nm: [0, 0], nk: [0, 0], ny: [0, 0], nc: [0, 0]}, nmS = new Set();
  for (const r of d.rows) {
    const a = T[r[2]]; a[0] += r[3]; a[1] += r[4];
    if (r[2] === 'y' && r[6]) { T.yl[0] += r[3]; T.yl[1] += r[4]; }
    if (r[5] === 0) { T.nm[0] += r[3]; T.nm[1] += r[4]; const b = T['n' + r[2]]; if (b) { b[0] += r[3]; b[1] += r[4]; } nmS.add(r[0]); }
  }
  const i = U ? 1 : 0, Z = T.k[i] + T.y[i] + T.c[i] + T.f[i], pc = x => (Z ? nf0.format(x / Z * 100) + '%' : '');
  const seg = ['k', 'y', 'c', 'f'].filter(k => T[k][i] > 0).map(k => `<i style="width:${T[k][i] / Z * 100}%;background:${FL_C[k]}"></i>`).join('');
  const lg = (k, l, x, sub) => `<div><span><i class="fldot" style="background:${FL_C[k] || 'var(--bad)'}"></i>${l}</span><b class="${k === 'n' ? 'bad' : ''}">${fmt(x[i])}</b><span class="h">${sub}</span></div>`;
  const dn = x => `${nf0.format(x[0])} dona`;
  const card = `<div class="card flcard"><div class="flt0"><span class="h">Zakaz urildi · ${esc(d.sup || '')}</span><span class="h">${d.docs} hujjat · ${dm(d.from)}–${dm(d.to)}</span></div>
    <b class="flbig">${fmt(Z)}</b>${U ? `<span class="h">${nf0.format(T.k[0] + T.y[0] + T.c[0] + T.f[0])} dona</span>` : ''}
    ${Z ? `<div class="flbar">${seg}</div>` : ''}
    <div class="flleg">${lg('k', 'Kirim qilindi', T.k, `${pc(T.k[i])}${U ? ' · ' + dn(T.k) : ''}`)}
      ${lg('y', "Yo'lda", T.y, `${pc(T.y[i])}${T.yl[i] ? ` · <span class="bad">kechikmoqda ${fmt(T.yl[i])}</span>` : ''}`)}
      ${lg('c', 'Chiqarilmadi (zakazda)', T.c, `${pc(T.c[i])}${U ? ' · ' + dn(T.c) : ''}`)}
      ${T.f[i] ? lg('f', "Filialga to'g'ri", T.f, `${pc(T.f[i])} · kirimda ko'rinmaydi`) : ''}
      ${lg('n', 'Shundan nematritsa', T.nm, `${pc(T.nm[i])} · ${nmS.size} SKU${T.nm[i] ? `<br>kirim ${fk(T.nk[i])} · yo'lda ${fk(T.ny[i])} · zakazda ${fk(T.nc[i])}` : ''}`)}</div>
    ${d.prev.y[i] || d.prev.c[i] ? `<div class="hint" style="margin:8px 0 0">+ oldingi zakazlardan hali yo'lda: <b>${fmt(d.prev.y[i])}</b>${d.prev.yl[i] ? ` (kechikmoqda ${fmt(d.prev.yl[i])})` : ''} · chiqarilmagan: <b>${fmt(d.prev.c[i])}</b></div>` : ''}</div>`;
  // guruhlar: kategoriya | ombor | brend → SKU → ombor
  const gk = {cat: r => (P[r[0]] || [0, '—'])[1], wh: r => (r[1] == null ? "Filialga to'g'ri" : d.whs[r[1]] || '—'), brand: r => (P[r[0]] || [0, 0, '—'])[2]}[FL.g];
  const z = () => ({ki: 0, y: 0, c: 0, n: 0, z: 0});   // ki — kirim (k — guruh kaliti)
  const G = new Map();
  for (const r of d.rows) {
    const k = gk(r), g = G.get(k) || {...z(), k, S: new Map()}; G.set(k, g);
    const s = g.S.get(r[0]) || {...z(), k: r[0], W: new Map()}; g.S.set(r[0], s);
    const w = s.W.get(r[1]) || {...z(), k: r[1]}; s.W.set(r[1], w);
    const st = r[2] === 'f' || r[2] === 'k' ? 'ki' : r[2];
    for (const x of [g, s, w]) { x[st] += v(r); x.z += v(r); if (r[5] === 0) x.n += v(r); }
  }
  const mini = x => `<span class="flmini">${[['ki', 'k'], ['y', 'y'], ['c', 'c']].map(([f, k]) => x[f] > 0 ? `<i style="width:${x[f] / x.z * 100}%;background:${FL_C[k]}"></i>` : '').join('')}</span>`;
  const cols = x => `<span class="num">${fk(x.z)}</span><span class="num">${x.ki ? fk(x.ki) : '—'}</span><span class="num">${x.y ? fk(x.y) : '—'}</span><span class="num">${x.c ? fk(x.c) : '—'}</span>`;
  const nmp = x => (x.n > 0 ? `<em class="flnm">🚫 ${fk(x.n)}</em>` : '');
  const by = m => [...m.values()].sort((a, b) => b.z - a.z);
  const sku = (s, k0) => { const k = k0 + '|' + s.k, op = FL.open.has(k), p = P[s.k] || ['ID ' + s.k];
    return `<button class="fltr l2" data-fo="${esc(k)}"><span class="a"><b>${op ? '▾' : '▸'} ${esc(p[0])}</b>${nmp(s)}${mini(s)}</span>${cols(s)}</button>`
      + (op && FL.g !== 'wh' ? by(s.W).map(w => `<div class="fltr l3"><span class="a">${w.k == null ? "Filialga to'g'ri" : esc(d.whs[w.k] || '—')}${nmp(w)}</span>${cols(w)}</div>`).join('') : ''); };
  const rows = by(G).map(g => { const k = FL.g + '|' + g.k, op = FL.open.has(k), ss = by(g.S), lim = FL.open.has(k + '|all') ? 1e9 : 30;
    return `<button class="fltr" data-fo="${esc(k)}"><span class="a"><b>${op ? '▾' : '▸'} ${esc(g.k)}</b>${nmp(g)}${mini(g)}</span>${cols(g)}</button>`
      + (op ? `<div class="tmsub">${ss.slice(0, lim).map(s => sku(s, k)).join('')}${ss.length > lim ? `<button class="more" data-fo="${esc(k + '|all')}">yana ${ss.length - lim} ta SKU</button>` : ''}</div>` : ''); }).join('');
  host.innerHTML = `${tmSeg()}
    <div class="hint">${esc(d.sup || "Ta'minotchi")} jo'natma fayli ${dm(d.last)} gacha${d.kirim_last ? `, kirim ${dm(d.kirim_last)} gacha` : ''} · davr — hisob oyi: botga yuklangan Artel fayli oyi (noyabrda ochilgan, lekin dekabr faylida kelgan zakaz — dekabrda)</div>
    ${card}${flRecon(d, T)}${shUnb(d)}
    <div class="flhd"><span class="gsw" id="flG">${[['cat', 'Kategoriya'], ['wh', 'Ombor'], ['brand', 'Brend']].map(([k, l]) => `<button data-g="${k}" aria-pressed="${FL.g === k}">${l}</button>`).join('')}</span>
      <span class="gsw" id="flU">${[['usd', '$'], ['qty', 'dona']].map(([k, l]) => `<button data-u="${k}" aria-pressed="${FL.u === k}">${l}</button>`).join('')}</span></div>
    ${G.size ? `<div class="ablock fltb"><div class="fltr h"><span class="a">${{cat: 'Kategoriya', wh: 'Ombor', brand: 'Brend'}[FL.g]}</span><span>Zakaz</span><span>Kirim</span><span>Yo'lda</span><span>Chiqmadi</span></div>${rows}</div>`
      : `<div class="card"><div class="empty">Bu davrda zakaz yo'q</div></div>`}
    ${G.size ? `<button class="btn mxzx" id="flX">⬇ Excel — botga yuborish (kirim · yo'lda · zakazda)</button>` : ''}
    <div class="hint">Zakaz = kirim + yo'lda + chiqmadi (shu hisob oyi hujjatlari; filialga to'g'ri jo'natilgani «Kirim» ustunida). 🚫 — shundan nematritsa (shu ombor filiallarining birortasi matritsasida yo'q). Qatorni bossangiz → SKU → ombor. Jo'natma fayli hozircha faqat Artel'da — boshqa ta'minotchilar «Kirim» bo'limida.</div>`;
  tmWire(host);
  const u = $('shUnb'); if (u) u.onclick = () => { if (!META.can_upload) return; PK.kind = 'art'; PK.form = null; PK.bind = null; setView('upload'); upSec('k'); };
  host.querySelectorAll('#flG [data-g]').forEach(b => b.onclick = () => { FL.g = b.dataset.g; FL.open.clear(); tmOqim(host); });
  const fx = $('flX');
  if (fx) fx.onclick = async () => { const t0 = fx.textContent; fx.disabled = true; fx.textContent = '⏳ Tayyorlanmoqda…';
    try { const r = await api('supply/flow/export', FL.F || filters()); fx.textContent = `✅ Botga yuborildi (${nf0.format(r.n)} qator)`; }
    catch (e) { fx.textContent = '❌ ' + e.message; }
    setTimeout(() => { fx.disabled = false; fx.textContent = t0; }, 4000); };
  host.querySelectorAll('#flU [data-u]').forEach(b => b.onclick = () => { FL.u = b.dataset.u; tmOqim(host); });
  host.querySelectorAll('[data-fo]').forEach(b => b.onclick = () => { const k = b.dataset.fo; FL.open.has(k) ? FL.open.delete(k) : FL.open.add(k); tmOqim(host); });
}

// ---- Nematritsa: qayerda (api_flow.py /nmx) — filialda / omborda / yo'lda / zakazda + signallar
const NX = {d: null, f: 'all', open: new Set(), sku: null, seq: 0};
const NX_C = {b: '#7C3AED', w: '#0891B2', y: 'var(--accent)', z: '#D9A23B'};
const NX_L = {b: 'Filialda', w: 'Omborda', y: "Yo'lda", z: 'Zakazda'};
function nxSw() {
  return `<span class="gsw" id="nxV">${[['q', 'Qayerda'], ['l', 'Signallar ro\'yxati']].map(([k, l]) => `<button data-v="${k}" aria-pressed="${(TM.sv || 'q') === k}">${l}</button>`).join('')}</span>`;
}
function nxSwWire(host) {
  host.querySelectorAll('#nxV [data-v]').forEach(b => b.onclick = () => { if ((TM.sv || 'q') === b.dataset.v) return; TM.sv = b.dataset.v; renderTm(); });
}
async function tmNmx(host) {
  if (!NX.d) {
    const seq = ++NX.seq;
    host.innerHTML = `${tmSeg()}<div class="flhd">${nxSw()}</div><div class="empty">Yuklanmoqda…</div>`; tmWire(host); nxSwWire(host);
    try { const d = await api('supply/nmx', filters()); if (seq !== NX.seq) return; NX.d = d; }
    catch (e) { if (seq === NX.seq) { host.innerHTML = `${tmSeg()}<div class="errbox">${esc(e.message)}</div>`; tmWire(host); } return; }
    if (TM.sec !== 's') return;
  }
  const d = NX.d, P = d.prods;
  const isNew = it => it.sig.some(s => !s[3]);
  const its = d.items.filter(it => NX.f === 'all' || isNew(it));
  const tot = it => it.b[1] + it.w[1] + it.y[1] + it.z[1];
  const C = new Map(), A = {b: [0, 0], w: [0, 0], y: [0, 0], z: [0, 0], n: 0, s: 0};
  for (const it of its) {
    const p = P[it.pid] || ['ID ' + it.pid, '—'], c = C.get(p[1]) || {k: p[1], b: [0, 0], w: [0, 0], y: [0, 0], z: [0, 0], items: [], n: 0, ids: []}; C.set(p[1], c);
    for (const k of ['b', 'w', 'y', 'z']) { c[k][0] += it[k][0]; c[k][1] += it[k][1]; A[k][0] += it[k][0]; A[k][1] += it[k][1]; }
    const nw = it.sig.filter(s => !s[3]); c.n += nw.length; A.n += nw.length; c.ids.push(...nw.map(s => s[0])); c.items.push(it); A.s++;
  }
  const sum = x => x.b[1] + x.w[1] + x.y[1] + x.z[1];
  const bar = x => { const t = sum(x); return t ? `<div class="flbar sm">${['b', 'w', 'y', 'z'].filter(k => x[k][1] > 0).map(k => `<i style="width:${x[k][1] / t * 100}%;background:${NX_C[k]}"></i>`).join('')}</div>` : ''; };
  const boxes = (x, subs) => `<div class="nxst">${['b', 'w', 'y', 'z'].map(k => `<div class="${x[k][0] > 0 ? '' : 'z'}"><span><i class="fldot" style="background:${NX_C[k]}"></i>${NX_L[k]}</span><b>${subs ? nf0.format(x[k][0]) : usd(x[k][1])}</b><span>${subs ? subs(k) : nf0.format(x[k][0]) + ' dona'}</span></div>`).join('')}</div>`;
  const skuB = it => { const p = P[it.pid] || ['ID ' + it.pid], k = 's|' + it.pid, op = NX.open.has(k), nw = it.sig.filter(s => !s[3]);
    const sub = kk => kk === 'b' ? (it.b[2] ? `${it.b[2]} filial` : '') : kk === 'w' ? (it.w[2] ? `${it.w[2]} ombor` : '') : kk === 'y' ? (it.y[2] ? `${it.y[2]} ombor` : '') : (it.z[2] ? `${it.z[2]} ombor` : '');
    const det = op ? `<div class="nxdet">
        ${it.bl.length ? `<div><b>Filiallar:</b> ${esc(it.bl.join(' · '))}${it.b[2] > it.bl.length ? ` · +${it.b[2] - it.bl.length}` : ''}</div>` : ''}
        ${it.wl.length ? `<div><b>Omborlar:</b> ${it.wl.map(w => `${esc(w[0])} — ${[w[1] ? `omborda ${nf0.format(w[1])}` : '', w[2] ? `yo'lda ${nf0.format(w[2])}` : '', w[3] ? `zakazda ${nf0.format(w[3])}` : ''].filter(Boolean).join(', ')}`).join('; ')}</div>` : ''}
        ${it.sig.length ? `<div><b>Signallar:</b> ${it.sig.map(s => `${s[3] ? '✓ ' : '🔔 '}${s[1] === 'ship_nomx' ? 'Artel jo\'natmasi' : 'kirim'} · ${esc(s[2])}${s[4] ? ' · ' + dm(s[4]) : ''}${s[5] ? ` · ${nf0.format(s[5])} dona` : ''}${s[7] ? ` · 💬 ${esc(s[7])}` : ''}`).join('<br>')}</div>` : ''}
        ${nw.length ? `<div class="tmsact"><input class="pkin sm" id="nxNote" placeholder="izoh (ixtiyoriy)"><button class="pkgo" data-nxs="${it.pid}">✓ Ko'rildi (${nw.length})</button></div>` : ''}</div>` : '';
    return `<div class="nxsku${nw.length ? ' new' : ''}" data-nk="${esc(k)}"><div class="nxh"><b>${op ? '▾' : '▸'} ${esc(p[0])}</b><b class="num">${usd(tot(it))}</b></div>
      <span class="h">ID ${it.pid}${nw.length ? ` · <span class="bad">🔔 ${nw.length} yangi signal</span>` : ''}${mxWhy(it.mx)}</span>
      ${boxes(it, sub)}${det}</div>`; };
  const cats = [...C.values()].sort((a, b) => sum(b) - sum(a)).map(c => { const k = 'c|' + c.k, op = NX.open.has(k);
    const ss = c.items.sort((a, b) => (isNew(b) - isNew(a)) || tot(b) - tot(a)), lim = NX.open.has(k + '|all') ? 1e9 : 25;
    return `<div class="card nxcat"><button class="nxch" data-nk="${esc(k)}"><span class="a"><b>${op ? '▾' : '▸'} ${esc(c.k)}</b><span class="h">nematritsa · ${c.items.length} SKU${c.n ? ` · <span class="bad">🔔 ${c.n} yangi signal</span>` : ''}</span></span><b class="num">${usd(sum(c))}</b></button>
      ${bar(c)}${boxes(c)}
      ${op ? `${c.ids.length ? `<button class="tmbulk" data-nxb="${esc(c.k)}">✓ Hammasi ko'rildi (${c.ids.length})</button>` : ''}<div class="nxlist">${ss.slice(0, lim).map(skuB).join('')}</div>${ss.length > lim ? `<button class="more" data-nk="${esc(k + '|all')}">yana ${ss.length - lim} ta SKU</button>` : ''}` : ''}</div>`; }).join('');
  host.innerHTML = `${tmSeg()}
    <div class="flhd">${nxSw()}<span class="gsw" id="nxF">${[['all', 'Hammasi'], ['new', `🔔 Yangi signalli`]].map(([k, l]) => `<button data-f="${k}" aria-pressed="${NX.f === k}">${l}</button>`).join('')}</span></div>
    <div class="card flcard"><div class="flt0"><span class="h">Nematritsa tovar hozir · ${A.s} SKU</span>${A.n ? `<span class="h bad">🔔 ${A.n} yangi signal</span>` : ''}</div>
      <b class="flbig">${usd(sum(A))}</b>${bar(A)}${boxes(A)}</div>
    ${cats || `<div class="card"><div class="empty">${NX.f === 'new' ? "Yangi signal yo'q 👍" : "Nematritsa tovar yo'q 👍"}</div></div>`}
    <div class="hint">Nematritsa — joy matritsasida yo'q: filialda — shu filial matritsasida; omborda, yo'lda, zakazda — shu ombor filiallarining birortasida ham yo'q. Qoldiq: filial ${dm(d.snap.b)}, ombor ${dm(d.snap.w)}; yo'lda/zakaz — Artel fayli ${dm(d.ship_last)}. Filial/ombor $ — tannarx, yo'l/zakaz — Artel narxi. SKU'ni bossangiz — filiallar, omborlar, signallar va «✓ Ko'rildi».</div>`;
  tmWire(host); nxSwWire(host);
  host.querySelectorAll('#nxF [data-f]').forEach(b => b.onclick = () => { NX.f = b.dataset.f; tmNmx(host); });
  host.querySelectorAll('[data-nk]').forEach(b => b.onclick = e => { if (e.target.closest('.tmsact')) return; const k = b.dataset.nk; NX.open.has(k) ? NX.open.delete(k) : NX.open.add(k); tmNmx(host); });
  const seen = async (ids, note) => {
    await api('supply/signals/seen', {ids, note});
    const now = new Date().toISOString();
    for (const it of d.items) for (const s of it.sig) if (ids.includes(s[0])) { s[3] = 1; if (note) s[7] = note; }
    for (const id of ids) tmSeenSync(id, true, note);
    tmSigUpd(); tmNmx(host);
  };
  host.querySelectorAll('[data-nxs]').forEach(b => b.onclick = async e => { e.stopPropagation(); b.disabled = true;
    const it = d.items.find(x => x.pid === +b.dataset.nxs), note = ($('nxNote') || {}).value || null;
    try { await seen(it.sig.filter(s => !s[3]).map(s => s[0]), note); } catch (er) { b.disabled = false; } });
  host.querySelectorAll('[data-nxb]').forEach(b => b.onclick = async e => { e.stopPropagation(); b.disabled = true;
    const c = C.get(b.dataset.nxb); try { await seen(c.ids, null); } catch (er) { b.disabled = false; } });
}
// ---- Ta'minotchi: Guruhlar · Qoidalar · Reyting (022_suppliers.sql)
const SUP = {sub: 'g', g: null, r: null, open: new Set(), bopen: new Set(), rf: 'all', blim: 30, seq: 0};
function supSeg() {
  return `<div class="seg mini supseg" id="supSeg">${[['g', 'Guruhlar'], ['q', 'Qoidalar'], ['r', 'Reyting']]
    .map(([k, l]) => `<button data-u="${k}" aria-pressed="${SUP.sub === k}">${l}</button>`).join('')}</div>`;
}
function supChanged(d, metaOnly) {
  // guruh / qoida o'zgardi: filtr daraxti (META.sup) va boshqa tablar yangilansin
  if (d && d.all_groups && META && META.sup) {
    META.sup.groups = d.all_groups.map(g => [g.id, g.name]);
    META.sup.items = d.sups.map(s => [s.id, s.name, s.group_id || null]);
  }
  if (!metaOnly) for (const k in STALE) if (k !== 'Taminot') STALE[k] = true;
}
async function tmSup(host) {
  const head = tmSeg() + supSeg();
  const wire = () => { tmWire(host); host.querySelectorAll('#supSeg [data-u]').forEach(b => b.onclick = () => { if (SUP.sub === b.dataset.u) return; SUP.sub = b.dataset.u; tmSup(host); }); };
  if (SUP.sub === 'r') {
    const w = TM_WAIT.t;
    host.innerHTML = `${head}<div class="card tmwait"><b>${w[0]}</b><span>${w[1]}</span>
      <span class="hint">Bu bo'lim «${w[2]}» fayli botga yuklangach ishlaydi. Fayl formatini kelishib olamiz — shablon bor.</span></div>`;
    return wire();
  }
  const k = SUP.sub === 'g' ? 'g' : 'r';
  if (!SUP[k]) {
    host.innerHTML = `${head}<div class="empty">Yuklanmoqda…</div>`; wire();
    const seq = ++SUP.seq;
    try { const d = await api(k === 'g' ? 'supply/sup/groups' : 'supply/sup/rules'); if (seq !== SUP.seq) return; SUP[k] = d; if (k === 'g') supChanged(d, true); }
    catch (e) { if (seq === SUP.seq) { host.innerHTML = `${head}<div class="errbox">${esc(e.message)}</div>`; wire(); } return; }
    if (TM.sec !== 't' || SUP.sub !== (k === 'g' ? 'g' : 'q')) return;
  }
  return k === 'g' ? supGroups(host, head, wire) : supRules(host, head, wire);
}
// pastki oyna: ro'yxatdan tanlash (ta'minotchi / guruh)
function supPick(title, items, extraHtml, onPick) {
  const host = openSheetBox(esc(title), `${extraHtml || ''}<div class="optlist">${items.map(x => x.head
    ? `<div class="fsec">${esc(x.head)}</div>`
    : `<button class="optrow ${x.on ? 'on' : ''}" data-pk="${esc(String(x.id))}"><span class="ol"><span>${esc(x.label)}</span>${x.sub ? `<span class="os">${esc(x.sub)}</span>` : ''}</span>${x.right ? `<span class="a num">${esc(x.right)}</span>` : ''}</button>`).join('')}</div>`);
  host.querySelectorAll('[data-pk]').forEach(b => b.onclick = () => onPick(b.dataset.pk, b));
  return host;
}
async function supSend(path, body, key) {
  try { const d = await api(path, body); SUP[key] = d; closeSheet(); supChanged(key === 'g' ? d : null); if (key === 'g') SUP.r = null; else SUP.g = null; renderTm(); }
  catch (e) { const h = $('sheetHost').querySelector('.sbody'); if (h) h.insertAdjacentHTML('afterbegin', `<div class="errbox">${esc(e.message)}</div>`); }
}
function supGroups(host, head, wire) {
  const d = SUP.g, S = new Map(d.sups.map(s => [s.id, s]));
  const real = d.groups.filter(g => g.id);
  const rows = d.groups.map(g => {
    const ss = g.sups.map(i => S.get(i)), op = SUP.open.has(g.id);
    const brands = [...new Set(ss.flatMap(s => s.brands))];
    return `<button class="tmrow tmsg l1" data-g="${g.id}"><span class="a"><b>${op ? '▾' : '▸'} ${esc(g.name)}</b>${g.new ? `<span class="pill2 y">${g.new} yangi</span>` : ''}
        <span class="h">${ss.length} ta'minotchi${brands.length ? ' · ' + esc(brands.slice(0, 4).join(', ')) + (brands.length > 4 ? '…' : '') : ''}</span></span>
      <span class="r"><b class="num">${g.usd ? usd(g.usd) : '—'}</b><span class="h num">${nf0.format(g.skus)} SKU</span></span></button>`
      + (op ? `<div class="tmsub">${d.can_edit && g.id ? `<button class="tmbulk" data-ren="${g.id}">✎ Guruh nomini o'zgartirish</button>` : ''}${ss.map(s => `<div class="tmrow l2">
          <span class="a"><b>${esc(s.name)}</b>${s.confirmed ? '' : '<span class="pill2 y">yangi</span>'}
            <span class="h">${esc(s.brands.join(', ') || '—')}${s.ncat ? ` · ${s.ncat} kategoriya` : ''}</span></span>
          <span class="r"><b class="num">${s.usd ? usd(s.usd) : '—'}</b>${d.can_edit ? `<button class="ed" data-mv="${s.id}">guruh ▾</button>` : `<span class="h num">${nf0.format(s.skus)} SKU</span>`}</span></div>`).join('')}</div>` : '');
  }).join('');
  host.innerHTML = `${head}
    <div class="hint">Guruhlar kirim faylidagi nomlardan avtomatik taklif qilinadi — tekshirib tasdiqlang. Guruh — hisobotlarda yig'ma qator, ichida ta'minotchilar alohida.</div>
    <div class="card supsum"><span class="a"><b>${real.length} guruh · ${d.sups.length} ta'minotchi</b>
      <span class="hint">${d.unconfirmed ? `${d.unconfirmed} tasi tasdiqlanmagan` : 'hammasi tasdiqlangan ✓'}${d.span ? ` · kirim ${dm(d.span[0])}–${dm(d.span[1])}` : ''}</span></span>
      ${d.can_edit && d.unconfirmed ? `<button class="pkgo" id="supOk">✓ Tasdiqlash</button>` : ''}</div>
    ${d.sups.length ? `<div class="ablock">${rows}</div>
      <div class="hint">«guruh ▾» — boshqa guruhga o'tkazish yoki yangi guruh ochish. Filtr va Qirqimda «Ta'minotchi» shu guruhlar bo'yicha.</div>`
      : `<div class="card tmwait"><b>Ta'minotchilar hali yo'q</b><span>Omborga kirim fayli yuklangach, undagi ta'minotchilar shu yerda guruhlanadi.</span></div>`}`;
  wire();
  host.querySelectorAll('[data-g]').forEach(b => b.onclick = () => { const g = +b.dataset.g; SUP.open.has(g) ? SUP.open.delete(g) : SUP.open.add(g); supGroups(host, head, wire); });
  const ok = $('supOk');
  if (ok) ok.onclick = async () => { ok.disabled = true; try { SUP.g = await api('supply/sup/confirm', {ids: []}); supChanged(SUP.g); } catch (e) { ok.disabled = false; return; } supGroups(host, head, wire); };
  host.querySelectorAll('[data-mv]').forEach(b => b.onclick = e => {
    e.stopPropagation();
    const s = S.get(+b.dataset.mv);
    const items = d.all_groups.map(g => ({id: g.id, label: g.name, on: g.id === s.group_id,
      right: (d.groups.find(x => x.id === g.id) || {sups: []}).sups.length + ' ta'}));
    const h = supPick(s.name, items, `<div class="supnew"><input class="pkin" id="supNew" placeholder="Yangi guruh nomi" maxlength="80"><button class="pkgo" id="supNewB">+ Ochish</button></div><div class="fsec">Guruhga o'tkazish</div>`,
      id => supSend(`supply/sup/${s.id}/group`, {group_id: +id}, 'g'));
    h.querySelector('#supNewB').onclick = () => { const v = h.querySelector('#supNew').value.trim(); if (v) supSend(`supply/sup/${s.id}/group`, {new_name: v}, 'g'); };
  });
  host.querySelectorAll('[data-ren]').forEach(b => b.onclick = e => {
    e.stopPropagation();
    const g = d.groups.find(x => x.id === +b.dataset.ren);
    const h = openSheetBox("Guruh nomi", `<div class="supnew"><input class="pkin" id="supRn" value="${esc(g.name)}" maxlength="80"><button class="pkgo" id="supRnB">Saqlash</button></div>
      <div class="hint" style="padding:8px 16px">Boshqa guruh nomini yozsangiz — ikki guruh birlashadi.</div>`);
    h.querySelector('#supRnB').onclick = () => { const v = h.querySelector('#supRn').value.trim(); if (v && v !== g.name) supSend(`supply/sup/group/${g.id}/rename`, {name: v}, 'g'); else closeSheet(); };
  });
}
function supRules(host, head, wire) {
  const d = SUP.r, SN = id => (d.sups[id] ? d.sups[id][0] : '—');
  const need = r => r.st === 'n';
  const list = d.rules.filter(r => SUP.rf === 'all' || (SUP.rf === 'need' ? need(r) : r.st === 'm'));
  const B = new Map();
  for (const r of list) { const b = B.get(r.brand) || {name: r.brand, usd: 0, rules: [], need: 0}; b.usd += r.usd; b.rules.push(r); b.need += need(r) ? 1 : 0; B.set(r.brand, b); }
  const bs = [...B.values()].sort((a, b) => b.usd - a.usd || b.rules.length - a.rules.length);
  const cnt = {all: d.rules.length, need: d.rules.filter(need).length, m: d.rules.filter(r => r.st === 'm').length};
  const shares = r => r.auto.length > 1 ? r.auto.map(a => `${esc(SN(a[0]))} ${r.usd ? Math.round(a[1] / r.usd * 100) : 0}%`).join(' · ') : '';
  const tag = r => {
    const [c, l] = r.st === 'm' ? ['b', "qo'lda ✎"] : r.st === 'k' ? ['g', 'kirimdan ✓'] : r.st === 'd' ? ['g2', `kirimdan · ${r.auto.length} ta ▾`]
      : r.st === 'b' ? ['g2', 'brenddan ▾'] : ['y', 'tanlang ▾'];
    return d.can_edit ? `<button class="pill2 ${c}" data-rk="${r.cid}|${esc(r.brand)}">${l}</button>` : `<span class="pill2 ${c}">${l}</span>`;
  };
  const rule = r => `<div class="tmrow l2"><span class="a"><b>${esc(r.brand)} · ${esc(r.cname)}</b>
      <span class="h">→ ${r.eff ? esc(SN(r.eff)) : "? (kirim yo'q)"}${r.st === 'b' ? ' · kirim yo\'q, brendning boshqa kategoriyalaridan' : ''}</span>${shares(r) ? `<span class="h">kirim: ${shares(r)}</span>` : ''}</span>
      <span class="r">${tag(r)}<span class="h num">${r.usd ? usd(r.usd) + ' · ' : ''}${nf0.format(r.skus)} SKU</span></span></div>`;
  const brands = bs.slice(0, SUP.blim).map(b => { const op = SUP.bopen.has(b.name) || bs.length === 1;
    return `<button class="tmrow tmsg l1" data-bo="${esc(b.name)}"><span class="a"><b>${op ? '▾' : '▸'} ${esc(b.name)}</b>
        <span class="h">${b.rules.length} qoida${b.need ? ` · <b class="bad">${b.need} tasi aniqlanmagan</b>` : ''}</span></span>
      <span class="r"><b class="num">${b.usd ? usd(b.usd) : ''}</b></span></button>${op ? `<div class="tmsub">${b.rules.map(rule).join('')}</div>` : ''}`; }).join('');
  const multi = d.multi.map(m => `<div class="tmrow l2"><span class="a"><b>${esc(m.name)}</b>
      <span class="h">${esc(m.brand)} · ${esc(m.cname)}</span>
      <span class="h">${m.ks.map(a => `${esc(SN(a[0]))} ${nf0.format(a[1])} dona`).join(' · ')}</span></span>
      <span class="r">${d.can_edit ? `<button class="pill2 ${m.ovr ? 'b' : 'y'}" data-pp="${m.pid}">${esc(SN(m.eff))}${m.ovr ? ' (asosiy)' : ''} ▾</button>` : `<span class="h">${esc(SN(m.eff))}</span>`}</span></div>`).join('');
  host.innerHTML = `${head}
    <div class="hint">Qoida: <b>brend + kategoriya → ta'minotchi</b>. Avtomatik: shu kategoriya kirimidan; kirim bo'lmasa — brendning shu guruhdagi (KBT/MBT) kirimidan. Xato bo'lsa — belgini bosib o'zgartirasiz. Ustuvorlik: tovar istisnosi → qo'lda qoida → tovarning o'z kirimi → avtomatik.</div>
    <div class="tmgrp"><span class="seg mini" id="supRf">${[['all', `Hammasi ${cnt.all}`], ['need', `Aniqlanmagan ${cnt.need}`], ['m', `Qo'lda ${cnt.m}`]]
      .map(([k, l]) => `<button data-f="${k}" aria-pressed="${SUP.rf === k}">${l}</button>`).join('')}</span></div>
    ${bs.length ? `<div class="ablock">${brands}</div>${bs.length > SUP.blim ? `<button class="more" id="supMore">Yana ${bs.length - SUP.blim} ta brend</button>` : ''}`
      : `<div class="card"><div class="empty">${SUP.rf === 'need' ? "Aniqlanmagan qoida yo'q 👍" : "Qoida yo'q"}</div></div>`}
    ${d.multi.length ? `<div class="card supmulti"><div class="sh"><span class="label">⚠️ Bir nechta ta'minotchidan kelgan tovarlar · ${d.multi.length}</span><span class="hint">asosiysini tanlang</span></div>${multi}</div>` : ''}
    <button class="btn mxzx" id="supX">⬇ Qoidalar Excel — botga yuborish</button>
    <div class="hint">Excel'da sariq ustunni tuzatib, faylni botga qayta yuborsangiz — qoidalar, guruhlar va tovar istisnolari yangilanadi.</div>`;
  wire();
  host.querySelectorAll('#supRf [data-f]').forEach(b => b.onclick = () => { SUP.rf = b.dataset.f; supRules(host, head, wire); });
  host.querySelectorAll('[data-bo]').forEach(b => b.onclick = () => { const k = b.dataset.bo; SUP.bopen.has(k) ? SUP.bopen.delete(k) : SUP.bopen.add(k); supRules(host, head, wire); });
  const mo = $('supMore'); if (mo) mo.onclick = () => { SUP.blim += 30; supRules(host, head, wire); };
  const supList = (first, cur) => {
    const fs = new Set(first.map(a => a[0]));
    const all = Object.entries(d.sups).map(([id, v]) => ({id: +id, label: v[0], sub: d.groups[v[1]] || '', on: +id === cur}))
      .filter(x => !fs.has(x.id)).sort((a, b) => (a.sub || '').localeCompare(b.sub || '') || a.label.localeCompare(b.label));
    return [...(first.length ? [{head: 'Kirimda bor'}] : []), ...first.map(a => ({id: a[0], label: SN(a[0]), sub: a[3], on: a[0] === cur})),
            {head: "Boshqa ta'minotchilar"}, ...all];
  };
  host.querySelectorAll('[data-rk]').forEach(b => b.onclick = () => {
    const [cid, brand] = [+b.dataset.rk.split('|')[0], b.dataset.rk.slice(b.dataset.rk.indexOf('|') + 1)];
    const r = d.rules.find(x => x.cid === cid && x.brand === brand);
    const first = r.auto.map(a => [a[0], 0, 0, `${usd(a[1])} · ${nf0.format(a[2])} dona${r.usd ? ` · ${Math.round(a[1] / r.usd * 100)}%` : ''}`]);
    const h = supPick(`${brand} · ${r.cname}`, supList(first, r.manual),
      r.manual ? `<button class="optrow" id="supAuto"><span class="ol"><span>↺ Avtomatik (kirimdan)</span><span class="os">qo'lda qoidani o'chirish</span></span></button>` : '',
      id => supSend('supply/sup/rule', {category_id: cid, brand, supplier_id: +id}, 'r'));
    const au = h.querySelector('#supAuto'); if (au) au.onclick = () => supSend('supply/sup/rule', {category_id: cid, brand, supplier_id: null}, 'r');
  });
  host.querySelectorAll('[data-pp]').forEach(b => b.onclick = () => {
    const m = d.multi.find(x => x.pid === +b.dataset.pp);
    const first = m.ks.map(a => [a[0], 0, 0, `${nf0.format(a[1])} dona · ${usd(a[2])}`]);
    const h = supPick(m.name, supList(first, m.ovr),
      m.ovr ? `<button class="optrow" id="supAuto"><span class="ol"><span>↺ Istisnoni olib tashlash</span><span class="os">qoida / kirim tarixidan olinadi</span></span></button>` : '',
      id => supSend('supply/sup/product', {product_id: m.pid, supplier_id: +id}, 'r'));
    const au = h.querySelector('#supAuto'); if (au) au.onclick = () => supSend('supply/sup/product', {product_id: m.pid, supplier_id: null}, 'r');
  });
  const x = $('supX');
  x.onclick = async () => {
    const t0 = x.textContent; x.disabled = true; x.textContent = '⏳ Tayyorlanmoqda…';
    try { await api('supply/sup/export', {}); x.textContent = '✅ Botga yuborildi'; } catch (e) { x.textContent = '❌ ' + e.message; }
    setTimeout(() => { x.disabled = false; x.textContent = t0; }, 4000);
  };
}
// ============================================================ QOLDIQ
// «Qoldiq» tabi (⚠ Signallar · ▦ Xarita · 📦 Qoldiq) va boshqa tablardagi «📦 qoldiq» qatorlari.

const QS = {mapVal: 'days', view: 'ov', level: null, loc: 'all', limit: 30, rows: 'w', wid: null, mapCat: null,
            detail: null, sig: null, map: null, ov: null, seq: 0, scrollY: 0};
const STK = {list: null, top: null};
const LV = [{n: 'Tugadi', s: '< 3 kun', i: '🔴'}, {n: 'Tugayapti', s: '< 7 kun', i: '🟠'}, {n: 'Kamaymoqda', s: 'savdo tezlashgan', i: '🟡'}];
const STOCK_DIMS = {region: 1, cluster: 1, branch: 1, brand: 1, sku: 1, category: 1, supg: 1, sup: 1};

const dTxtK = d => (d == null ? 'sotilmayapti' : `${d >= 100 ? nf0.format(d) : nf0.format(Math.round(d))} kunga`);
const dCls = d => (d == null ? 'hi' : d < 3 ? 'lo' : d < 7 ? 'or' : d < 15 ? 'ye' : d > 90 ? 'hi' : 'ok');
const dPill = d => `<span class="qp ${dCls(d)}">${dTxtK(d)}</span>`;
const lvPill = (lv, d) => `<span class="qp l${lv}">${d == null ? '—' : nf0.format(Math.round(d))} kun · ${LV[lv].n.toLowerCase()}</span>`;

// ---------------------------------------------------------------- boshqa tablardagi qator
function stockLine(x, sku) {
  if (!x) return '';
  const val = sku || MQ() ? `<b>${nf0.format(x.stock)}</b> dona` : `<b>${smoney(x.value)}</b>`;
  const oos = x.oos ? (sku ? `<span>${nf0.format(x.oos)} filialda yo'q</span>` : `<span>OOS <b>${nf0.format(x.oos)}</b></span>`) : '';
  return `<span class="qline"><span>📦 qoldiq ${val}</span>${dPill(x.days)}${oos}</span>`;
}
async function stockForList(F, dim) {
  const seq = reqSeq.main;
  try {
    const r = await api('stock/by', {...F, dim});
    if (seq !== reqSeq.main) return;
    STK.list = r.items || {}; renderCatList();
  } catch (e) { STK.list = null; }
}
async function stockForNode(node) {
  if (!STOCK_DIMS[node.childDim] || !node.children) return;
  try {
    const r = await api('stock/by', {...pathFilters(node.path), dim: node.childDim});
    const it = r.items || {};
    node.children.forEach(ch => { ch.stock = it[ch.key] || null; });
    if (node.depth === 0 && node.root === 'm') {
      const a = await api('stock/by', {...pathFilters([]), dim: 'all'});
      node.stock = (a.items || {}).all || null;
    }
    rerender(node.root);
  } catch (e) { /* qoldiq yo'q — jim */ }
}
async function stockForTop(rows) {
  if (!rows || !rows.length) { STK.top = null; return; }
  try {
    const r = await api('stock/by', {...filters(), product_ids: rows.map(i => Number(i.key)), dim: 'sku'});
    STK.top = r.items || {}; renderTopBody();
  } catch (e) { STK.top = null; }
}
async function stockPlanCard(host) {
  if (PL.mode !== 'month' || PL.metric !== 'amount' || !PL.data || !PL.data.data_to) return;
  const d = PL.data, m = PL.month;
  if (+d.data_to.slice(0, 4) !== d.year || +d.data_to.slice(5, 7) - 1 !== m) return;   // faqat joriy oy
  let r;
  try { r = await api('stock/by', {scope: 'a:', date_from: addDays(d.data_to, -29), date_to: d.data_to, compare: 'none', dim: 'category'}); }
  catch (e) { return; }
  const it = r.items || {};
  if (!Object.keys(it).length || PL.data !== d || PL.month !== m || !host.isConnected) return;
  let need = 0, have = 0; const short = [];
  for (const c of d.cats.filter(x => x.in_db)) {
    const full = c.plan_amount[m]; if (full == null) continue;
    const rest = Math.max(0, full - (c.fact_amount[m] || 0)), s = it[String(c.id)];
    const sell = s ? s.sell : 0;
    need += rest; have += sell;
    if (rest > 0 && sell < rest) short.push({name: c.name, gap: rest - sell});
  }
  if (!need) return;
  short.sort((a, b) => b.gap - a.gap);
  const gap = need - have;
  const card = document.createElement('div');
  card.className = 'card qplan';
  card.innerHTML = `<div class="sh"><span class="label">📦 Qoldiq rejani bajarishga yetadimi?</span><span class="hint">${dm(r.snap && (r.snap.b || r.snap.w))} holati</span></div>
    <div class="m2">Oy oxirigacha kerakli savdo — <b>${smoney(need)}</b></div>
    <div class="m2">Qoldiq — <b>${smoney(have)}</b> <span class="hint">filial tannarxda + ombor A sektor narxida</span></div>
    <div class="m2">${gap > 0 ? `<span class="qp lo">${smoney(gap)} yetmaydi</span>` : `<span class="qp ok">yetadi · zaxira ${smoney(-gap)}</span>`}
      ${short.length ? `<span class="hint">yetmaydi: ${short.slice(0, 4).map(x => esc(x.name)).join(', ')}${short.length > 4 ? ` +${short.length - 4}` : ''}</span>` : ''}</div>`;
  host.querySelector('.qplan')?.remove();
  const pd = $('plDaily');
  host.insertBefore(card, pd ? pd.nextSibling : (host.children[1] || null));
}

// ---------------------------------------------------------------- Qoldiq tabi
function stockFilters() { return {...filters()}; }
// ombordan yuborish: me'yor (necha kunlik savdo) va ro'yxatga kirish chegarasi — telefon xotirasida
const NORM_OPTS = [7, 15, 30, 60, 90], TRIG_OPTS = [3, 7, 15, 30];
(() => { try { const v = JSON.parse(localStorage.getItem('stockNorm') || '{}');
  QS.nd = NORM_OPTS.includes(v.nd) ? v.nd : 30; QS.td = TRIG_OPTS.includes(v.td) ? v.td : 7; } catch (e) { QS.nd = 30; QS.td = 7; } })();
const stockNorm = () => ({norm_days: QS.nd, trig_days: QS.td});
function saveNorm() { try { localStorage.setItem('stockNorm', JSON.stringify({nd: QS.nd, td: QS.td})); } catch (e) {} }
function snapNote(s) {
  if (!s || (!s.b && !s.w)) return '';
  const parts = [];
  if (s.b) parts.push(`filial ${dm(s.b)}`);
  if (s.w) parts.push(`ombor ${dm(s.w)}`);
  return `qoldiq ${parts.join(' · ')} · savdo 30/7 kun`;
}
function noStock() {
  return `<div class="card"><div class="empty">Qoldiq hali yuklanmagan.<br>${META.can_upload
    ? "«📥» bo'limidan filial qoldig'i (Filial, Tovar Id, Qoldiq) va ombor qoldig'i (ID, Омбор, Мижоз учун қолдиқ) fayllarini yuklang — sana fayl nomida bo'lsin (…_17.10.2026.xlsx)."
    : "Administrator qoldiq fayllarini yuklashini kuting."}</div></div>`;
}
// tugagan / tugayotgan signallar soni — «Signal» bo'limi va Umumiy kartasi uchun
let SIGN_SEQ = 0;
async function sigCountLoad() {
  const seq = ++SIGN_SEQ;
  try {
    const d = await api('stock/signals', {...stockFilters(), loc: 'all', level: null, limit: 1});
    if (seq !== SIGN_SEQ) return;
    QS.sigN = d.counts || {};
  } catch (e) { return; }
  const n0 = +(QS.sigN[0] || 0), n1 = +(QS.sigN[1] || 0), k = n => (n >= 10000 ? nf0.format(Math.round(n / 1000)) + 'k' : n >= 1000 ? nf1.format(n / 1000) + 'k' : nf0.format(n));
  const sn = $('qSigN'); if (sn) sn.textContent = n0 ? ' ' + k(n0) : '';
  const v = $('qK3v'); if (v) v.textContent = `${nf0.format(n0)} · ${nf0.format(n1)}`;
}
async function loadStockTab() {
  STALE.Qoldiq = false;
  QS.sig = QS.map = QS.ov = QS.ex = QS.sr = QS.exTok = QS.sigN = null; QS.exWait = false; QS.hist = {};
  if (QS.detail) QS.detail.data = null;      // ochiq ro'yxat/karta ham yangi filtr va davr bilan qayta olinadi
  renderStock();
}
function renderStock() {
  const host = $('qBody');
  document.querySelectorAll('#qSeg button[data-v]').forEach(b => b.setAttribute('aria-pressed', b.dataset.v === QS.view && !QS.detail));
  $('qSeg').hidden = !!QS.detail;
  if (QS.detail) return renderDetail();
  if (QS.view === 'sig') return renderSignals(host);
  if (QS.view === 'map') return renderMap(host);
  return renderOverview(host);
}
function counters(d, sel) {
  return `<div class="qsum">${[0, 1, 2].map(k => `<button class="l${k} ${sel === k ? 'on' : ''}" data-lv="${k}">
    <span>${LV[k].i} ${LV[k].n}</span><b>${nf0.format(d.counts[k] || 0)}</b><span>${k === 2 && d.new && d.new[2] ? `${d.new[2]} tasi yangi` : LV[k].s}</span></button>`).join('')}</div>`;
}
function sigCard(x) {
  const ic = x.t === 'w' ? '🏬' : '🏪';
  const lines = [];
  if (x.t === 'w') {
    lines.push(`omborda <b>${nf0.format(x.stock)}</b>`);
    lines.push(`filiallarda ${x.br_days == null ? nf0.format(x.br_stock) : dTxtK(x.br_days)}`);
  } else lines.push(`qoldiq <b>${nf0.format(x.stock)}</b> dona`);
  if (x.accel && x.accel > 1) lines.push(`savdo ▲ ${nf0.format(Math.round((x.accel - 1) * 100))}% (7 kun)`);
  if (x.prev != null) lines.push(`o'tgan hafta ${nf0.format(Math.round(x.prev))} kun`);
  if (x.oos) lines.push(`${nf0.format(x.oos)} filial×SKU OOS`);
  return `<button class="al l${x.level}" data-t="${x.t}" data-id="${x.id}" data-c="${x.cat_id}" data-b="${esc(x.brand)}">
    <span class="p">${ic} <b>${esc(x.name)}</b>${x.sub ? ` · ${esc(x.sub)}` : ''} · ${esc(x.cat || '')}${x.new ? '<span class="nw2">yangi</span>' : ''}</span>
    <span class="w"><b>${esc(x.brand)}</b>${lvPill(x.level, x.days)}</span>
    <span class="k">${lines.map(l => `<span>${l}</span>`).join('')}<span>${MQ() ? `savdo <b>≈ ${nf1.format(x.sales_day || 0)}</b> dona/kun` : `<b>≈ ${smoney(x.risk)}</b>/kun xavf`}</span></span></button>`;
}
async function renderSignals(host, more) {
  const seq = ++QS.seq;
  if (!QS.sig || more) {
    if (!more) host.innerHTML = `<div class="empty">Yuklanmoqda…</div>`;
    try {
      const d = await api('stock/signals', {...stockFilters(), loc: QS.loc, level: QS.level, limit: QS.limit});
      if (seq !== QS.seq) return;
      QS.sig = d;
    } catch (e) { host.innerHTML = `<div class="errbox">${esc(e.message)}</div>`; return; }
  }
  const d = QS.sig;
  if (!d.snap || (!d.snap.b && !d.snap.w)) { host.innerHTML = noStock(); return; }
  const chips = [['all', 'Hammasi'], ['w', '🏬 Omborlar'], ['b', '🏪 Filiallar']];
  host.innerHTML = `${linkWarn(d.links)}<div class="hint">${snapNote(d.snap)}</div>
    ${counters(d, QS.level)}
    <div class="qchips">${chips.map(([k, l]) => `<button data-loc="${k}" aria-pressed="${QS.loc === k}">${l}</button>`).join('')}</div>
    ${d.items.length ? d.items.map(sigCard).join('') : `<div class="card"><div class="empty">${QS.level == null ? "Yetishmovchilik signali yo'q 👍" : "Bu darajada signal yo'q"}</div></div>`}
    ${d.total > d.items.length ? `<button class="more" id="qMore">Yana ${nf0.format(d.total - d.items.length)} ta signal ▾</button>` : ''}
    <div class="qbtns"><button class="btn ghost" id="qXl">⬇ Excel</button><button class="btn ghost" id="qToMap">▦ Xaritada ko'rish</button></div>`;
  host.querySelectorAll('[data-lv]').forEach(b => b.onclick = () => { const k = +b.dataset.lv; QS.level = QS.level === k ? null : k; QS.limit = 30; QS.sig = null; renderSignals(host); });
  host.querySelectorAll('[data-loc]').forEach(b => b.onclick = () => { QS.loc = b.dataset.loc; QS.limit = 30; QS.sig = null; renderSignals(host); });
  const mo = $('qMore'); if (mo) mo.onclick = () => { QS.limit += 30; renderSignals(host, true); };
  $('qToMap').onclick = () => { QS.view = 'map'; renderStock(); };
  $('qXl').onclick = e => stockExport(e.currentTarget);
  host.querySelectorAll('.al[data-t]').forEach(b => b.onclick = () => openDetail({
    loc_type: b.dataset.t, loc_id: +b.dataset.id, map_category: +b.dataset.c, brand: b.dataset.b}));
}
const hmCls = v => (v == null ? 'h4' : v < 0 ? 'h5' : v < 3 ? 'h0' : v < 7 ? 'h1' : v < 15 ? 'h2' : 'h3');
const hmTxt = v => (v == null ? '—' : v < 0 ? '∞' : nf0.format(Math.round(v)));
async function renderMap(host) {
  const seq = ++QS.seq;
  if (!QS.map) {
    host.innerHTML = `<div class="empty">Yuklanmoqda…</div>`;
    try {
      const d = await api('stock/map', {...stockFilters(), rows: QS.rows, wid: QS.wid, map_category: QS.mapCat});
      if (seq !== QS.seq) return;
      QS.map = d; QS.mapCat = d.category;
    } catch (e) { host.innerHTML = `<div class="errbox">${esc(e.message)}</div>`; return; }
  }
  const d = QS.map;
  if (!d.snap || (!d.snap.b && !d.snap.w)) { host.innerHTML = noStock(); return; }
  const rk = [['w', 'Omborlar'], ['region', 'Hududlar'], ['b', 'Filiallar']];
  const cats = d.categories.length > 1 ? `<select id="qCat" class="qcat" aria-label="Kategoriya">${d.categories.map(c =>
    `<option value="${c.id}" ${c.id === d.category ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>` : `<b>${esc(d.category_name || '')}</b>`;
  const head = `<tr><th></th>${d.brands.map(b => `<th title="${esc(b)}">${esc(b)}</th>`).join('')}</tr>`;
  const qv = QS.mapVal === 'qty';
  const cv = (row, b) => qv ? (row.qty && row.qty[b] != null ? nf0.format(row.qty[b]) : '—') : hmTxt(row.cells[b]);
  const rows = d.rows.map(r => `<tr><td class="n">${d.rows_kind === 'w' ? `<button class="lnk" data-wid="${r.id}">${esc((r.name || '').replace(/ омбори$/, ''))} ›</button>` : esc(r.name)}</td>
    ${d.brands.map(b => `<td class="${hmCls(r.cells[b])}" data-r="${r.id}" data-b="${esc(b)}">${cv(r, b)}</td>`).join('')}</tr>`).join('');
  const tot = `<tr class="tot2"><td class="n"><b>Jami</b></td>${d.brands.map(b => `<td class="${hmCls(d.total.cells[b])}">${cv(d.total, b)}</td>`).join('')}</tr>`;
  host.innerHTML = `<div class="hint">${snapNote(d.snap)}</div>
    <div class="qchips">${rk.map(([k, l]) => `<button data-rows="${k}" aria-pressed="${QS.rows === k && !(k === 'b' && QS.wid)}">${l}</button>`).join('')}</div>
    <div class="ctl qmapctl">${cats}<span class="seg mini" id="qMv"><button data-mv="days" aria-pressed="${!qv}">Kun</button><button data-mv="qty" aria-pressed="${qv}">Dona</button></span></div>
    ${QS.wid ? `<div class="bc2"><button class="tchip back" id="qWidBack">‹ Omborlar</button><span>${esc(d.wh_name || '')} filiallari</span></div>` : ''}
    ${d.rows.length && d.brands.length ? `<div class="card hmw"><table class="hm">${head}${rows}${tot}</table></div>` : `<div class="card"><div class="empty">Bu kategoriyada qoldiq yo'q</div></div>`}
    <div class="lg"><span><i class="h0"></i>&lt;3 kun</span><span><i class="h1"></i>3–7</span><span><i class="h2"></i>8–14</span><span><i class="h3"></i>me'yorda</span><span><i class="h5"></i>sotilmaydi</span></div>
    <p class="foot">${qv ? `Katakda — qoldiq, dona (${d.rows_kind === 'w' ? "ombor qatorida — faqat ombordagi qoldiq" : "filiallardagi qoldiq"}); rangi — necha kunga yetishi.` : "Katakda — necha kunga yetadi: qoldiq ÷ kunlik savdo (30 kunlik va oxirgi 7 kunlik sur'atdan qaysi biri tez bo'lsa)."} Ombor qatorida — ombor qoldig'i ÷ u ta'minlaydigan filiallar savdosi. Ombor nomini bossangiz — filiallari; katakni bossangiz — SKU'lar.</p>`;
  host.querySelectorAll('[data-rows]').forEach(b => b.onclick = () => { QS.rows = b.dataset.rows; QS.wid = null; QS.map = null; renderMap(host); });
  host.querySelectorAll('[data-mv]').forEach(b => b.onclick = () => { if (QS.mapVal === b.dataset.mv) return; QS.mapVal = b.dataset.mv; renderMap(host); });
  const qc = $('qCat'); if (qc) qc.onchange = () => { QS.mapCat = +qc.value; QS.map = null; renderMap(host); };
  host.querySelectorAll('[data-wid]').forEach(b => b.onclick = () => { QS.rows = 'b'; QS.wid = +b.dataset.wid; QS.map = null; renderMap(host); });
  const wb = $('qWidBack'); if (wb) wb.onclick = () => { QS.rows = 'w'; QS.wid = null; QS.map = null; renderMap(host); };
  const lt = {w: 'w', region: 'region', b: 'b'}[d.rows_kind];
  host.querySelectorAll('td[data-r]').forEach(td => td.onclick = () => openCellSheet(
    {loc_type: lt, loc_id: +td.dataset.r, map_category: d.category, brand: td.dataset.b},
    `${esc(d.rows.find(r => String(r.id) === td.dataset.r)?.name || '')} × ${esc(td.dataset.b)}`));
}
function skuRows(items, locType) {
  return items.map(x => {
    const lv = x.level != null ? x.level : null;      // server darajasi (🟡 — savdo tezlashgan bo'lsa)
    const alt = x.other && x.other.length ? `<span>boshqa omborda: ${x.other.map(o => `${esc(o.name.replace(' омбори', ''))} ${nf0.format(o.qty)}`).join(', ')}</span>` : '';
    return `<div class="al ${lv == null ? 'l9' : 'l' + lv}"><span class="w"><b>${esc(x.name)}</b>${dPill(x.days)}</span>
      <span class="k"><span>${locType === 'w' ? 'omborda' : 'qoldiq'} <b>${nf0.format(x.stock)}</b></span>${locType === 'w' ? `<span>filiallarda ${nf0.format(x.br_stock)}</span>` : (x.wh_stock ? `<span>omborida ${nf0.format(x.wh_stock)}</span>` : '')}
      ${x.oos ? `<span>${locType === 'b' ? 'tugagan' : `${nf0.format(x.oos)} filialda yo'q`}</span>` : ''}${x.risk ? `<span>${MQ() ? `<b>${nf1.format(x.sales_day || 0)}</b> dona/kun` : `<b>${smoney(x.risk)}</b>/kun`}</span>` : ''}${alt}</span></div>`;
  }).join('');
}
async function openCellSheet(q, title) {
  const host = openSheetBox(title, `<div class="empty">Yuklanmoqda…</div>`,
    `<button class="btn primary" id="qFull">To'liq tafsilot →</button>`);
  host.querySelector('#qFull').onclick = () => { closeSheet(); openDetail(q); };
  try {
    const d = await api('stock/detail', {...stockFilters(), ...q});
    const b = host.querySelector('.sbody'); if (!b) return;
    const t = d.total;
    b.innerHTML = `<div class="hint">${q.loc_type === 'w' ? `omborda <b>${nf0.format(t.wh_stock)}</b> · filiallarda ${nf0.format(t.br_stock)}` : `qoldiq <b>${nf0.format(t.br_stock)}</b>`} · ${nf1.format(t.sales_day || 0)} dona/kun · ${dTxtK(t.days)}</div>
      ${d.items.length ? skuRows(d.items.slice(0, 15), q.loc_type) : `<div class="empty">SKU yo'q</div>`}`;
  } catch (e) { const b = host.querySelector('.sbody'); if (b) b.innerHTML = `<div class="errbox">${esc(e.message)}</div>`; }
}
function linkWarn(l) {
  if (!l || !l.unlinked) return '';
  return `<div class="card qwarn">⚠ <b>${nf0.format(l.unlinked)} ta filial</b> (${nf0.format(l.total)} tadan) omborga bog'lanmagan — ombor signallari va «ombordan yuborish» shu filiallarsiz hisoblanadi.
    ${META.can_upload ? "Filial spravochnigini <b>«Омбор»</b> ustuni bilan yuklang (Территория · Филиал · Кластер · Омбор)." : "Administrator filial spravochnigini «Омбор» ustuni bilan yuklashi kerak."}</div>`;
}
function salesChart(d) {
  const t = d.total, end = d.sales_to || (d.snap && (d.snap.b || d.snap.w));
  if (!end) return '';
  const by = {}; (d.daily || []).forEach(x => { by[x.date] = x.qty; });
  const days = []; for (let i = 29; i >= 0; i--) { const k = addDays(end, -i); days.push({date: k, q: by[k] || 0}); }
  const a30 = days.reduce((s_, x) => s_ + x.q, 0) / 30, a7 = days.slice(-7).reduce((s_, x) => s_ + x.q, 0) / 7;
  if (!a30) return `<div class="hint">Oxirgi 30 kunda savdo yo'q.</div>`;
  const W = 320, H = 96, B = 14, mx = Math.max(...days.map(x => x.q), a7, 1), bw = W / 30;
  const y = v => H - B - v / mx * (H - B - 6);
  const bars = days.map((x, i) => `<rect x="${(i * bw + 1).toFixed(1)}" y="${y(x.q).toFixed(1)}" width="${(bw - 2).toFixed(1)}" height="${(H - B - y(x.q)).toFixed(1)}" rx="1.5" fill="${i >= 23 ? 'var(--accent)' : 'var(--line)'}"/>`).join('');
  const lines = `<line x1="0" x2="${W}" y1="${y(a30).toFixed(1)}" y2="${y(a30).toFixed(1)}" stroke="var(--muted)" stroke-dasharray="4 3"/>
    <line x1="${(23 * bw).toFixed(1)}" x2="${W}" y1="${y(a7).toFixed(1)}" y2="${y(a7).toFixed(1)}" stroke="var(--accent)" stroke-width="2.5"/>`;
  const lbl = [0, 14, 29].map(i => `<text x="${(i * bw + bw / 2).toFixed(1)}" y="${H - 2}" font-size="10" text-anchor="${i === 0 ? 'start' : i === 29 ? 'end' : 'middle'}" fill="var(--muted)">${dm(days[i].date)}</text>`).join('');
  const snap = d.snap && (d.loc_type === 'w' ? d.snap.w : d.snap.b) || end;
  const runOut = t.days == null ? '' : t.days < 0.5 ? '<b>tugagan</b>' : `≈ <b>${dm(addDays(snap, Math.floor(t.days)))}</b> gacha yetadi`;
  const ch = a30 ? Math.round((a7 / a30 - 1) * 100) : 0;
  const prev = d.history && d.history.length > 1 ? d.history[d.history.length - 2] : null;
  return `<svg viewBox="0 0 ${W} ${H}" class="qhist" role="img" aria-label="Kunlik savdo, 30 kun">${bars}${lines}${lbl}</svg>
    <div class="lg"><span><i style="background:var(--muted);height:2px;width:14px"></i>30 kunlik o'rtacha ${nf1.format(a30)}/kun</span>
      <span><i style="background:var(--accent);height:3px;width:14px"></i>oxirgi 7 kun ${nf1.format(a7)}/kun${Math.abs(ch) >= 5 ? ` (${ch > 0 ? '▲' : '▼'} ${nf0.format(Math.abs(ch))}%)` : ''}</span></div>
    ${runOut ? `<div class="m2">📦 Qoldiq shu sur'atda ${runOut}</div>` : ''}
    ${prev ? `<div class="m2">Bir hafta oldin (${dm(prev.date)}): ${nf0.format(prev.stock)} dona · ${dTxtK(prev.days)}</div>` : ''}`;
}
function openDetail(q) {
  QS.scrollY = window.scrollY;
  QS.detail = {q, data: null};
  renderStock(); syncBack(); window.scrollTo(0, 0);
}
function closeDetail() {
  QS.detail = null; renderStock(); syncBack();
  requestAnimationFrame(() => window.scrollTo(0, QS.scrollY || 0));
}
async function renderDetail() {
  const host = $('qBody'), D_ = QS.detail;
  if (D_.q.list) return ['zakaz', 'move', 'oos'].includes(D_.q.list) ? renderActView(host, D_) : renderListView(host, D_);
  if (!D_.data) {
    host.innerHTML = `<button class="tchip back" id="qBack">‹ Orqaga</button><div class="empty">Yuklanmoqda…</div>`;
    $('qBack').onclick = closeDetail;
    try { D_.data = await api('stock/detail', {...stockFilters(), ...D_.q}); }
    catch (e) { host.innerHTML = `<button class="tchip back" id="qBack">‹ Orqaga</button><div class="errbox">${esc(e.message)}</div>`; $('qBack').onclick = closeDetail; return; }
    if (QS.detail !== D_) return;
  }
  const d = D_.data, t = d.total, isW = d.loc_type === 'w';
  const lv = d.level != null ? `<span class="pl">${LV[d.level].i} ${LV[d.level].n.toLowerCase()}</span>` : '';
  const prev = d.history.length > 1 ? d.history[d.history.length - 2] : null;
  const gc = (k, x, y) => `<div><small>${k}</small><b>${x}</b><small>${y || '&nbsp;'}</small></div>`;
  const start = (() => {   // signal qachon boshlangan: kunlar 15 dan pastga tushgan birinchi sana
    const h = d.history; let s = null;
    for (let i = h.length - 1; i >= 0; i--) { if (h[i].days != null && h[i].days < 15) s = h[i].date; else break; }
    return s && s !== h[0].date ? s : null;
  })();
  const alts = {};
  d.items.forEach(x => (x.other || []).forEach(o => { alts[o.name] = (alts[o.name] || 0) + o.qty; }));
  const altList = Object.entries(alts).sort((a, b) => b[1] - a[1]).slice(0, 3);
  const short = d.items.filter(x => x.days != null && x.days < 7);
  host.innerHTML = `<button class="tchip back" id="qBack">‹ Orqaga</button>
    <div class="qdh"><h2>${esc(d.name)}${d.brand ? ` · ${esc(d.brand)}` : ''}</h2><div class="hint">${d.category ? esc(d.category) + ' · ' : ''}${snapNote(d.snap)}</div></div>
    <div class="qtot"><div class="r1"><span>${isW ? `Ombor${d.branches ? ` + uning ${d.branches} filiali` : ''}` : d.loc_type === 'b' ? 'Filial' : 'Hudud filiallari'}</span>${lv}</div>
      <div class="big">${t.days == null ? "Savdo yo'q" : dTxtK(t.days) + (isW ? ' omborda' : '')}</div>
      <div class="g3">${isW ? gc('Ombor', `${nf0.format(t.wh_stock)} dona`, prev ? `oldin ${nf0.format(prev.stock)}` : '')
        + gc('Filiallar', `${nf0.format(t.br_stock)} dona`, dTxtK(t.br_days))
        : gc('Qoldiq', `${nf0.format(t.br_stock)} dona`, prev ? `oldin ${nf0.format(prev.stock)}` : '')
          + gc('Omborida', `${nf0.format(t.wh_stock)} dona`, '')}
        ${gc('Savdo', `${nf1.format(t.sales_day || 0)} dona/kun`, d.accel && Math.abs(d.accel - 1) >= 0.1 ? `7 kunda ${d.accel > 1 ? '▲' : '▼'} ${nf0.format(Math.abs(Math.round((d.accel - 1) * 100)))}% · ≈ ${smoney(t.risk)}/kun` : `≈ ${smoney(t.risk)}/kun`)}</div></div>
    ${isW ? linkWarn(d.links) : ''}
    <div class="sec"><h2>Savdo sur'ati</h2><span class="hint">kunlik dona · 30 kun</span></div>
    <div class="card">${salesChart(d)}${start ? `<div class="hint">🟡 ${dm(start)} dan 15 kundan pastga tushgan</div>` : ''}</div>
    <div class="sec"><h2>SKU'lar</h2><span class="hint">${d.items.length} ta · kam qolgani tepada</span></div>
    ${d.items.length ? skuRows(d.items, d.loc_type) : `<div class="card"><div class="empty">SKU yo'q</div></div>`}
    ${short.length ? `<div class="card"><b>Nima qilish mumkin</b><div class="m2">${altList.length
      ? altList.map(([n, q]) => `• ${esc(n)}da shu SKU'lardan ${nf0.format(q)} dona bor → ko'chirish`).join('<br>')
      : "• Boshqa omborlarda ham yo'q → xarid buyurtmasi kerak"}</div></div>` : ''}`;
  $('qBack').onclick = closeDetail;
}
async function renderOverview(host) {
  const seq = ++QS.seq;
  if (!QS.ov) {
    host.innerHTML = `<div class="empty">Yuklanmoqda…</div>`;
    // og'ir qism (yo'lda/zakaz, amallar, kategoriyalar) alohida keladi — sahifa uni kutmay ochiladi
    QS.ex = null; QS.exWait = true; QS.hist = {};
    const tok = QS.exTok = {};
    api('stock/extra', {...stockFilters(), ...stockNorm()}).then(x => x, () => ({})).then(x => {
      if (tok !== QS.exTok) return;          // filtr o'zgargan — eski javob
      QS.exWait = false; QS.ex = x;
      if (QS.ov && QS.view === 'ov' && !QS.detail) {
        const f = document.activeElement && document.activeElement.id === 'qSrch', y = window.scrollY;
        renderOverview(host);
        window.scrollTo(0, y);
        if (f) { const i = $('qSrch'); if (i) { i.focus(); i.setSelectionRange(i.value.length, i.value.length); } }
      }
    });
    try {
      const d = await api('stock/overview', {...stockFilters(), ...stockNorm()});
      if (seq !== QS.seq) return;
      QS.ov = d;
    } catch (e) { host.innerHTML = `<div class="errbox">${esc(e.message)}</div>`; return; }
  }
  const d = QS.ov, t = d.total, x = QS.ex || {}, xt = x.total, xw = x.warehouses || {};
  if (!d.snap || (!d.snap.b && !d.snap.w)) { host.innerHTML = noStock(); return; }
  const gc = (k, v, y) => `<div><small>${k}</small><b>${v}</b><small>${y || '&nbsp;'}</small></div>`;
  const bar = days => `<span class="dbar"><i style="left:${Math.min(100, (days == null ? 100 : days / 60 * 100)).toFixed(0)}%"></i></span>`;
  const inc = xt && (xt.t + xt.o > 0 || x.ship_last);
  const incCell = inc ? gc('🚚 Kelayotgan', `${nf0.format(xt.t + xt.o)} dona`, `bilan ${dTxtK(xt.days_in)}`) : gc('OOS', nf0.format(t.oos), 'filial×SKU');
  // omborlar: tartib
  const wsort = QS.wsort || 'days';
  const wk = w => { const z = xw[w.id] || {}; return z.t + z.o > 0 ? z.days_in : w.days; };
  const whs = [...d.warehouses].sort((a, b) => wsort === 'name' ? (a.name || '').localeCompare(b.name || '')
    : wsort === 'oos' ? (b.oos - a.oos) || ((xw[b.id] || {}).risk || 0) - ((xw[a.id] || {}).risk || 0)
    : (wk(a) ?? 1e9) - (wk(b) ?? 1e9));
  const whPill = w => {
    const z = xw[w.id]; if (!z) return dPill(w.days);
    if (z.t + z.o > 0) return `<span class="qp ${dCls(z.days_in)}">kelgani bilan ${dTxtK(z.days_in)}</span>`;
    return `<span class="qp ${dCls(w.days)}">${dTxtK(w.days)}${w.days != null && w.days < 15 ? " · kelayotgani yo'q" : ''}</span>`;
  };
  const whCard = w => { const z = xw[w.id];
    return `<button class="li can qw" data-w="${w.id}"><span class="r1"><span class="n">🏬 ${esc(w.name)}</span><span class="v">${MQ() ? nf0.format(w.stock + w.br_stock) + ' dona' : smoney(w.value)}</span></span>
      <span class="m">${whPill(w)}<span>omborda <b>${nf0.format(w.stock)}</b></span>${z ? `<span>🚚 yo'lda <b>${nf0.format(z.t)}</b></span><span>📝 zakazda <b>${nf0.format(z.o)}</b></span>` : ''}</span>
      <span class="m"><span>filiallarda ${dTxtK(w.br_days)}</span><span>OOS ${nf0.format(w.oos)}</span></span>
      <span class="m"><span>${esc(w.regions.join(', '))}</span></span>${bar(z && z.t + z.o > 0 ? z.days_in : w.days)}</button>`; };
  host.innerHTML = `${linkWarn(d.links)}
    <div class="qsrch"><input id="qSrch" class="pkin" type="search" placeholder="🔍 SKU qidirish: model yoki ID" value="${esc(QS.q || '')}" autocomplete="off"><button class="x" id="qSrchX" aria-label="Yopish">✕</button></div>
    <div id="qSr"></div>
    <div id="qOv">
    <div class="hint qsnap">${snapNote(d.snap)}${x.ship_last ? ` · Artel jo'natmalari ${dm(x.ship_last)} gacha` : ''}</div>
    <div class="qk4">
      <div class="c w"><div><span>Jami qoldiq</span><b>${MQ() ? nf0.format(t.br_stock + t.wh_stock) : smoney(t.br_value + t.wh_value)}</b><span>${MQ() ? 'dona' : nf0.format(t.br_stock + t.wh_stock) + ' dona'}</span></div>
        <div><span>🏪 Filiallar</span><b>${MQ() ? nf0.format(t.br_stock) : smoney(t.br_value)}</b><span>${MQ() ? smoney(t.br_value) : nf0.format(t.br_stock) + ' dona'}</span></div>
        <div><span>🏬 Omborlar</span><b>${MQ() ? nf0.format(t.wh_stock) : smoney(t.wh_value)}</b><span>${MQ() ? smoney(t.wh_value) : nf0.format(t.wh_stock) + ' dona'}</span></div></div>
      <div class="c"><span>Kunga yetadi</span><b>${t.days == null ? '—' : nf0.format(Math.round(t.days)) + ' kun'}</b><span>30 kun savdosiga</span></div>
      <button class="c r" id="qK3"><span>Tugadi · tugayapti</span><b id="qK3v">${QS.sigN ? nf0.format(QS.sigN[0] || 0) + ' · ' + nf0.format(QS.sigN[1] || 0) : '…'}</b><span>Signal'da ›</span></button>
      <div class="c"><span>${inc ? '🚚 Kelayotgan' : '🚫 OOS'}</span><b>${inc ? nf0.format(xt.t + xt.o) : nf0.format(t.oos)}</b><span>${inc ? `bilan ${dTxtK(xt.days_in)}` : 'filial×SKU'}</span></div>
    </div>
    <div class="qhin qhc" id="qHist"></div>
    <div class="qfl">
    ${actBlock(x.lists, x.actions, x.zakaz_days)}
    ${catBlock(x.cats)}
    ${foldSec('wh', 'Omborlar', `${whs.length} ta${whs.length ? ' · ' + whs.map(w => esc((w.name || '').replace(/ омбори$/, ''))).join(', ') : ''}`,
      `<div class="qwsr"><span class="hint">o'z filiallari savdosiga</span><select id="qWs" class="qws" aria-label="Omborlar tartibi">${[['days', '↕ kunga yetadi'], ['oos', '↕ OOS / xavf'], ['name', '↕ nomi']].map(([k, l]) => `<option value="${k}" ${wsort === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      ${whs.map(whCard).join('')}
      ${whs.length ? `<div class="qwx"><select id="qWx" class="pkin" aria-label="Ombor">${whs.length > 1 ? `<option value="">📦 Hamma omborlar</option>` : ''}${whs.map(w => `<option value="${w.id}">${esc(w.name)}</option>`).join('')}</select><button class="btn ghost" id="qWxB">⬇ Excel</button></div>
        <div class="hint">Excel botga yuboriladi. Bitta ombor — SKU qatorlari, ustunlar — filiallar qoldig'i; «Hamma omborlar» — har ombor alohida varaqda va bitta umumiy varaq (Ombor ustuni bilan).</div>` : ''}`)}
    ${foldSec('reg', 'Hududlar', `${d.regions.length} ta · filial qoldig'i, kam qolgani tepada`,
      d.regions.map(r => `<button class="li can qr" data-r="${r.id}"><span class="r1"><span class="n">${esc(r.name)}</span><span class="v">${MQ() ? nf0.format(r.stock) + ' dona' : smoney(r.value)}</span></span>
      <span class="m">${dPill(r.days)}<span><b>${nf0.format(r.stock)}</b> dona</span><span>${r.branches} filial</span><span>OOS ${nf0.format(r.oos)}</span></span>${bar(r.days)}</button>`).join(''))}
    </div>
    <button class="btn mxzx" id="qShb">📋 Shablon (Excel botga)</button>
    <div class="hint">«${esc(cat().name || "")}» bo'yicha. SKU bo'yicha: status (matritsa), kirim narxi, Доп%, net narx va 5 ombor kesimida — ombor / filial qoldig'i, qoldig'i bor va matritsasida bor filial soni. Botda — /shablon.</div>
    <p class="foot">Filiallar — tannarxda (Kirim So'm), omborlar qoldig'i — «A сектор» narxi × kurs (${nf0.format(d.rate || 0)}). Necha kunga yetadi — qoldiq ÷ 30 kunlik o'rtacha savdo. «Kelgani bilan» — omborda + yo'lda + ochiq zakaz (Artel jo'natmalari) ÷ shu ombor filiallarining kunlik savdosi; belgi qizil bo'lsa — kelayotgan tovar ham yo'q. «🚚 Kelayotgan» — yo'lda + ochiq zakaz, «bilan N kunga» — ular kelgandan keyin jami qoldiq necha kunga yetadi.</p>
    </div>`;
  host.querySelectorAll('[data-list]').forEach(b => b.onclick = () => openDetail({list: b.dataset.list}));
  host.querySelectorAll('.qw').forEach(b => b.onclick = () => openDetail({loc_type: 'w', loc_id: +b.dataset.w}));
  host.querySelectorAll('.qr').forEach(b => b.onclick = () => openDetail({loc_type: 'region', loc_id: +b.dataset.r}));
  qTreeWire(host);
  $('qWs').onchange = e => { QS.wsort = e.target.value; renderOverview(host); };
  const wx = $('qWxB'); if (wx) wx.onclick = () => stockWhExport(wx, $('qWx').value ? +$('qWx').value : null);
  const sb = $('qShb'); if (sb) sb.onclick = async () => { const t0 = sb.textContent; sb.disabled = true; sb.textContent = '⏳ Tayyorlanmoqda…';
    try { const r = await api('stock/shablon', stockFilters()); sb.textContent = `✅ Botga yuborildi (${nf0.format(r.n)} SKU)`; }
    catch (e) { sb.textContent = '❌ ' + e.message; }
    setTimeout(() => { sb.disabled = false; sb.textContent = t0; }, 4000); };
  stockHist($('qHist'), {}, null, true);       // jami qoldiq ostida — doim ochiq
  foldWire(host);
  const k3 = $('qK3'); if (k3) k3.onclick = () => { QS.view = 'sig'; QS.detail = null; renderStock(); syncBack(); window.scrollTo(0, 0); };
  if (!QS.sigN) sigCountLoad();
  srchWire(host);
  if (QS.q && QS.q.length >= 2) stockSearch();
}
// ---------------------------------------------------------------- yig'iladigan bo'limlar (holati telefon xotirasida)
// sukut — hammasi yopiq (qFold2: avvalgi «Bugun qilinadiganlar ochiq» holati eslab qolinmaydi)
const QFOLD = (() => { try { const v = JSON.parse(localStorage.getItem('qFold2') || 'null'); return new Set(Array.isArray(v) ? v : []); } catch (e) { return new Set(); } })();
function foldSec(key, title, sum, body) {
  const open = QFOLD.has(key);
  return `<button class="sec qfold" data-fold="${key}" aria-expanded="${open}"><h2><span class="ar">${open ? '▾' : '▸'}</span> ${title}</h2><span class="hint">${sum || ''}</span></button>
    <div class="qfb" data-fb="${key}" ${open ? '' : 'hidden'}>${body}</div>`;
}
function foldWire(host, onOpen) {
  host.querySelectorAll('[data-fold]').forEach(b => b.onclick = () => {
    const k = b.dataset.fold, box = host.querySelector(`[data-fb="${k}"]`), open = !QFOLD.has(k);
    open ? QFOLD.add(k) : QFOLD.delete(k);
    try { localStorage.setItem('qFold2', JSON.stringify([...QFOLD])); } catch (e) {}
    box.hidden = !open; b.setAttribute('aria-expanded', open); b.querySelector('.ar').textContent = open ? '▾' : '▸';
    if (open && onOpen) onOpen(k);
  });
}
// ---------------------------------------------------------------- ✅ Bugun qilinadiganlar
const ACT_T = {zakaz: '🔴 Zakaz kerak', send: '🚚 Ombordan yuborish', move: "↔️ Filialdan filialga", oos: '🚫 OOS',
               over: '📈 Ortiqcha qoldiq', idle: '💤 Harakatsiz qoldiq'};
function actBlock(l, a, zd) {
  if (!l && !a) return QS.exWait ? foldSec('act', '✅ Bugun qilinadiganlar', 'hisoblanmoqda…', `<div class="card"><div class="empty">Hisoblanmoqda…</div></div>`) : '';
  const row = (k, h, v1, v2) => `<button class="r" data-list="${k}"><span class="a"><b>${ACT_T[k]}</b><span class="h">${h}</span></span><span class="v">${v1}<span class="h">${v2}</span></span></button>`;
  const rs = [];
  if (a) rs.push(row('zakaz', `kelayotgani bilan ham ${zd || 15} kundan kamga yetadi`, `${nf0.format(a.zakaz.positions)} poz`,
    a.zakaz.positions ? (MQ() ? `taklif ${nf0.format(a.zakaz.need)} dona` : `≈ ${smoney(a.zakaz.risk)}/kun xavf`) : '👍'));
  if (l) rs.push(row('send', `omborda bor, filialda ${QS.td} kundan kamga yetadi`, `${nf0.format(l.send.positions)} poz`, `${nf0.format(l.send.qty)} dona`));
  if (a) rs.push(row('move', "omborda yo'q — bir filialda ortiqcha, boshqasida kam", `${nf0.format(a.move.positions)} poz`, `${nf0.format(a.move.qty)} dona`));
  if (a) rs.push(row('oos', 'filialda 0, 30 kunda sotilgan', nf0.format(a.oos.positions), MQ() ? 'filial×SKU' : `≈ ${smoney(a.oos.risk)}/kun`));
  if (l) rs.push(row('over', '&gt; 90 kunga yetadi', MQ() ? `${nf0.format(l.over.qty || 0)} dona` : smoney(l.over.value), `${nf0.format(l.over.positions)} poz`));
  if (l) rs.push(row('idle', '60 kun sotuvsiz', MQ() ? `${nf0.format(l.idle.qty || 0)} dona` : smoney(l.idle.value), `${nf0.format(l.idle.positions)} poz`));
  const sum = a ? `zakaz ${nf0.format(a.zakaz.positions)} · OOS ${nf0.format(a.oos.positions)}` : (l ? `yuborish ${nf0.format(l.send.positions)}` : '');
  return foldSec('act', '✅ Bugun qilinadiganlar', sum, `<div class="qact">${rs.join('')}</div>`);
}
// ---------------------------------------------------------------- kategoriyalar bo'yicha qoldiq
function catBlock(cs) {
  if (!cs && QS.exWait) return foldSec('cat', 'Kategoriyalar', 'hisoblanmoqda…', `<div class="card"><div class="empty">Hisoblanmoqda…</div></div>`);
  if (!cs || !cs.length) return '';
  const T = cs.reduce((t, c) => ({br: t.br + c.br, wh: t.wh + c.wh, bv: t.bv + (c.br_value || 0), wv: t.wv + (c.wh_value || 0)}), {br: 0, wh: 0, bv: 0, wv: 0});
  const body = `<div class="qthd"><span class="gsw" id="qtM">${[['cat', 'Kategoriya'], ['brand', 'Brend'], ['sku', 'Tovar']].map(([k, l]) => `<button data-m="${k}" aria-pressed="${QT.mode === k}">${l}</button>`).join('')}</span></div>
    <div id="qTree"><div class="card"><div class="empty">Yuklanmoqda…</div></div></div>
    <div class="hint">Kategoriya → brend → tovar. Filialda — tannarxda, omborda — A narx × kurs; «kunga» — filial + ombor qoldig'i ÷ kunlik savdo. Tovar qatorida — kirim narxi (1 dona, filial tannarxi ÷ kurs) va A narx; bossangiz — kirim narxi tafsiloti va qoldiq.</div>`;
  return foldSec('cat', cs.length > 1 ? 'Kategoriyalar' : 'Brend va tovarlar', `${cs.length > 1 ? cs.length + ' ta · ' : ''}filial ${MQ() ? nf0.format(T.br) : smoney(T.bv)} · ombor ${MQ() ? nf0.format(T.wh) : smoney(T.wv)}`, body);
}
// Kategoriya → Brend → Tovar daraxti (/api/stock/skus): ma'lumot bir marta olinadi, guruhlash — shu yerda
const QT = {mode: 'cat', open: new Set(), lim: {}, d: null, key: null, seq: 0};
function qtDays(st, q30, q7) {           // api_stock._days_eff bilan bir xil
  const d30 = q30 > 0 ? st / (q30 / 30) : null;
  if (q7 >= 3) { const d7 = st / (q7 / 7); return d30 == null ? d7 : Math.min(d30, d7); }
  return d30;
}
async function qTree() {
  const box = $('qTree'); if (!box) return;
  const F = stockFilters(), key = JSON.stringify(F);
  if (!QT.d || QT.key !== key) {
    const seq = ++QT.seq;
    try { const d = await api('stock/skus', F); if (seq !== QT.seq) return; QT.d = d; QT.key = key; QT.open.clear(); QT.lim = {}; }
    catch (e) { box.innerHTML = `<div class="errbox">${esc(e.message)}</div>`; return; }
  }
  qTreeDraw();
}
function qTreeDraw() {
  const box = $('qTree'); if (!box || !QT.d) return;
  const R = QT.d.rows, q = MQ();
  if (!R.length) { box.innerHTML = `<div class="card"><div class="empty">Qoldiq yo'q</div></div>`; return; }
  const nz = () => ({bq: 0, bv: 0, wq: 0, wv: 0, q30: 0, q7: 0, n: 0});
  const add = (g, r) => { g.bq += r[4]; g.bv += r[5]; g.wq += r[6]; g.wv += r[7]; g.q30 += r[8]; g.q7 += r[9]; g.n++; };
  const grp = (rows, f) => { const M = new Map(); for (const r of rows) { const k = f(r); const g = M.get(k) || {k, ...nz(), rows: []}; add(g, r); g.rows.push(r); M.set(k, g); } return [...M.values()]; };
  const val = g => (q ? g.bq + g.wq : g.bv + g.wv);
  const sortG = a => a.sort((x, y) => val(y) - val(x));
  const sortR = a => a.slice().sort((x, y) => (q ? y[4] + y[6] - x[4] - x[6] : y[5] + y[7] - x[5] - x[7]));
  const cell = (qq, v) => (q ? `<b>${nf0.format(qq)}</b><small>${qq ? smoney(v) : '—'}</small>` : `<b>${qq ? smoney(v) : '—'}</b><small>${nf0.format(qq)} dona</small>`);
  const days = g => { const d = qtDays(g.bq + g.wq, g.q30, g.q7); return `<span class="qp ${dCls(d)}">${d == null ? '—' : nf0.format(Math.round(d))}</span>`; };
  const gRow = (g, k, lvl, sub) => { const op = QT.open.has(k);
    return `<button class="cg qt l${lvl}" data-qt="${esc(k)}"><span><b>${op ? '▾' : '▸'} ${esc(g.k)}</b>${sub ? `<span class="hint">${sub}</span>` : ''}</span><span>${cell(g.bq, g.bv)}</span><span>${cell(g.wq, g.wv)}</span><span>${days(g)}</span></button>`; };
  const sRow = (r, lvl) => { const g = {bq: r[4], bv: r[5], wq: r[6], wv: r[7], q30: r[8], q7: r[9]};
    const pr = [r[10] != null ? `kirim $${nf0.format(r[10])}` : '', r[11] != null ? `A $${nf0.format(r[11])}` : ''].filter(Boolean).join(' · ');
    return `<button class="cg qt l${lvl} sku" data-qs="${r[0]}"><span><span class="qtn">${esc(r[3])}</span>${pr ? `<span class="kn">${pr}</span>` : ''}</span><span>${cell(g.bq, g.bv)}</span><span>${cell(g.wq, g.wv)}</span><span>${days(g)}</span></button>`; };
  const skus = (rows, k, lvl) => { const lim = QT.lim[k] || 30, rs = sortR(rows);
    return rs.slice(0, lim).map(r => sRow(r, lvl)).join('') + (rs.length > lim ? `<button class="cg qtmore" data-qm="${esc(k)}">yana ${rs.length - lim} ta SKU</button>` : ''); };
  const brands = (rows, k0, lvl) => sortG(grp(rows, r => r[2])).map(b => { const k = k0 + '|b:' + b.k;
    return gRow(b, k, lvl, `${b.n} SKU`) + (QT.open.has(k) ? skus(b.rows, k, lvl + 1) : ''); }).join('');
  const cats = grp(R, r => r[1]);
  let body;
  if (QT.mode === 'sku') body = skus(R, 'all', 1);
  else if (QT.mode === 'brand' || cats.length === 1) body = brands(R, 'B', 1);
  else body = sortG(cats).map(c => { const k = 'c:' + c.k;
    return gRow(c, k, 1, '') + (QT.open.has(k) ? brands(c.rows, k, 2) : ''); }).join('');
  const T = nz(); R.forEach(r => add(T, r));
  box.innerHTML = `<div class="qcg qtree"><div class="cg h"><span>${{cat: 'Kategoriya / brend / tovar', brand: 'Brend / tovar', sku: `Tovar · ${R.length} SKU`}[QT.mode]}</span><span>Filialda</span><span>Omborda</span><span>kunga</span></div>
    ${body}<div class="cg tot"><span><b>Jami</b></span><span>${cell(T.bq, T.bv)}</span><span>${cell(T.wq, T.wv)}</span><span>${days(T)}</span></div></div>`;
  box.querySelectorAll('[data-qt]').forEach(b => b.onclick = () => { const k = b.dataset.qt; QT.open.has(k) ? QT.open.delete(k) : QT.open.add(k); qTreeDraw(); });
  box.querySelectorAll('[data-qm]').forEach(b => b.onclick = () => { const k = b.dataset.qm; QT.lim[k] = (QT.lim[k] || 30) + 50; qTreeDraw(); });
  box.querySelectorAll('[data-qs]').forEach(b => b.onclick = () => qCard(+b.dataset.qs));
}
function qTreeWire(host) {
  host.querySelectorAll('#qtM [data-m]').forEach(b => b.onclick = () => {
    QT.mode = b.dataset.m; QT.open.clear();
    host.querySelectorAll('#qtM [data-m]').forEach(x => x.setAttribute('aria-pressed', x.dataset.m === QT.mode));
    qTreeDraw();
  });
  qTree();
}
// Tovar varag'i: kirim narxi (/api/stock/sku_card) + qoldiq (qidiruv natijasi, ID bo'yicha)
async function qCard(pid) {
  const h = openSheetBox('Yuklanmoqda…', `<div class="empty">Yuklanmoqda…</div>`);
  let c, sr;
  try { [c, sr] = await Promise.all([api('stock/sku_card', {...stockFilters(), pid}), api('stock/search', {...stockFilters(), q: String(pid), all: true})]); }
  catch (e) { h.querySelector('.sbody').innerHTML = `<div class="errbox">${esc(e.message)}</div>`; return; }
  if (!$('sheetHost').firstChild) return;
  const x = (sr.items || []).find(i => i.pid === pid);
  const pc = (a, b) => (a && b ? `${a >= b ? '+' : ''}${nf0.format((a / b - 1) * 100)}%` : '');
  const kv = (l, v, s) => `<div><span>${l}</span><b>${v}</b><span>${s || ''}</span></div>`;
  const last = c.last, shortW = n => (n || '').replace(/ омбори$/, '');
  const prices = `<div class="sec"><h2>💵 Kirim narxi (1 dona)</h2></div><div class="qkv">
      ${kv("Filial tannarxi (o'rtacha)", c.cost_usd != null ? '$' + nf0.format(c.cost_usd) : '—', c.cost_uzs ? `${nf0.format(c.cost_uzs)} so'm · kurs ${nf0.format(c.rate || 0)}` : 'filiallarda qoldiq yo\'q')}
      ${kv('Oxirgi kirim', last && last.usd != null ? '$' + nf0.format(last.usd) : '—', last ? `${dm(last.date)} · ${esc(shortW(last.wh))}${last.sup ? ' · ' + esc(last.sup) : ''}` : "kirim ma'lumoti yo'q")}
      ${kv('A narx (ombor fayli)', c.a_usd != null ? '$' + nf0.format(c.a_usd) : '—', c.a_usd && (c.cost_usd || (last && last.usd)) ? `kirimdan ${pc(c.a_usd, c.cost_usd || last.usd)}` : (c.a_usd ? '' : 'omborlarda qoldiq yo\'q'))}
      ${kv("Sotuv narxi (30 kun, o'rtacha)", c.price_uzs ? nf0.format(c.price_uzs) : '—', c.price_uzs && c.cost_uzs ? `tannarxdan ${pc(c.price_uzs, c.cost_uzs)}` : (c.price_uzs ? "so'm" : "30 kunda savdo yo'q"))}</div>`;
  const rec = c.rec.length ? `<div class="sec"><h2>Kirimlar (oxirgi 60 kun)</h2></div><table class="qtb"><tr><th>Sana</th><th>Ombor</th><th>Dona</th><th>$/dona</th></tr>
      ${c.rec.map(r => `<tr><td>${dm(r[0])}</td><td>${esc(shortW(r[1]))}</td><td>${nf0.format(r[3])}</td><td>${r[4] != null ? nf0.format(r[4]) : '—'}</td></tr>`).join('')}</table>` : '';
  const stock = x ? `<div class="sec"><h2>📦 Qoldiq</h2></div><div class="qkv">
      ${kv('Filiallarda', `${nf0.format(x.br)} dona`, `${x.nb} filial${x.oos ? ` · OOS ${x.oos}` : ''}`)}
      ${kv('Omborlarda', `${nf0.format(x.wh)} dona`, x.whs.filter(w => w.qty).map(w => `${esc(shortW(w.name))} ${nf0.format(w.qty)}`).join(' · ') || "yo'q")}</div>
      <div class="hint">Savdo ${nf1.format(x.sd || 0)} dona/kun · kunga yetadi ${x.days == null ? '—' : nf0.format(Math.round(x.days))}${x.t + x.o ? ` · 🚚 yo'lda ${nf0.format(x.t)} · 📝 zakazda ${nf0.format(x.o)}` : ''}</div>
      <span class="qbtn2"><button id="qcB">Filiallar ro'yxati ›</button><button id="qcH">Dinamika ›</button></span>` : '';
  h.querySelector('#shT').textContent = c.name;
  h.querySelector('.sbody').innerHTML = `<div class="hint">ID ${pid} · ${esc(c.cat)} · ${esc(c.brand || '')} · qoldiq ${dm(c.snap.b || c.snap.w)}</div>${prices}${rec}${stock}
    <div class="hint">Filial tannarxi — filial qoldig'i faylidagi tannarx ÷ dona (kirim narxi × kurs). Oxirgi kirim — omborga kirim faylidan. A narx — ombor qoldig'i faylidan. Sotuv narxi — 30 kunlik savdo ÷ dona.</div>`;
  const b = $('qcB'); if (b) b.onclick = () => openSheetBox(esc(x.name), `<div class="qact">${x.branches.map(br => `<div class="r"><span class="a"><b>${esc(br.name)}</b><span class="h">${esc(br.region || '')} · ${esc(shortW(br.wh))} · ${nf1.format(br.sd || 0)} dona/kun</span></span>
      <span class="v">${nf0.format(br.qty)} dona<span class="h">${br.oos ? '<span class="qp lo">OOS</span>' : dTxtK(br.days)}</span></span></div>`).join('') || `<div class="empty">Filiallarda yo'q</div>`}</div>`);
  const hh = $('qcH'); if (hh) hh.onclick = () => { const s2 = openSheetBox(esc(x.name), `<section class="dyn mxdaily" id="qHistS"></section>`); stockHist(s2.querySelector('#qHistS'), {product_ids: [x.pid]}, 'p' + x.pid); };
}
// ---------------------------------------------------------------- qoldiq dinamikasi
async function stockHist(box, extra, key, compact) {
  if (!box) return;
  const hd = QS.hd || 30, ck = (key || 'all') + '|' + hd;
  QS.hist = QS.hist || {};
  const draw = () => {
    box.innerHTML = compact ? `<div class="qhh"><span class="t">📈 Dinamika</span><span class="cg"></span><div class="seg mini">${[30, 90].map(k => `<button data-qhd="${k}" aria-pressed="${hd === k}">${k} kun</button>`).join('')}</div></div>
      <div class="chartwrap"><div class="empty">${QS.hist[ck] ? '' : 'Yuklanmoqda…'}</div></div>` : `<div class="sh"><h2>Qoldiq dinamikasi</h2><div class="seg mini">${[30, 90].map(k => `<button data-qhd="${k}" aria-pressed="${hd === k}">${k} kun</button>`).join('')}</div></div>
      <div class="chartwrap"><div class="empty">${QS.hist[ck] ? '' : 'Yuklanmoqda…'}</div></div>`;
    box.querySelectorAll('[data-qhd]').forEach(b => b.onclick = () => { const k = +b.dataset.qhd; if (k === QS.hd) return; QS.hd = k; stockHist(box, extra, key, compact); });
  };
  draw();
  if (!QS.hist[ck]) {
    try { QS.hist[ck] = await api('stock/hist', {...stockFilters(), ...extra, days: hd}); }
    catch (e) { box.querySelector('.chartwrap').innerHTML = `<div class="errbox">${esc(e.message)}</div>`; return; }
    if ((QS.hd || 30) !== hd || !box.isConnected) return;
  }
  const h = QS.hist[ck], ds = h.dates || [];
  const cw = box.querySelector('.chartwrap');
  if (ds.length < 2) { cw.innerHTML = `<div class="empty">Dinamika uchun kamida 2 kunlik qoldiq kerak${ds.length ? ` — hozir ${dm(ds[0].date)} dagi bitta fayl bor` : ''}. Qoldiq fayllari har kuni yuklansa, grafik to'lib boradi.</div>`; return; }
  const q = MQ(), dates = ds.map(r => r.date);
  const line = ds.map(r => q ? r.bq + r.wq : (USD() && META.fx_rate ? (r.bv + r.wv) / META.fx_rate : r.bv + r.wv));
  const bars = ds.map(r => r.sq);                       // savdo — doim dona (o'ng o'q)
  const mx = Math.max(...line), sc = q ? [1, ''] : mx >= 1e9 ? [1e9, ' mlrd'] : mx >= 1e6 ? [1e6, ' mln'] : mx >= 1e3 ? [1e3, ' ming'] : [1, ''];
  const f0 = ds[0], f1 = ds[ds.length - 1], v0 = line[0], v1 = line[line.length - 1];
  const ch = v0 ? Math.round((v1 / v0 - 1) * 100) : null;
  const fv = v => q ? nf0.format(Math.round(v)) : money(v);
  if (compact) {
    box.querySelector('.cg').innerHTML = `${ch == null ? '' : `<b class="${ch > 0 ? 'up' : ch < 0 ? 'dn' : ''}">${ch > 0 ? '+' : ''}${nf0.format(ch)}%</b>`}${h.sales_chg == null ? '' : ` · savdo ${h.sales_chg > 0 ? '+' : ''}${nf0.format(h.sales_chg)}%`}`;
    mxChart(cw, {dates, line, bars, area: true, h: 120, label: 'Qoldiq dinamikasi', fmtAx: t => nf1.format(t / sc[0]).replace(/,0$/, ''),
      tip: i => `<b>${dm(dates[i])}</b> · qoldiq ${fv(line[i])}${q ? ' dona' : ''}<br>filial ${nf0.format(ds[i].bq)} · ombor ${nf0.format(ds[i].wq)} dona<br>savdo ${nf0.format(bars[i])} dona${q ? '' : ' · ' + smoney(ds[i].sa)}`});
    cw.insertAdjacentHTML('afterend', `<div class="qhl"><span><i style="background:var(--accent)"></i>qoldiq${q ? '' : ', ' + (sc[1].trim() ? sc[1].trim() + ' ' : '') + (USD() ? '$' : "so'm")}${h.no_wh ? ' (filiallar)' : ''}</span><span><i style="background:var(--bad);opacity:.35"></i>savdo, dona/kun</span><span>${dm(f0.date)} ${fv(v0)} → ${dm(f1.date)} ${fv(v1)}</span></div>`);
    return;
  }
  box.querySelector('.sh').insertAdjacentHTML('afterend', `<div class="legend"><span><i style="background:var(--accent)"></i>qoldiq, ${q ? 'dona' : (sc[1].trim() ? sc[1].trim() + ' ' : '') + (USD() ? '$' : "so'm")}${h.no_wh ? ' (faqat filiallar)' : ''}</span><span><i style="background:var(--bad);opacity:.35;height:8px"></i>savdo, dona/kun</span></div>`);
  mxChart(cw, {dates, line, bars, area: true, label: 'Qoldiq dinamikasi', fmtAx: t => nf1.format(t / sc[0]).replace(/,0$/, ''),
    tip: i => `<b>${dm(dates[i])}</b> · qoldiq ${fv(line[i])}${q ? ' dona' : ''}<br>filial ${nf0.format(ds[i].bq)} · ombor ${nf0.format(ds[i].wq)} dona<br>savdo ${nf0.format(bars[i])} dona${q ? '' : ' · ' + smoney(ds[i].sa)}`});
  cw.insertAdjacentHTML('afterend', `<div class="mini3"><div>${dm(f0.date)}<b>${fv(v0)}</b>${q ? 'dona' : '&nbsp;'}</div><div>${dm(f1.date)}<b>${fv(v1)}</b>${q ? 'dona' : '&nbsp;'}</div>
    <div>o'zgarish<b class="${ch > 0 ? '' : 'bad'}">${ch == null ? '—' : (ch > 0 ? '+' : '') + nf0.format(ch) + '%'}</b>${h.sales_chg == null ? '&nbsp;' : `savdo ${h.sales_chg > 0 ? '+' : ''}${nf0.format(h.sales_chg)}%`}</div>
    <div>savdo ${h.days}k<b>${q ? nf0.format(Math.round((h.sales_day || 0) * h.days)) : smoney((h.sales_amt_day || 0) * h.days)}</b>${q ? `≈ ${nf1.format(h.sales_day || 0)}/kun` : `${nf0.format(Math.round((h.sales_day || 0) * h.days))} dona`}</div></div>
    <div class="hint">Qoldiq — har kungi filial + ombor fayllaridan (fayl bo'lmagan kunda oldingisi). Savdo — shu davrdagi jami (dona / summa); o'zgarishi — davrning ikkinchi yarmi birinchisiga nisbatan.</div>`);
}
// ---------------------------------------------------------------- SKU qidiruvi
function srchWire(host) {
  const i = $('qSrch'); if (!i) return;
  let tm = null;
  i.oninput = () => { clearTimeout(tm); tm = setTimeout(() => { QS.q = i.value.trim(); QS.sr = null; QS.srOpen = null; QS.srAll = false; stockSearch(); }, 400); };
  i.onkeydown = e => { if (e.key === 'Enter') { clearTimeout(tm); QS.q = i.value.trim(); QS.sr = null; stockSearch(); i.blur(); } };
  const x = $('qSrchX'); if (x) x.onclick = () => { QS.q = ''; QS.sr = null; renderOverview(host); };
}
async function stockSearch() {
  const box = $('qSr'), ov = $('qOv'); if (!box) return;
  const q = QS.q || '';
  if (q.length < 2) { box.innerHTML = ''; if (ov) ov.hidden = false; return; }
  if (ov) ov.hidden = true;
  if (!QS.sr || QS.sr.q !== q || QS.sr.all !== !!QS.srAll) {
    box.innerHTML = `<div class="empty">Qidirilmoqda…</div>`;
    try { const r = await api('stock/search', {...stockFilters(), q, all: !!QS.srAll}); if (QS.q !== q) return; QS.sr = r; QS.sr.all = !!QS.srAll; }
    catch (e) { box.innerHTML = `<div class="errbox">${esc(e.message)}</div>`; return; }
  }
  const r = QS.sr, shortW = n => (n || '').replace(/ омбори$/, '');
  const zBtn = r.zero ? `<button class="more" id="qSrAll">${QS.srAll ? `Qoldig'i yo'qlarini yashirish (${r.zero})` : `+ qoldig'i yo'q yana ${r.zero} ta tovar — ko'rsatish`}</button>` : '';
  const zWire = () => { const z = $('qSrAll'); if (z) z.onclick = () => { QS.srAll = !QS.srAll; QS.srOpen = null; stockSearch(); }; };
  if (!r.items.length) { box.innerHTML = `<div class="card"><div class="empty">«${esc(q)}» bo'yicha ${r.zero ? "qoldig'i bor tovar yo'q" : 'tovar topilmadi (tanlangan kategoriya / filtr ichida)'}</div>${zBtn}</div>`; zWire(); return; }
  box.innerHTML = `<div class="sec"><h2>🔍 «${esc(q)}»</h2><span class="hint">${r.items.length} ta tovar</span></div><div class="qact">${r.items.map(x => {
    const open = QS.srOpen === x.pid;
    const whl = x.whs.map(w => `${esc(shortW(w.name))} ${nf0.format(w.qty)}${w.t ? ` · 🚚 ${nf0.format(w.t)}` : ''}${w.o ? ` · 📝 ${nf0.format(w.o)}` : ''}`).join(' | ');
    const top = x.branches.filter(b => b.qty > 0).slice(0, 6).map(b => `${esc(b.name.replace(/ filiali$/, ''))} ${nf0.format(b.qty)}`).join(' · ');
    return `<button class="r" data-sp="${x.pid}"><span class="a"><b>${esc(x.name)}</b><span class="h">ID ${x.pid} · jami ${nf0.format(x.stock)} dona${x.t + x.o ? ` · 🚚 ${nf0.format(x.t)} · 📝 ${nf0.format(x.o)}` : ''}${x.oos ? ` · OOS ${x.oos} filial` : ''}</span></span><span class="v">${dPill(x.days)}</span></button>
      ${open ? `<div class="r sub"><span class="a"><span class="h">Omborlar: ${whl || "yo'q"}</span>
        <span class="h">Filiallar (${x.nb} tasida bor${x.oos ? `, ${x.oos} tasida 0` : ''}): ${top || '—'}${x.nb > 6 ? ' …' : ''}</span>
        <span class="h">Savdo ${nf1.format(x.sd || 0)} dona/kun · filiallarda ${nf0.format(x.br)} · omborlarda ${nf0.format(x.wh)}</span>
        <span class="qbtn2"><button data-sk="${x.pid}">💵 Kirim narxi ›</button><button data-sb="${x.pid}">Filiallar ro'yxati ›</button><button data-sh="${x.pid}">Dinamika ›</button></span></span></div>` : ''}`;
  }).join('')}${zBtn}</div><p class="foot">Qidiruv — tanlangan kategoriya va filtr ichida; model nomining bir qismi yoki tovar ID. Qoldig'i bor (filial yoki omborda) tovarlar ko'rsatiladi${r.zero ? ", qoldig'i yo'qlari — pastdagi tugma bilan" : ''}.</p>`;
  zWire();
  box.querySelectorAll('[data-sp]').forEach(b => b.onclick = () => { const k = +b.dataset.sp; QS.srOpen = QS.srOpen === k ? null : k; stockSearch(); });
  box.querySelectorAll('[data-sk]').forEach(b => b.onclick = () => qCard(+b.dataset.sk));
  box.querySelectorAll('[data-sb]').forEach(b => b.onclick = () => {
    const x = r.items.find(i => i.pid === +b.dataset.sb);
    openSheetBox(esc(x.name), `<div class="qact">${x.branches.map(br => `<div class="r"><span class="a"><b>${esc(br.name)}</b><span class="h">${esc(br.region || '')} · ${esc(shortW(br.wh))} · ${nf1.format(br.sd || 0)} dona/kun</span></span>
      <span class="v">${nf0.format(br.qty)} dona<span class="h">${br.oos ? '<span class="qp lo">OOS</span>' : dTxtK(br.days)}</span></span></div>`).join('') || `<div class="empty">Filiallarda yo'q</div>`}</div>`);
  });
  box.querySelectorAll('[data-sh]').forEach(b => b.onclick = () => {
    const x = r.items.find(i => i.pid === +b.dataset.sh);
    const h = openSheetBox(esc(x.name), `<section class="dyn mxdaily" id="qHistS"></section>`);
    stockHist(h.querySelector('#qHistS'), {product_ids: [x.pid]}, 'p' + x.pid);
  });
}
async function stockWhExport(btn, wid) {
  const t = btn.textContent; btn.disabled = true; btn.textContent = 'Tayyorlanmoqda…';
  try { await api('stock/wh_export', {...stockFilters(), wid}); btn.textContent = '✅ Botga yuborildi';
    try { tg && tg.HapticFeedback && tg.HapticFeedback.notificationOccurred('success'); } catch (e) {} }
  catch (e) { btn.textContent = '❌ ' + e.message; }
  setTimeout(() => { btn.textContent = t; btn.disabled = false; }, 4000);
}
// ---------------------------------------------------------------- amal ro'yxatlari: zakaz · ko'chirish · OOS
const ACT_TABS = [['zakaz', '🔴 Zakaz'], ['send', '🚚 Yuborish'], ['move', "↔️ Ko'chirish"], ['oos', '🚫 OOS']];
function actTabs(cur) {
  const a = QS.ex && QS.ex.actions, l = QS.ex && QS.ex.lists;
  const n = k => k === 'send' ? (l ? l.send.positions : null) : (a ? a[k].positions : null);
  return `<div class="qchips qat">${ACT_TABS.map(([k, lb]) => `<button data-at="${k}" aria-pressed="${cur === k}">${lb}${n(k) != null ? ` <b>${nf0.format(n(k))}</b>` : ''}</button>`).join('')}</div>`;
}
function actTabsWire(host, D_) {
  host.querySelectorAll('[data-at]').forEach(b => b.onclick = () => {
    if (D_.q.list === b.dataset.at) return; D_.q.list = b.dataset.at; D_.data = null; D_.show = {}; D_.open = null; renderDetail();
  });
}
async function renderActView(host, D_) {
  const q = D_.q;
  if (!D_.data || D_.kind !== q.list) {
    host.innerHTML = `<button class="tchip back" id="qBack">‹ Orqaga</button>${actTabs(q.list)}<div class="empty">Yuklanmoqda…</div>`;
    $('qBack').onclick = closeDetail; actTabsWire(host, D_);
    try { D_.data = await api('stock/actions', {...stockFilters(), ...stockNorm(), kind: q.list, limit: 500}); D_.kind = q.list; }
    catch (e) { host.innerHTML = `<button class="tchip back" id="qBack">‹ Orqaga</button><div class="errbox">${esc(e.message)}</div>`; $('qBack').onclick = closeDetail; return; }
    if (QS.detail !== D_) return;
  }
  const d = D_.data, items = d.items || [], n = (D_.show && D_.show.n) || 30;
  const shortW = s => (s || '').replace(/ омбори$/, ''), shortB = s => (s || '').replace(/ filiali$/, '');
  const inc = x => `${x.t ? `<span>🚚 yo'lda <b>${nf0.format(x.t)}</b></span>` : ''}${x.o ? `<span>📝 zakazda <b>${nf0.format(x.o)}</b></span>` : ''}`;
  let rows = '', expl = '', tot = '';
  if (q.list === 'zakaz') {
    tot = `${nf0.format(d.total)} poz · taklif ${nf0.format(d.summary.zakaz.need)} dona`;
    expl = `Zona (ombor + uning filiallari) × SKU: 30 kunda sotilgan, qoldiq + yo'lda + ochiq zakaz bilan ham ${d.zakaz_days} kundan kamga yetadi. Taklif = ${d.norm_days} kunlik savdo − qoldiq − yo'lda − zakaz (me'yor «🚚 Yuborish» bo'limidagi bilan bir xil). Xavf — kunlik savdo summasi.`;
    rows = items.slice(0, n).map(x => `<div class="li"><span class="r1"><span class="n">${esc(x.name)}</span><span class="v">+${nf0.format(x.need)} dona</span></span>
      <span class="m"><span class="qp ${dCls(x.days_in)}">${x.t + x.o ? 'kelgani bilan ' : ''}${dTxtK(x.days_in)}</span><span>${esc(shortW(x.zone))}</span><span>omborda <b>${nf0.format(x.wh_stock)}</b></span><span>filiallarda <b>${nf0.format(x.br_stock)}</b></span>${inc(x)}</span>
      <span class="m"><span>savdo ${nf1.format(x.sd)} dona/kun${MQ() ? '' : ` · ≈ ${smoney(x.risk)}/kun`}</span>${x.oos ? `<span>OOS ${x.oos} filial</span>` : ''}<span>${esc(x.brand || '')} · ${esc(x.cat || '')}</span></span></div>`).join('');
  } else if (q.list === 'move') {
    tot = `${nf0.format(d.total)} poz · ${nf0.format(d.summary.move.qty)} dona`;
    expl = `Omborda shu SKU yo'q. Beruvchi filialda 30 kunda sotilmagan yoki ${d.donor_days} kundan ko'pga yetadi — unda 30 kunlik savdosi qoladi. Oluvchi filialda ${d.send_days} kundan kamga yetadi — ${d.norm_days} kunlik savdogacha to'ldiriladi. Avval shu hududdagi filial.`;
    rows = items.slice(0, n).map(x => `<div class="li"><span class="r1"><span class="n">${esc(x.name)}</span><span class="v">${nf0.format(x.qty)} dona</span></span>
      <span class="m"><span>📤 <b>${esc(shortB(x.from))}</b> (${nf0.format(x.from_have)} · ${x.from_days == null ? 'sotilmagan' : dTxtK(x.from_days)})</span><span>→</span><span>📥 <b>${esc(shortB(x.to))}</b> (${nf0.format(x.to_have)} · ${x.to_have > 0 ? dTxtK(x.to_days) : 'OOS'})</span></span>
      <span class="m"><span>${esc(shortW(x.zone))}${x.same ? ` · ${esc(x.to_reg || '')}` : ` · ${esc(x.from_reg || '')} → ${esc(x.to_reg || '')}`}</span>${MQ() ? '' : `<span>≈ ${smoney(x.risk)}/kun</span>`}<span>${esc(x.brand || '')}</span></span></div>`).join('');
  } else {
    tot = `${nf0.format(d.total)} filial×SKU${MQ() ? '' : ` · ≈ ${smoney(d.summary.oos.risk)}/kun`}`;
    expl = "Filialda qoldiq 0, oxirgi 30 kunda sotilgan (qoldiq fayliga kirgan filiallar). Yonida — shu filial omborida, yo'lda va zakazda qancha borligi: omborda bo'lsa — «🚚 Yuborish», hech qayerda bo'lmasa — «🔴 Zakaz».";
    rows = items.slice(0, n).map(x => `<div class="li"><span class="r1"><span class="n">${esc(x.name)}</span><span class="v">${MQ() ? nf1.format(x.sd) + ' dona/kun' : smoney(x.risk) + '/kun'}</span></span>
      <span class="m"><span><b>${esc(shortB(x.branch))}</b> · ${esc(x.region || '')}</span>${x.wh ? `<span class="qp ok">omborida ${nf0.format(x.wh)}</span>` : `<span>omborida 0</span>`}${inc(x)}</span>
      <span class="m"><span>${esc(x.brand || '')} · ${esc(x.cat || '')}</span></span></div>`).join('');
  }
  if (!items.length) rows = `<div class="card"><div class="empty">${q.list === 'zakaz' ? "Zakaz kerak bo'lgan tovar yo'q 👍" : q.list === 'move' ? "Ko'chirish taklifi yo'q 👍" : "OOS yo'q 👍"}</div></div>`;
  host.innerHTML = `<button class="tchip back" id="qBack">‹ Orqaga</button>
    <div class="qdh"><h2>${ACT_T[q.list]}</h2><div class="hint">${tot} · ${snapNote(d.snap)}</div></div>
    ${actTabs(q.list)}<div class="hint">${expl}</div>${rows}
    ${items.length > n ? `<button class="more" id="qAMore">Yana ${nf0.format(items.length - n)} ta ▾</button>` : ''}
    <button class="btn ghost" id="qXl">⬇ Excel — botga</button>`;
  $('qBack').onclick = closeDetail;
  $('qXl').onclick = e => stockExport(e.currentTarget);
  actTabsWire(host, D_);
  const mo = $('qAMore'); if (mo) mo.onclick = () => { D_.show = {n: n + 30}; renderActView(host, D_); };
}
// ---------------------------------------------------------------- ro'yxatlar: yuborish · ortiqcha · harakatsiz
function listCards(l) {
  if (!l) return '';
  return `<div class="qlc">
    <button class="qlc-s" data-list="send"><span class="t">🚚 Ombordan yuborish</span><b>${nf0.format(l.send.positions)}</b><span>poz · ${nf0.format(l.send.qty)} dona</span></button>
    <button class="qlc-o" data-list="over"><span class="t">📈 Ortiqcha</span><b>${MQ() ? nf0.format(l.over.qty || 0) + ' dona' : smoney(l.over.value)}</b><span>&gt; 90 kun · ${nf0.format(l.over.positions)} poz</span></button>
    <button class="qlc-i" data-list="idle"><span class="t">💤 Harakatsiz</span><b>${MQ() ? nf0.format(l.idle.qty || 0) + ' dona' : smoney(l.idle.value)}</b><span>60 kun sotuvsiz · ${nf0.format(l.idle.positions)}</span></button></div>`;
}
async function stockExport(btn) {
  const t = btn.textContent; btn.disabled = true; btn.textContent = 'Tayyorlanmoqda…';
  try {
    await api('stock/export', {...stockFilters(), ...stockNorm()});
    btn.textContent = '✅ Botga yuborildi';
    try { tg && tg.HapticFeedback && tg.HapticFeedback.notificationOccurred('success'); } catch (e) {}
  } catch (e) { btn.textContent = '❌ ' + e.message; }
  setTimeout(() => { btn.textContent = t; btn.disabled = false; }, 4000);
}
const LIST_T = {send: '🚚 Ombordan yuborish', over: '📈 Ortiqcha qoldiq', idle: '💤 Harakatsiz qoldiq'};
async function renderListView(host, D_) {
  const q = D_.q;
  if (!D_.data || D_.kind !== q.list) {
    host.innerHTML = `<button class="tchip back" id="qBack">‹ Orqaga</button><div class="empty">Yuklanmoqda…</div>`;
    $('qBack').onclick = closeDetail;
    try { D_.data = await api('stock/lists', {...stockFilters(), ...stockNorm(), kind: q.list, limit: 300}); D_.kind = q.list; }
    catch (e) { host.innerHTML = `<button class="tchip back" id="qBack">‹ Orqaga</button><div class="errbox">${esc(e.message)}</div>`; $('qBack').onclick = closeDetail; return; }
    if (QS.detail !== D_) return;
  }
  const d = D_.data;
  D_.open = D_.open || new Set();
  D_.show = D_.show || {};
  const segs = q.list === 'send'
    ? [['w', "Ombor bo'yicha"], ['b', "Filial bo'yicha"]].map(([k, l]) => `<button data-g="${k}" aria-pressed="${(D_.by || 'w') === k}">${l}</button>`).join('')
    : [['over', '📈 Ortiqcha'], ['idle', '💤 Harakatsiz']].map(([k, l]) => `<button data-k="${k}" aria-pressed="${q.list === k}">${l}</button>`).join('');
  let body = '';
  const shortW = n => (n || '').replace(/ омбори$/, '');
  if (q.list === 'send') {
    let groups = d.groups || [];
    if ((D_.by || 'w') === 'b') {
      const m = {};
      groups.forEach(g => g.items.forEach(x => { const k = x.branch; (m[k] = m[k] || {id: k, name: k, sub: x.region, positions: 0, qty: 0, items: []});
        m[k].positions++; m[k].qty += x.send; m[k].items.push({...x, wname: g.name}); }));
      groups = Object.values(m).sort((a, b) => b.qty - a.qty);
    }
    if (!D_.open.size && groups.length) D_.open.add(String(groups[0].id));
    body = groups.length ? groups.map(g => {
      const open = D_.open.has(String(g.id)), n = D_.show[g.id] || 10;
      const items = open ? g.items.slice(0, n).map(x => `<div class="li"><span class="r1"><span class="n">${esc((D_.by || 'w') === 'b' ? x.name : x.branch)}</span><span class="v">+${nf0.format(x.send)} dona</span></span>
        <span class="m"><span>${esc((D_.by || 'w') === 'b' ? `${shortW(x.wname)} omboridan` : x.name)}</span></span>
        <span class="m">${dPill(x.days)}<span>bor <b>${nf0.format(x.have)}</b></span><span>me'yor <b>${nf0.format(x.norm)}</b></span><span>omborda <b>${nf0.format(x.wh)}</b></span>${x.risk ? `<span>savdo ≈ ${MQ() ? nf1.format(x.sd || 0) + ' dona' : smoney(x.risk)}/kun</span>` : ''}</span></div>`).join('') : '';
      const more = open && g.items.length > n ? `<button class="more" data-more="${esc(g.id)}">Yana ${nf0.format(g.items.length - n)} ta ▾</button>` : '';
      return `<button class="whh" data-open="${esc(g.id)}"><b>${open ? '▾' : '▸'} ${(D_.by || 'w') === 'b' ? '🏪' : '🏬'} ${esc(g.name)}</b><span>${nf0.format(g.positions)} poz · ${nf0.format(g.qty)} dona</span></button>${items}${more}`;
    }).join('') : `<div class="card"><div class="empty">Yuboriladigan tovar yo'q — filiallarda yetarli yoki omborda ham yo'q 👍</div></div>`;
    body += `<p class="foot">Filialda ${d.send_days} kundan kamga yetadigan SKU, uning omborida bor. Me'yor — ${esc(d.norm)} (30 kunlik o'rtacha kunlik savdo × ${d.norm_days}). Yuboriladi = me'yor − bor, ombordagidan oshmaydi; ombor qoldig'i eng kam qolgan filiallarga birinchi taqsimlanadi.</p>`;
  } else {
    const n = D_.show.list || 30, items = d.items || [];
    body = items.length ? items.slice(0, n).map(x => `<div class="li"><span class="r1"><span class="n">${esc(x.name)}</span><span class="v">${MQ() ? nf0.format(x.stock) + ' dona' : smoney(x.value)}</span></span>
      <span class="m">${q.list === 'over' ? `<span class="qp hi">${x.days == null ? '30 kun sotuvsiz' : nf0.format(x.days) + ' kunga'}</span>` : `<span class="qp hi">${d.idle_days}+ kun sotuvsiz</span>`}<span><b>${nf0.format(x.stock)}</b> dona</span>
        <span>${esc(shortW(x.zone))}${x.wh_stock ? ` · omborda ${nf0.format(x.wh_stock)}` : ''}${x.branches ? ` · ${x.branches} filialda ${nf0.format(x.br_stock)}` : ''}</span></span>
      ${x.top.length ? `<span class="m"><span>eng ko'p: ${x.top.map(t => `${esc(t.name.replace(/ filiali$/, ''))} — ${nf0.format(t.qty)}`).join(', ')}${x.branches > x.top.length ? ' …' : ''}</span></span>` : ''}</div>`).join('')
      + (items.length > n ? `<button class="more" data-more="list">Yana ${nf0.format(items.length - n)} ta ▾</button>` : '')
      : `<div class="card"><div class="empty">${q.list === 'over' ? "90 kundan ko'pga yetadigan qoldiq yo'q 👍" : "Harakatsiz qoldiq yo'q 👍"}</div></div>`;
    body += `<p class="foot">Zona — ombor va u ta'minlaydigan filiallar birga. ${q.list === 'over' ? `Ortiqcha — zona qoldig'i ${d.over_days} kundan ko'pga yetadi (30 kunlik savdo bo'yicha).` : `Harakatsiz — qoldig'i bor, ${d.idle_days} kunda zonada bitta ham sotilmagan.`} Qiymati: filialda tannarx, omborda A narx × kurs.</p>`;
  }
  const tot = q.list === 'send' ? `${nf0.format(d.summary.send.positions)} poz · ${nf0.format(d.summary.send.qty)} dona`
    : q.list === 'over' ? `${nf0.format(d.summary.over.positions)} poz · ${MQ() ? nf0.format(d.summary.over.qty || 0) + ' dona' : smoney(d.summary.over.value)}`
    : `${nf0.format(d.summary.idle.positions)} poz · ${MQ() ? nf0.format(d.summary.idle.qty || 0) + ' dona' : smoney(d.summary.idle.value)}`;
  host.innerHTML = `<button class="tchip back" id="qBack">‹ Orqaga</button>
    <div class="qdh"><h2>${LIST_T[q.list]}</h2><div class="hint">${tot} · ${snapNote(d.snap)}</div></div>
    ${q.list === 'send' ? `<div class="card nrm">
      <div class="nt"><b>Me'yor — necha kunlik savdo</b><span>${QS.nd} kun${QS.nd >= 30 ? ` ≈ ${nf1.format(QS.nd / 30)} oy` : ''}</span></div>
      <div class="nch">${NORM_OPTS.map(k => `<button data-nd="${k}" aria-pressed="${QS.nd === k}">${k}</button>`).join('')}</div>
      <div class="nt" style="margin-top:8px"><b>Ro'yxatga kirish — filialda kamga yetsa</b><span>&lt; ${QS.td} kun</span></div>
      <div class="nch">${TRIG_OPTS.map(k => `<button data-td="${k}" aria-pressed="${QS.td === k}">${k}</button>`).join('')}</div>
      <div class="hint">Filialda ${QS.td} kundan kamga yetadigan SKU'ga ${QS.nd} kunlik savdoga yetadigan qoldiq yuboriladi. Ro'yxat, jami va Excel shu bo'yicha.</div></div>` : ''}
    ${q.list === 'send' ? actTabs('send') : ''}<div class="seg big">${segs}</div>${body}
    <button class="btn ghost" id="qXl">⬇ Excel</button>`;
  $('qBack').onclick = closeDetail;
  $('qXl').onclick = e => stockExport(e.currentTarget);
  actTabsWire(host, D_);
  const renorm = () => { saveNorm(); D_.data = null; D_.open = new Set(); D_.show = {}; QS.ov = null; QS.ex = null; QS.exTok = null; QS.exWait = false; renderListView(host, D_); };
  host.querySelectorAll('[data-nd]').forEach(b => b.onclick = () => { if (QS.nd === +b.dataset.nd) return; QS.nd = +b.dataset.nd; renorm(); });
  host.querySelectorAll('[data-td]').forEach(b => b.onclick = () => { if (QS.td === +b.dataset.td) return; QS.td = +b.dataset.td; renorm(); });
  host.querySelectorAll('[data-g]').forEach(b => b.onclick = () => { D_.by = b.dataset.g; D_.open = new Set(); D_.show = {}; renderListView(host, D_); });
  host.querySelectorAll('[data-k]').forEach(b => b.onclick = () => { if (q.list === b.dataset.k) return; q.list = b.dataset.k; D_.show = {}; renderListView(host, D_); });
  host.querySelectorAll('[data-open]').forEach(b => b.onclick = () => { const k = b.dataset.open; D_.open.has(k) ? D_.open.delete(k) : D_.open.add(k); renderListView(host, D_); });
  host.querySelectorAll('[data-more]').forEach(b => b.onclick = () => { const k = b.dataset.more; D_.show[k] = (D_.show[k] || (k === 'list' ? 30 : 10)) + (k === 'list' ? 30 : 20); renderListView(host, D_); });
}
document.querySelectorAll('#qSeg button[data-v]').forEach(b => b.onclick = () => {
  if (QS.view === b.dataset.v && !QS.detail) return;
  QS.view = b.dataset.v; QS.detail = null; renderStock(); syncBack();
});

// ============================================================ MATRITSA
// Google Sheet «Матрица КБТ» (har kuni 06:00) × filial qoldig'i: bajarilish, yo'q/kam, vitrina, omborda bor.
const MX_DAYS = (() => { try { const v = +localStorage.getItem('mx_days'); return Number.isInteger(v) && v >= 1 && v <= 120 ? v : 14; } catch (e) { return 14; } })();
const MX_PRESET = [7, 10, 14, 21, 30];
const MX = {data: null, od: null, ou: null, tc: new Set(), tb: new Set(), tw: new Set(), tr: new Set(), days: MX_DAYS, mode: 'full', blk: new Set(), grp: 'reg', ropen: new Set(), zc: new Set(), zb: new Set(), wOpen: new Set(), zi: new Set(), g: 'f', view: 'mx', cat: null, over: false, G: {}, reg: null, br: null, bd: null, seq: 0, lim: 40, open: {}, exLim: 15, y: 0};
const mxCol = p => (p == null ? 'var(--so)' : p < 70 ? 'var(--bad)' : p < 85 ? 'var(--warn)' : 'var(--good)');
const mxPp = d => (d == null || !isFinite(d) ? '' : `<span class="pp ${sgn(d)}">${sgn(d) === 'up' ? '▲' : sgn(d) === 'dn' ? '▼' : '•'}${nf1.format(Math.abs(d))}</span>`);
const mxDt = s => { if (!s) return ''; const d = new Date(s); return d.toLocaleString('ru-RU', {day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tashkent'}).replace(',', ''); };
const mxBar = (p, c) => `<span class="mxbar"><i style="width:${Math.max(0, Math.min(100, p || 0))}%;background:${c || mxCol(p)}"></i></span>`;
// ---------------------------------------------------------------- matritsa: kunlik chartlar
const MX_HD = (() => { try { const v = +localStorage.getItem('mx_hd'); return [14, 30, 90].includes(v) ? v : 30; } catch (e) { return 30; } })();
Object.assign(MX, {hd: MX_HD, hdm: 'usd', dl: {}, dlo: {}});
const mxDayN = s => Math.round(Date.parse(s + 'T00:00:00Z') / 864e5);
// Umumiy chiziq chizmasi: sanalar bo'yicha (bo'sh kunlar — oraliq), chap o'q — chiziq, o'ng o'q — ustunlar (ixtiyoriy)
function mxChart(host, o) {
  const dates = o.dates, n = dates.length;
  if (n < 2) { host.innerHTML = `<div class="empty">Kunlik tarix hali yetarli emas — kamida 2 kunlik qoldiq kerak.</div>`; return; }
  const W = Math.max(280, host.clientWidth || 340), H = o.h || 180, L = 40, R = o.bars ? 34 : 14, T = 10, Bm = 22;
  const d0 = mxDayN(dates[0]), d1 = mxDayN(dates[n - 1]);
  const xs = dates.map(s => L + (W - L - R) * (mxDayN(s) - d0) / Math.max(1, d1 - d0));
  const v = o.line;
  let lo = Math.min(...v), hi = Math.max(...v);
  if (o.pct) { lo = Math.max(0, Math.floor((lo - 2) / 5) * 5); hi = Math.min(100, Math.ceil((hi + 2) / 5) * 5); }
  else { const pad = (hi - lo) * 0.15 || Math.abs(hi) * 0.05 || 1; lo = Math.max(0, lo - pad); hi = hi + pad; }
  if (hi <= lo) hi = lo + 1;
  const y = t => T + (H - T - Bm) * (1 - (t - lo) / (hi - lo));
  let g = '';
  for (let k = 0; k <= 3; k++) {
    const t = lo + (hi - lo) * k / 3;
    g += `<line x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}" stroke="var(--line)" stroke-width="1" stroke-dasharray="2 3"/>
      <text x="${L - 5}" y="${y(t) + 4}" text-anchor="end" font-size="10" fill="var(--muted)">${o.fmtAx(t)}</text>`;
  }
  if (o.bars) {
    const bh = Math.max(...o.bars, 1), yb = t => H - Bm - (H - T - Bm) * t / bh;
    const bw = Math.max(1.5, Math.min(10, (W - L - R) / Math.max(1, d1 - d0 + 1) * 0.6));
    g += o.bars.map((t, i) => `<rect x="${xs[i] - bw / 2}" y="${yb(t)}" width="${bw}" height="${H - Bm - yb(t)}" rx="1.5" fill="var(--bad)" fill-opacity=".18"/>`).join('');
    [0, bh / 2, bh].forEach(t => { g += `<text x="${W - R + 4}" y="${yb(t) + 4}" font-size="10" fill="var(--muted)">${nf0.format(Math.round(t))}</text>`; });
  }
  const step = Math.max(1, Math.ceil(n / 6));
  for (let i = 0; i < n; i += step) if (xs[n - 1] - xs[i] >= 44) g += `<text x="${xs[i]}" y="${H - 6}" text-anchor="middle" font-size="10" fill="var(--muted)">${dm(dates[i])}</text>`;
  g += `<text x="${xs[n - 1]}" y="${H - 6}" text-anchor="end" font-size="10" fill="var(--muted)">${dm(dates[n - 1])}</text>`;
  const path = v.map((t, i) => `${i ? 'L' : 'M'}${xs[i].toFixed(1)},${y(t).toFixed(1)}`).join('');
  const col = o.col || 'var(--accent)', base = H - Bm;
  host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" style="height:${H}px" role="img" aria-label="${esc(o.label || 'Kunlik')}">${g}
    ${o.area ? `<path d="${path}L${xs[n - 1]},${base}L${xs[0]},${base}Z" fill="${col}" fill-opacity=".1"/>` : ''}
    <path d="${path}" fill="none" stroke="${col}" stroke-width="2.2" stroke-linejoin="round"/>
    <circle cx="${xs[n - 1]}" cy="${y(v[n - 1])}" r="4" fill="${col}" stroke="var(--card)" stroke-width="2"/>
    <g class="hov" visibility="hidden"><line class="hl" y1="${T}" y2="${base}" stroke="var(--muted)" stroke-width="1"/>
      <circle class="hc" r="4" fill="${col}" stroke="var(--card)" stroke-width="2"/></g>
    <rect x="${L}" y="0" width="${W - L - R}" height="${H}" fill="transparent" class="hit"/></svg><div class="tip" hidden></div>`;
  const svg = host.querySelector('svg'), tip = host.querySelector('.tip'), hov = svg.querySelector('.hov');
  const move = ev => {
    const rect = svg.getBoundingClientRect(), px = (ev.clientX - rect.left) * W / rect.width;
    let i = 0; xs.forEach((t, k) => { if (Math.abs(t - px) < Math.abs(xs[i] - px)) i = k; });
    hov.setAttribute('visibility', 'visible');
    hov.querySelector('.hl').setAttribute('x1', xs[i]); hov.querySelector('.hl').setAttribute('x2', xs[i]);
    hov.querySelector('.hc').setAttribute('cx', xs[i]); hov.querySelector('.hc').setAttribute('cy', y(v[i]));
    tip.hidden = false; tip.innerHTML = o.tip(i);
    tip.style.left = Math.max(60, Math.min(rect.width - 60, xs[i] / W * rect.width)) + 'px';
  };
  const hit = svg.querySelector('.hit');
  hit.addEventListener('pointermove', move); hit.addEventListener('pointerdown', move);
  hit.addEventListener('pointerleave', () => { hov.setAttribute('visibility', 'hidden'); tip.hidden = true; });
}
const mxHdSeg = () => `<div class="seg mini mxhd">${[14, 30, 90].map(k => `<button data-hd="${k}" aria-pressed="${MX.hd === k}">${k}${k === 90 ? ' kun' : ''}</button>`).join('')}</div>`;
function mxHdWire(box, redraw) {
  box.querySelectorAll('[data-hd]').forEach(b => b.onclick = () => {
    const k = +b.dataset.hd; if (MX.hd === k) return; MX.hd = k;
    try { localStorage.setItem('mx_hd', k); } catch (e) { /* */ }
    redraw();
  });
}
// Matritsa: kunlik bajarilish % + yo'q pozitsiya (filtrlar: Filial/Mini, hudud, kategoriya — ro'yxatdagi kabi)
async function mxDailyMx() {
  const box = $('mxDaily'); if (!box) return;
  const seq = MX.seq, hd = MX.hd;
  box.innerHTML = `<div class="sh"><h2>Kunlik bajarilish</h2>${mxHdSeg()}</div><div class="chartwrap"><div class="empty">${MX.dl[hd] ? '' : 'Yuklanmoqda…'}</div></div>`;
  mxHdWire(box, mxDailyMx);
  if (!MX.dl[hd]) {
    try { const r = await api('matrix/daily', {...filters(), hd}); if (seq !== MX.seq) return; MX.dl[hd] = r; }
    catch (e) { if (seq === MX.seq && $('mxDaily')) box.querySelector('.chartwrap').innerHTML = `<div class="errbox">${esc(e.message)}</div>`; return; }
  }
  if ($('mxDaily') !== box || hd !== MX.hd) return;
  const d = MX.dl[hd], g = MX.g === 'm' ? 1 : 0, N = d.dates.length;
  const P = new Array(N).fill(0), O = new Array(N).fill(0), M = new Array(N).fill(0);
  d.rows.forEach(r => { if (r[1] !== g || (MX.reg && r[2] !== MX.reg) || (MX.cat && r[3] !== MX.cat)) return; P[r[0]] += r[4]; O[r[0]] += r[5]; M[r[0]] += r[6]; });
  const idx = [...Array(N).keys()].filter(i => P[i] > 0);
  const dates = idx.map(i => d.dates[i]), pc = idx.map(i => O[i] / P[i] * 100), ms = idx.map(i => M[i]);
  box.querySelector('.sh').insertAdjacentHTML('afterend', `<div class="legend"><span><i style="background:var(--accent)"></i>Bajarilish %</span><span><i style="background:var(--bad);opacity:.35;height:8px"></i>Yo'q pozitsiya</span></div>`);
  mxChart(box.querySelector('.chartwrap'), {dates, line: pc, bars: ms, pct: true, label: 'Kunlik matritsa bajarilishi',
    fmtAx: t => Math.round(t) + '%', tip: i => `<b>${dm(dates[i])}</b> · ${nf1.format(pc[i])}%<br>yo'q: ${nf0.format(ms[i])} poz.`});
}
// Nematritsa: filial va ombor — ikki alohida chizma (har biri o'z shkalasida)
async function mxDailyOut() {
  const box = $('mxDailyO'); if (!box) return;
  const seq = MX.seq, hd = MX.hd, m = MX.hdm;
  box.innerHTML = `<div class="sh"><h2>Kunlik nematritsa qoldig'i</h2><div class="seg mini">${[['usd', '$'], ['qty', 'Dona']].map(([k, l]) => `<button data-hm="${k}" aria-pressed="${m === k}">${l}</button>`).join('')}</div></div>
    ${mxHdSeg()}<div class="mxdo"><div class="empty">Yuklanmoqda…</div></div>`;
  mxHdWire(box, mxDailyOut);
  box.querySelectorAll('[data-hm]').forEach(b => b.onclick = () => { if (MX.hdm === b.dataset.hm) return; MX.hdm = b.dataset.hm; mxDailyOut(); });
  if (!MX.dlo[hd]) {
    try { const r = await api('matrix/outside_daily', {...filters(), hd}); if (seq !== MX.seq) return; MX.dlo[hd] = r; }
    catch (e) { if (seq === MX.seq && $('mxDailyO')) box.querySelector('.mxdo').innerHTML = `<div class="errbox">${esc(e.message)}</div>`; return; }
  }
  if ($('mxDailyO') !== box || hd !== MX.hd) return;
  const d = MX.dlo[hd], k = m === 'usd' ? 2 : 1;
  const fv = t => m === 'usd' ? usd(t) : nf0.format(Math.round(t)) + ' dona';
  const fa = t => m === 'usd' ? (t >= 1e6 ? nf1.format(t / 1e6) + 'M' : Math.round(t / 1e3) + 'k') : (t >= 1e4 ? Math.round(t / 1e3) + 'k' : nf0.format(Math.round(t)));
  const part = (key, title, col) => {
    const s = d[key] || []; if (!s.length) return '';
    const last = s[s.length - 1][k], dl = last - s[0][k];
    const span = mxDayN(s[s.length - 1][0]) - mxDayN(s[0][0]) + 1;
    const dtxt = s.length > 1 && Math.abs(dl) > 0 ? `<span style="color:${dl < 0 ? 'var(--good)' : 'var(--bad)'}">${dl < 0 ? '▼' : '▲'} ${fv(Math.abs(dl))} · ${span} kunda</span>` : '';
    return `<div class="mxdh"><b>${title}</b><span class="num"><b>${fv(last)}</b> ${dtxt}</span></div><div class="chartwrap" data-dk="${key}"></div>`;
  };
  const wrap = box.querySelector('.mxdo');
  wrap.innerHTML = part('b', '🏪 Filiallarda', 'var(--warn)') + part('w', '🏬 Omborlarda', 'var(--accent)') || `<div class="empty">Nematritsa qoldig'i yo'q</div>`;
  wrap.querySelectorAll('[data-dk]').forEach(el => {
    const s = d[el.dataset.dk], dates = s.map(r => r[0]), v = s.map(r => r[k]);
    mxChart(el, {dates, line: v, area: true, h: 120, col: el.dataset.dk === 'b' ? 'var(--warn)' : 'var(--accent)', label: 'Kunlik nematritsa qoldig\'i',
      fmtAx: fa, tip: i => `<b>${dm(dates[i])}</b> · ${fv(v[i])}`});
  });
  if (wrap.querySelector('[data-dk]')) wrap.insertAdjacentHTML('beforeend', `<div class="hint">Har biri o'z shkalasida · chizmani bossangiz — kun qiymati</div>`);
}

function loadMatrixTab() {
  STALE.Matritsa = false;
  MX.data = null; MX.bd = null; MX.od = null; MX.ou = null; MX.dl = {}; MX.dlo = {};
  renderMx();
}
function renderMx() { return MX.br ? (MX.view === 'vit' && MX.data && MX.data.bc ? renderMxVitBranch($('mxBody')) : renderMxBranch($('mxBody'))) : renderMxList($('mxBody')); }
function mxBack() { MX.br = null; MX.bd = null; renderMx(); syncBack(); window.scrollTo(0, MX.y || 0); }
// bc qatori: [filial, kategoriya, pos, ok, yo'q, kam, omborda(yo'q+kam), omborda(yo'q), turgan matritsa SKU, sig'im, turgan, oldingi pos, oldingi ok]
function mxAgg(rows) {
  const A = {pos: 0, ok: 0, miss: 0, low: 0, inwh: 0, on: 0, onm: 0, x: 0, cap: 0, fon: 0, pairs: 0, full: 0,
             empty: 0, emptyW: 0, over: 0, overPairs: 0, ppos: 0, pok: 0, cpos: 0, cok: 0, n: 0};
  for (const r of rows) {
    const [, , pos, ok, miss, low, inwh, missw, onm, cap, on, pp, pk] = r;
    A.n++; A.pos += pos; A.ok += ok; A.miss += miss; A.low += low; A.inwh += inwh;
    A.on += on; A.onm += onm; A.x += Math.max(0, on - onm);
    if (cap) {
      A.pairs++; A.cap += cap; A.fon += Math.min(on, cap);
      if (on >= cap) A.full++;
      const e = Math.max(0, cap - on), o = Math.max(0, on - cap);
      A.empty += e; A.emptyW += Math.min(e, missw);
      if (o > 0) { A.over += o; A.overPairs++; }
    }
    if (pp) { A.ppos += pp; A.pok += pk; A.cpos += pos; A.cok += ok; }
  }
  A.pct = A.pos ? A.ok / A.pos * 100 : null;
  A.d = A.ppos && A.cpos ? A.cok / A.cpos * 100 - A.pok / A.ppos * 100 : null;
  A.fill = A.cap ? A.fon / A.cap * 100 : null;
  A.xs = A.on ? A.x / A.on * 100 : null;
  return A;
}
const mxFillCol = p => (p == null ? 'var(--so)' : p < 75 ? 'var(--bad)' : p < 95 ? 'var(--warn)' : 'var(--good)');
function mxBar2(onm, x, cap) {   // vitrina: matritsa SKU + tashqari, sig'imga nisbatan
  if (!cap) return `<span class="mxbar"></span>`;
  const m = Math.min(100, onm / cap * 100), xx = Math.max(0, Math.min(100 - m, x / cap * 100));
  return `<span class="mxbar two"><i style="width:${m}%;background:var(--accent)"></i><i style="width:${xx}%;background:var(--mxx)"></i></span>`;
}
function mxBlock(k, title, n, sub, body) {   // yig'iladigan blok (Tovarlar tabidagidek)
  const op = MX.blk.has(k);
  return `<div class="ablock mxblk"><button class="ah" data-blk="${k}" aria-expanded="${op}"><h3><span class="c">${op ? '▾' : '▸'}</span>${title} <span class="u">${n}</span></h3>
    <span class="hint">${sub}</span></button>${op ? `<div class="mxlist">${body}</div>` : ''}</div>`;
}
function mxWorst(items, vit) {
  const v = x => (vit ? x.A.fill : x.A.pct);
  const w = items.filter(x => v(x) != null).sort((a, b) => v(a) - v(b))[0];
  return w ? `eng pasti: ${esc(w.name)} <b style="color:${vit ? mxFillCol(v(w)) : mxCol(v(w))}">${pct(v(w))}</b>` : '';
}
function mxRows(d, withCat) {
  const G = MX.G;
  return d.bc.filter(r => G[r[0]] && G[r[0]].g === MX.g && (!MX.reg || G[r[0]].region_id === MX.reg) && (!withCat || !MX.cat || r[1] === MX.cat));
}
const mxFcount = () => Object.values(st.f).reduce((n, v) => n + (v && v.size ? 1 : 0), 0);
const mxViewSeg = () => { mxFilBtn(); return `<div class="seg" id="mxView" role="group" aria-label="Ko'rinish">${[['mx', 'Matritsa'], ['vit', 'Vitrina'], ['zak', 'Zakaz'], ['tash', 'Nematritsa']]
  .map(([k, l]) => `<button data-v="${k}" aria-pressed="${MX.view === k}">${l}</button>`).join('')}</div>`; };
function mxFilBtn() {   // Matritsa tabida «Filtr» — sarlavha yonida (davr va Summa/Dona bu yerda kerak emas)
  const b = $('topFil'); if (!b) return;
  const n = mxFcount();
  b.textContent = n ? `Filtr · ${n}` : 'Filtr';
  b.classList.toggle('on', !!n);
}
function mxWireView(host) {
  host.querySelectorAll('#mxView [data-v]').forEach(b => b.onclick = () => { if (MX.view === b.dataset.v) return; MX.view = b.dataset.v; MX.lim = 40; renderMxList(host); });
}
function usd(v) {
  if (v == null) return '—';
  const a = Math.abs(v);
  if (a >= 1e6) return nf2.format(v / 1e6) + ' mln $';
  if (a >= 1e3) return nf0.format(v / 1e3) + ' ming $';
  return nf0.format(v) + ' $';
}
async function renderMxOutside(host) {
  const seq = MX.seq;
  if (!MX.ou) {
    host.innerHTML = `${mxViewSeg()}<div class="empty">Yuklanmoqda…</div>`; mxWireView(host);
    try { const o = await api('matrix/outside', filters()); if (seq !== MX.seq) return; MX.ou = o; }
    catch (e) { if (seq === MX.seq) { host.innerHTML = `${mxViewSeg()}<div class="errbox">${esc(e.message)}</div>`; mxWireView(host); } return; }
  }
  const o = MX.ou, K = o.kpi || {};
  const qd = (q, u) => `${nf0.format(Math.round(q || 0))} dona${u ? ` · ${usd(u)}` : ''}`;
  const whTxt = wh => Object.entries(wh || {}).filter(e => e[1] > 0).sort((x, y) => y[1] - x[1]).map(([k, v]) => `${esc(k)} ${nf0.format(Math.round(v))}`).join(' · ');
  const two = (x) => `<span class="qq"><span class="num">${x.bq ? `🏪 <b>${nf0.format(Math.round(x.bq))}</b>` : ''}${x.bq && x.wq ? ' · ' : ''}${x.wq ? `🏬 <b>${nf0.format(Math.round(x.wq))}</b>` : ''}</span>
      <span class="hint num">≈ ${usd((x.busd || 0) + (x.wusd || 0))}</span></span>`;
  const catT = c => {
    const op = MX.tc.has(c.name);
    return `<button class="mxwh mxzc" data-tc="${esc(c.name)}"><span><b>${op ? '▾' : '▸'} ${esc(c.name)}</b>
        <span class="hint">${c.brands.reduce((n, b) => n + (b.nsku || b.skus.length), 0)} SKU · ${c.brands.length} brend${c.bidle + c.widle ? ` · harakatsiz ${nf0.format(Math.round(c.bidle + c.widle))}` : ''}</span></span>${two(c)}</button>
      ${op ? `<div class="mxsub">${c.brands.map(b => {
          const bk = c.name + '|' + b.name, bo = MX.tb.has(bk);
          return `<button class="mxbr" data-tb="${esc(bk)}"><span><b>${bo ? '▾' : '▸'} ${esc(b.name)}</b><span class="hint">${b.nsku || b.skus.length} SKU${b.bidle + b.widle ? ` · harakatsiz ${nf0.format(Math.round(b.bidle + b.widle))}` : ''}</span></span>${two(b)}</button>
            ${bo ? `<div class="mxsku">${b.skus.map(k => `<div class="mxbr sku"><span><b>${esc(k.name)}</b><span class="hint">${k.bq ? `${k.nbr} filialda ${nf0.format(Math.round(k.bq))}` : ''}${k.bq && k.wq ? ' · ' : ''}${k.wq ? `omborda: ${whTxt(k.wh)}` : ''} · 30 kun savdo ${nf0.format(Math.round(k.s30))}${k.s30 <= 0 ? ' · <b class="dn">harakatsiz</b>' : ''}</span></span>${two(k)}</div>`).join('')}
              ${(b.nsku || 0) > b.skus.length ? `<span class="hint mxmore">Yana ${b.nsku - b.skus.length} ta SKU — Excel'da</span>` : ''}</div>` : ''}`;
        }).join('')}</div>` : ''}`;
  };
  const whT = w => {
    const op = MX.tw.has(w.id);
    return `<div class="mxwhb"><button class="mxwh" data-tw="${w.id}"><span><b>${op ? '▾' : '▸'} ${esc(w.name)}</b><span class="hint">${w.nsku || w.items.length} SKU · harakatsiz ${nf0.format(Math.round(w.idle))}</span></span>
        <span class="qq"><span class="q num">${nf0.format(Math.round(w.q))} dona</span><span class="hint num">≈ ${usd(w.usd)}</span></span></button>
      ${op ? `${w.items.map(i => `<div class="mxbr sku"><span><b>${esc(i.name)}</b><span class="hint">${esc(i.cat)} · 30 kun savdo ${nf0.format(Math.round(i.s30))}${i.s30 <= 0 ? ' · <b class="dn">harakatsiz</b>' : ''}</span></span>
          <span class="qq"><span class="num"><b>${nf0.format(Math.round(i.q))}</b> dona</span><span class="hint num">${nf0.format(Math.round(i.usd))} $</span></span></div>`).join('')}
        ${(w.nsku || 0) > w.items.length ? `<span class="hint mxmore">Yana ${w.nsku - w.items.length} ta SKU — Excel'da</span>` : ''}` : ''}</div>`;
  };
  const R = {};
  (o.branches || []).forEach(b => { (R[b.region_id] = R[b.region_id] || {id: b.region_id, name: b.region, q: 0, usd: 0, idle: 0, brs: []}); const g = R[b.region_id]; g.q += b.q; g.usd += b.usd; g.idle += b.idle; g.brs.push(b); });
  const regs = Object.values(R).sort((a, b) => b.usd - a.usd);
  const regT = g => {
    const op = MX.tr.has(g.id);
    return `<button class="mxwh mxzc" data-tr="${g.id}"><span><b>${op ? '▾' : '▸'} ${esc(g.name)}</b><span class="hint">${g.brs.length} filial · harakatsiz ${nf0.format(Math.round(g.idle))}</span></span>
        <span class="qq"><span class="q num">${nf0.format(Math.round(g.q))} dona</span><span class="hint num">≈ ${usd(g.usd)}</span></span></button>
      ${op ? `<div class="mxsub">${g.brs.map(b => `<button class="mxbr" data-b="${b.id}"><span><b>${esc(b.name)} ›</b><span class="hint">${b.skus} SKU · harakatsiz ${nf0.format(Math.round(b.idle))}</span></span>
          <span class="qq"><span class="num"><b>${nf0.format(Math.round(b.q))}</b> dona</span><span class="hint num">${usd(b.usd)}</span></span></button>`).join('')}</div>` : ''}`;
  };
  const cats = o.cats || [], whs = o.whs || [];
  host.innerHTML = `${mxViewSeg()}
    <div class="hint">qoldiq: filial ${dm(o.snap.b)} · ombor ${dm(o.snap.w)} · savdo ${dm(o.snap.s)} gacha · faqat matritsa kategoriyalari</div>
    <div class="kpis mxk">
      <div class="kpi mxhero"><span class="l">🏪 Filiallarda</span><span class="v num">${nf0.format(Math.round(K.bq || 0))} dona</span>
        <span class="p num">≈ ${usd(K.busd)} (tannarx)</span></div>
      <div class="kpi"><span class="l">shundan harakatsiz</span><span class="v num" style="color:var(--bad)">${nf0.format(Math.round(K.bidle || 0))}</span>
        <span class="p num">≈ ${usd(K.bidle_usd)} · 30 kunda sotilmagan</span></div>
      <div class="kpi mxhero"><span class="l">🏬 Omborlarda</span><span class="v num">${nf0.format(Math.round(K.wq || 0))} dona</span>
        <span class="p num">≈ ${usd(K.wusd)} (A sektor)</span></div>
      <div class="kpi"><span class="l">shundan harakatsiz</span><span class="v num" style="color:var(--bad)">${nf0.format(Math.round(K.widle || 0))}</span>
        <span class="p num">≈ ${usd(K.widle_usd)} · filiallarda sotilmagan</span></div>
    </div>
    <section class="card dyn mxdaily" id="mxDailyO"></section>
    <div class="hint">Matritsadan tashqari: filialda — shu filial matritsasida yo'q SKU; omborda — shu ombor filiallarining birortasi matritsasida yo'q SKU. 🏪 — filiallarda, 🏬 — omborlarda.</div>
    ${cats.length ? mxBlock('tc', 'Kategoriyalar', cats.length, `eng ko'p: ${esc(cats[0].name)} <b>${usd(cats[0].busd + cats[0].wusd)}</b>`, cats.map(catT).join('')) : ''}
    ${whs.length ? mxBlock('tw', 'Omborlar', whs.length, `eng ko'p: ${esc(whs[0].name)} <b>${usd(whs[0].usd)}</b>`, whs.map(whT).join('')) : ''}
    ${regs.length ? mxBlock('tf', 'Filiallar', (o.branches || []).length, `hudud bo'yicha · eng ko'p: ${esc(regs[0].name)}`, regs.map(regT).join('')) : ''}
    ${!cats.length ? `<div class="card"><div class="empty">Matritsadan tashqari qoldiq yo'q 👍</div></div>` : `<button class="btn mxzx" id="mxTx">⬇ Excel — botga yuborish</button>
      <span class="hint" style="text-align:center">kategoriya × brend + filiallar (SKU) + omborlar (SKU), harakatsizlar belgilangan</span>`}`;
  mxWireView(host);
  mxDailyOut();
  const tg2 = (sel, set, cast) => host.querySelectorAll(`[${sel}]`).forEach(b => b.onclick = () => { const k = cast(b.getAttribute(sel)); set.has(k) ? set.delete(k) : set.add(k); renderMxOutside(host); });
  tg2('data-tc', MX.tc, String); tg2('data-tb', MX.tb, String); tg2('data-tw', MX.tw, Number); tg2('data-tr', MX.tr, Number);
  host.querySelectorAll('[data-blk]').forEach(b => b.onclick = () => { const k = b.dataset.blk; MX.blk.has(k) ? MX.blk.delete(k) : MX.blk.add(k); renderMxOutside(host); });
  host.querySelectorAll('[data-b]').forEach(b => b.onclick = () => { MX.y = window.scrollY; MX.br = +b.dataset.b; MX.bd = null; MX.open = {}; MX.exLim = 15; renderMx(); syncBack(); window.scrollTo(0, 0); });
  const tx = $('mxTx');
  if (tx) tx.onclick = async () => {
    tx.disabled = true; tx.textContent = '⏳ Tayyorlanmoqda…';
    try { await api('matrix/outside_export', filters()); tx.textContent = '✅ Botga yuborildi'; }
    catch (e) { tx.textContent = '❌ ' + e.message; }
    setTimeout(() => { tx.disabled = false; tx.textContent = '⬇ Excel — botga yuborish'; }, 4000);
  };
}
async function renderMxOrder(host, d) {
  const seq = MX.seq;
  if (!MX.od) {
    host.innerHTML = `${mxViewSeg()}<div class="empty">Yuklanmoqda…</div>`; mxWireView(host);
    try { const od = await api('matrix/order', {...filters(), days: MX.days, mode: MX.mode}); if (seq !== MX.seq) return; MX.od = od; }
    catch (e) { if (seq === MX.seq) { host.innerHTML = `${mxViewSeg()}<div class="errbox">${esc(e.message)}</div>`; mxWireView(host); } return; }
  }
  const od = MX.od, T = od.total || {m: 0, s: 0, h: 0, z: 0, pos: 0};
  const shTxt = (T.ta ? ` − <b>yo'lda ${nf0.format(Math.round(T.ta))}</b>` : '') + (T.oa ? ` − <b>ochiq zakaz ${nf0.format(Math.round(T.oa))}</b>` : '');
  const shCards = (T.t || T.o) ? `<div class="tmkp mxkk">
      <button class="c" data-gosh="y"><span>🚚 Yo'lda (jo'natilgan, kelmagan)</span><b>${nf0.format(Math.round(T.t))} dona</b><span>${T.tusd ? '≈ ' + usd(T.tusd) + ' · ' : ''}${T.tdocs || 0} jo'natma</span><span class="go">ko'rish ›</span></button>
      <button class="c" data-gosh="z"><span>📝 Ochiq zakaz (Artel «в работе»)</span><b>${nf0.format(Math.round(T.o))} dona</b><span>${T.ousd ? '≈ ' + usd(T.ousd) + ' · ' : ''}${T.odocs || 0} hujjat</span><span class="go">ko'rish ›</span></button></div>` : '';
  const sd = od.sales ? `${dm(od.sales[0])}–${dm(od.sales[1])}` : '';
  const n0 = v => nf0.format(Math.round(v || 0));
  const docRows = i => (i.td || []).map(x => `<div class="mxzd"><span>🚚 № ${x[0]} · ${dm(x[1])}${x[4] ? ' · ' + esc(x[4]) : ''}<small>${x[2]} kun yo'lda${x[3] ? ' · ⚠ kechikmoqda' : ''}</small></span><span class="num t">${n0(x[5])}</span></div>`).join('')
    + (i.od || []).map(x => `<div class="mxzd"><span>📝 № ${x[0]} · ${dm(x[1])}${x[3] ? ' · ' + esc(x[3]) : ''}<small>${x[2]} kundan beri zakazda (jo'natilmagan)</small></span><span class="num o">${n0(x[4])}</span></div>`).join('')
    || `<div class="mxzd"><span class="hint">Yo'lda ham, zakazda ham yo'q</span></div>`;
  const whCard = w => {
    const open = MX.wOpen.has(w.id);
    return `<div class="mxwhb"><button class="mxwh" data-w="${w.id}"><span><b>${open ? '▾' : '▸'} ${esc(w.short)}</b>
        <span class="hint">${nf0.format(w.pos)} poz · ${w.branches} filial${w.t ? ` · yo'lda ${n0(w.t)}` : ''}${w.o ? ` · zakazda ${n0(w.o)}` : ''}</span></span><span class="qq"><span class="q num">${nf0.format(Math.round(w.z))} dona</span>${w.usd ? `<span class="hint num">≈ ${usd(w.usd)}</span>` : ''}</span></button>
      ${open ? `<div class="mxzt6 head"><span>SKU</span><span>kerak<br>m+zahira</span><span>omborda</span><span>🚚 yo'lda</span><span>📝 zakazda</span><span>zakaz</span></div>
        ${w.items.map(i => { const k = w.id + ':' + i.id, io = MX.zi.has(k);
          return `<button class="mxzt6 row" data-zi="${k}"><span class="n">${esc(i.name)}<small>${esc(i.cat)}${i.nbr ? ` · ${i.nbr} filialga` : ''}</small>${i.ox ? `<span class="mxox">⚠ ortiqcha ${n0(i.ox)}</span>` : ''}</span>
          <span class="num">${n0(i.m + i.s)}<small>${n0(i.m)} + ${n0(i.s)}</small></span><span class="num mu">${n0(i.h)}</span><span class="num t">${n0(i.t)}</span><span class="num o">${n0(i.o)}</span><span class="num z">${n0(i.z)}${i.usd ? `<small>${n0(i.usd)} $</small>` : ''}</span></button>
          ${io ? `<div class="mxzds">${docRows(i)}</div>` : ''}`; }).join('')
          || `<div class="empty">Zakaz kerak emas</div>`}
        ${w.more ? `<span class="hint mxmore">Yana ${nf0.format(w.more)} ta pozitsiya — Excel'da</span>` : ''}` : ''}</div>`;
  };
  const whTxt = wh => Object.entries(wh).filter(e => e[1] > 0).sort((x, y) => y[1] - x[1]).map(([k, v]) => `${esc(k)} ${nf0.format(Math.round(v))}`).join(' · ');
  const catZ = c => {
    const op = MX.zc.has(c.name);
    return `<button class="mxwh mxzc" data-zc="${esc(c.name)}"><span><b>${op ? '▾' : '▸'} ${esc(c.name)}</b>
        <span class="hint">${nf0.format(c.brands.reduce((n, b) => n + b.skus.length, 0))} SKU · ${c.brands.length} brend</span></span><span class="qq"><span class="q num">${nf0.format(Math.round(c.z))} dona</span>${c.usd ? `<span class="hint num">≈ ${usd(c.usd)}</span>` : ''}</span></button>
      ${op ? `<div class="mxsub">${c.brands.map(b => {
          const bk = c.name + '|' + b.name, bo = MX.zb.has(bk);
          return `<button class="mxbr" data-zb="${esc(bk)}"><span><b>${bo ? '▾' : '▸'} ${esc(b.name)}</b><span class="hint">${nf0.format(b.skus.length)} SKU · ${whTxt(b.wh)}</span></span>
            <span class="qq"><span class="num"><b>${nf0.format(Math.round(b.z))}</b> dona</span>${b.usd ? `<span class="hint num">${usd(b.usd)}</span>` : ''}</span></button>
            ${bo ? `<div class="mxsku">${b.skus.map(k => `<div class="mxbr sku"><span><b>${esc(k.name)}</b><span class="hint">${k.m ? `matritsa uchun ${nf0.format(Math.round(k.m))} · ` : ''}${whTxt(k.wh)}</span></span>
              <span class="qq"><span class="num"><b>${nf0.format(Math.round(k.z))}</b> dona</span>${k.usd ? `<span class="hint num">${nf0.format(Math.round(k.usd))} $</span>` : ''}</span></div>`).join('')}</div>` : ''}`;
        }).join('')}</div>` : ''}`;
  };
  host.innerHTML = `${mxViewSeg()}
    <div class="hint">qoldiq: filial ${dm(od.snap.b)} · ombor ${dm(od.snap.w)} · savdo ${sd}${od.ship && od.ship.last ? ` · Artel jo'natmalari ${dm(od.ship.last)} gacha` : ''}${od.ship && od.ship.kirim_last ? ` · kirim ${dm(od.ship.kirim_last)} gacha` : ''}</div>
    ${od.snap.w ? '' : `<div class="mxwarn">Ombor qoldig'i yuklanmagan — zakaz omborni hisobga olmaydi.</div>`}
    <div class="tot mxtot"><span class="l">Ta'minotchiga zakaz${MX.mode === 'mx' ? ' · <b>faqat matritsa</b>' : ''} · ${od.whs.length} ombor</span>
      <div class="r1"><span class="v num">${nf0.format(Math.round(T.z))} dona</span>${T.usd ? `<span class="num usdv">≈ ${usd(T.usd)}</span>` : ''}</div>
      <span class="l num">${nf0.format(T.pos)} pozitsiya</span>
      ${MX.mode === 'mx' ? `<span class="l num">matritsa uchun ${nf0.format(Math.round(T.m))} − omborda bor ${nf0.format(Math.round(T.h))}${shTxt} · zahirasiz</span></div>`
        : `<span class="l num">matritsa uchun ${nf0.format(Math.round(T.m))} + ${od.days} kunlik zahira ${nf0.format(Math.round(T.s))} − omborda bor ${nf0.format(Math.round(T.h))}${shTxt}</span>
      <span class="mxonly num">shundan faqat matritsa uchun: <b>${nf0.format(Math.round(T.zm || 0))} dona</b>${T.usdm ? ` · ≈ ${usd(T.usdm)}` : ''}</span></div>`}
    ${shCards}
    <div class="mxdays"><span>Zakaz</span><span class="seg mini" id="mxMode"><button data-mo="full" aria-pressed="${MX.mode === 'full'}">Matritsa + zahira</button><button data-mo="mx" aria-pressed="${MX.mode === 'mx'}">Faqat matritsa</button></span></div>
    <div class="mxdays" ${MX.mode === 'mx' ? 'hidden' : ''}><span>Zahira</span><span class="seg mini" id="mxDays">${MX_PRESET.map(n => `<button data-d="${n}" aria-pressed="${MX.days === n}">${n}</button>`).join('')}<button id="mxDc" aria-pressed="${!MX_PRESET.includes(MX.days)}">${MX_PRESET.includes(MX.days) ? '✎ boshqa' : MX.days + ' ✎'}</button></span><span>kun</span></div>
    ${MX.dOpen && MX.mode !== 'mx' ? `<div class="card mxdc"><span>Zahira, kun</span><input class="pkin" id="mxDi" inputmode="numeric" value="${MX_PRESET.includes(MX.days) ? '' : MX.days}" placeholder="45"><button class="pkgo" id="mxDok">OK</button><span class="hint">1–120</span></div>` : ''}
    <div class="hint">${MX.mode === 'mx' ? "Faqat matritsa: zakaz = filiallarda yetishmagan «Turishi» − ombor qoldig'i − yo'lda − ochiq zakaz (zahirasiz). Ilova qayta ochilganda «Matritsa + zahira»ga qaytadi."
      : `Zakaz = filiallarda yetishmagan «Turishi» + ${od.days} kunlik zahira − ombor qoldig'i − <b>yo'lda</b> − <b>ochiq zakaz</b>. Yo'lda — ta'minotchi (Artel) jo'natgan, shu omborga hali kirim bo'lmagan; ochiq zakaz — Artel'da «в работе». Qatorni bossangiz — qaysi jo'natma / hujjatda. ⚠ ortiqcha — yo'lda + zakazda kerakdan ko'p. Zahira = kunlik savdo × ${od.days}; kunlik savdo — shu ombor filiallarining 30 va 7 kunlik o'rtachasidan kattasi.`} Manfiy bo'lsa — zakaz yo'q. Faqat matritsa SKU'lari. $ — ombordagi A sektor narxi (bo'lmasa — filial kirim narxi), so'mdagisi bot kursi bilan.${T.nop ? ` Narxi topilmagan: ${nf0.format(T.nop)} poz.` : ''}</div>
    ${od.whs.length ? `${(od.cats || []).length ? mxBlock('zc', 'Kategoriyalar', od.cats.length,
        `eng katta: ${esc(od.cats[0].name)} <b>${nf0.format(Math.round(od.cats[0].z))}</b> dona`, od.cats.map(catZ).join('')) : ''}
      ${mxBlock('zw', 'Omborlar', od.whs.length, `eng katta: ${esc(od.whs[0].short)} <b>${nf0.format(Math.round(od.whs[0].z))}</b> dona`,
        od.whs.map(whCard).join(''))}` : `<div class="card"><div class="empty">Zakaz uchun ma'lumot yo'q</div></div>`}
    ${od.whs.length ? `<button class="btn mxzx" id="mxZx">⬇ Zakaz Excel — botga yuborish</button>
      <span class="hint" style="text-align:center">«Barcha zakaz» (hamma omborlar bitta varaqda) + har ombor alohida varaq + «Yo'lda», «Ochiq zakaz», «Kategoriya × brend», «Ombordan yuborish»</span>` : ''}`;
  mxWireView(host);
  host.querySelectorAll('#mxMode [data-mo]').forEach(b => b.onclick = () => {   // eslab qolinmaydi — ochilganda doim «Matritsa + zahira»
    const m = b.dataset.mo; if (MX.mode === m) return;
    MX.mode = m; MX.od = null; renderMxOrder(host, d);
  });
  const setDays = n => { MX.dOpen = false; if (MX.days === n) return renderMxOrder(host, d);
    MX.days = n; MX.od = null; try { localStorage.setItem('mx_days', String(n)); } catch (e) {}
    renderMxOrder(host, d); };
  host.querySelectorAll('#mxDays [data-d]').forEach(b => b.onclick = () => setDays(+b.dataset.d));
  const dc = $('mxDc'); if (dc) dc.onclick = () => { MX.dOpen = !MX.dOpen; renderMxOrder(host, d); if (MX.dOpen) { const i = $('mxDi'); if (i) i.focus(); } };
  const di = $('mxDi'), ok = () => { const n = Math.round(+String(di.value).replace(',', '.')); if (!(n >= 1 && n <= 120)) { di.classList.add('bad'); di.focus(); return; } setDays(n); };
  if (di) { $('mxDok').onclick = ok; di.onkeydown = e => { if (e.key === 'Enter') ok(); }; }
  host.querySelectorAll('[data-w]').forEach(b => b.onclick = () => { const k = +b.dataset.w; MX.wOpen.has(k) ? MX.wOpen.delete(k) : MX.wOpen.add(k); renderMxOrder(host, d); });
  host.querySelectorAll('[data-zi]').forEach(b => b.onclick = () => { const k = b.dataset.zi; MX.zi.has(k) ? MX.zi.delete(k) : MX.zi.add(k); renderMxOrder(host, d); });
  host.querySelectorAll('[data-gosh]').forEach(b => b.onclick = () => { TM.sec = b.dataset.gosh; const st0 = STALE.Taminot; setTab('Taminot'); if (!st0) renderTm(); window.scrollTo(0, 0); });
  host.querySelectorAll('[data-zb]').forEach(b => b.onclick = () => { const k = b.dataset.zb; MX.zb.has(k) ? MX.zb.delete(k) : MX.zb.add(k); renderMxOrder(host, d); });
  host.querySelectorAll('[data-zc]').forEach(b => b.onclick = () => { const k = b.dataset.zc; MX.zc.has(k) ? MX.zc.delete(k) : MX.zc.add(k); renderMxOrder(host, d); });
  host.querySelectorAll('[data-blk]').forEach(b => b.onclick = () => { const k = b.dataset.blk; MX.blk.has(k) ? MX.blk.delete(k) : MX.blk.add(k); renderMxOrder(host, d); });
  const zx = $('mxZx');
  if (zx) zx.onclick = async () => {
    zx.disabled = true; zx.textContent = '⏳ Tayyorlanmoqda…';
    try { await api('matrix/order_export', {...filters(), days: MX.days, mode: MX.mode}); zx.textContent = '✅ Botga yuborildi'; }
    catch (e) { zx.textContent = '❌ ' + e.message; }
    setTimeout(() => { zx.disabled = false; zx.textContent = '⬇ Zakaz Excel — botga yuborish'; }, 4000);
  };
}
async function renderMxList(host) {
  const seq = ++MX.seq;
  if (!MX.data) {
    host.innerHTML = `<div class="empty">Yuklanmoqda…</div>`;
    try { const d = await api('matrix/overview', filters()); if (seq !== MX.seq) return; MX.data = d; }
    catch (e) { if (seq === MX.seq) host.innerHTML = `<div class="errbox">${esc(e.message)}</div>`; return; }
  }
  const d = MX.data;
  if (!d.has) {
    host.innerHTML = `<div class="card"><div class="empty">Matritsa hali o'qilmagan.<br>${META.is_admin ? "Botga <b>/matritsa</b> deb yozing — Google Sheet'dan o'qiydi. Keyin har kuni 06:00 da o'zi yangilanadi." : "Administrator matritsani ulashini kuting."}</div></div>`;
    return;
  }
  if (!d.snap.b) { host.innerHTML = noStock(); return; }
  if (MX.view === 'zak') return renderMxOrder(host, d);
  if (MX.view === 'tash') return renderMxOutside(host);
  MX.G = {}; d.branches.forEach(b => { MX.G[b.id] = b; b.g = b.g || 'f'; });
  const KB = d.kpi_by || {f: d.kpi, m: null};
  const two = KB.f && KB.m && KB.f.branches && KB.m.branches;
  if (!two) MX.g = KB.f && KB.f.branches ? 'f' : 'm';
  const regs = (d.regions && d.regions[MX.g]) || [];
  if (MX.reg && !regs.some(r => r.id === MX.reg)) MX.reg = null;
  const catName = {}; (d.cats || []).forEach(c => { catName[c.id] = c.name; });
  if (MX.cat && !catName[MX.cat]) MX.cat = null;
  const vit = MX.view === 'vit';
  const base = mxRows(d, false), rows = mxRows(d, true);
  const K = mxAgg(rows);
  // kategoriyalar bloki (kategoriya filtrisiz)
  const byC = {}; base.forEach(r => (byC[r[1]] = byC[r[1]] || []).push(r));
  const cats = Object.entries(byC).map(([c, rs]) => ({id: +c, name: catName[c] || '—', A: mxAgg(rs)}))
    .sort((a, b) => (vit ? (a.A.fill ?? 999) - (b.A.fill ?? 999) : (a.A.pct ?? 999) - (b.A.pct ?? 999)));
  // filiallar
  const byB = {}; rows.forEach(r => (byB[r[0]] = byB[r[0]] || []).push(r));
  let brs = Object.entries(byB).map(([b, rs]) => ({b: MX.G[b], A: mxAgg(rs)}));
  if (vit && MX.over) brs = brs.filter(x => x.A.over > 0).sort((a, b) => b.A.over - a.A.over);
  else brs.sort((a, b) => (vit ? (a.A.fill ?? 999) - (b.A.fill ?? 999) : (a.A.pct ?? 999) - (b.A.pct ?? 999)) || a.b.name.localeCompare(b.b.name));
  const nod = vit || MX.cat ? [] : d.branches.filter(b => b.nodata && b.g === MX.g && (!MX.reg || b.region_id === MX.reg));
  const ub = d.sync.unbound;
  const gName = MX.g === 'm' ? "Mini do'konlar" : 'Filiallar';
  const kpis = vit ? `
      <div class="kpi mxhero"><span class="l">Vitrina to'lishi</span><span class="v num">${pct(K.fill)}</span>
        <span class="p num">turgan / sig'im · ${nf0.format(K.fon)} / ${nf0.format(K.cap)}</span></div>
      <div class="kpi"><span class="l">Bo'sh joy</span><span class="v num" style="color:var(--bad)">${nf0.format(K.empty)}</span>
        <span class="p num">omborda bor: <b>${nf0.format(K.emptyW)}</b></span></div>
      <div class="kpi"><span class="l">Matritsadan tashqari</span><span class="v num" style="color:var(--mxx2)">${pct(K.xs)}</span>
        <span class="p num">${nf0.format(K.x)} model</span></div>
      <button class="kpi mxkb${MX.over ? ' on' : ''}" id="mxOver"><span class="l">Sig'imdan ortiq ${MX.over ? '· ✓ filtr' : '›'}</span><span class="v num" style="color:var(--warn)">${nf0.format(K.over)}</span>
        <span class="p num">model · ${nf0.format(K.overPairs)} vitrinada</span></button>` : `
      <div class="kpi mxhero"><span class="l">Matritsa bajarilishi</span><span class="v num">${pct(K.pct)} ${K.d != null ? `<small>${mxPp(K.d)}</small>` : ''}</span>
        <span class="p num">${nf0.format(K.ok)} / ${nf0.format(K.pos)} poz.</span></div>
      <div class="kpi"><span class="l">Vitrina to'lishi</span><span class="v num">${pct(K.fill)}</span>
        <span class="p num">turgan / sig'im</span></div>
      <div class="kpi"><span class="l">Yo'q pozitsiya</span><span class="v num" style="color:var(--bad)">${nf0.format(K.miss)}</span>
        <span class="p num">kam: <b>${nf0.format(K.low)}</b></span></div>
      <div class="kpi"><span class="l">Omborda bor</span><span class="v num" style="color:var(--good)">${nf0.format(K.inwh)}</span>
        <span class="p">ombordan to'ldirsa bo'ladi</span></div>`;
  const catRow = c => {
    const A = c.A, on = MX.cat === c.id;
    return vit
      ? `<button class="mxrow cr${on ? ' on' : ''}" data-c="${c.id}"><span class="n">${esc(c.name)}</span><span class="pc num" style="color:${mxFillCol(A.fill)}">${pct(A.fill)}</span>
          ${mxBar2(A.onm, A.x, A.cap)}<span class="s num"><span>turgan <b>${nf0.format(A.on)}/${nf0.format(A.cap)}</b></span><span>bo'sh <b>${nf0.format(A.empty)}</b></span><span>ortiqcha <b>${nf0.format(A.over)}</b></span></span></button>`
      : `<button class="mxrow cr${on ? ' on' : ''}" data-c="${c.id}"><span class="n">${esc(c.name)}</span><span class="pc num" style="color:${mxCol(A.pct)}">${pct(A.pct)}</span>
          ${mxBar(A.pct)}<span class="s num">${mxPp(A.d)}<span>${nf0.format(A.ok)}/${nf0.format(A.pos)}</span><span>yo'q <b>${nf0.format(A.miss)}</b></span><span>kam <b>${nf0.format(A.low)}</b></span><span>omborda <b>${nf0.format(A.inwh)}</b></span></span></button>`;
  };
  const brRow = ({b, A}) => vit
    ? `<button class="mxrow" data-b="${b.id}"><span class="n">${esc(b.name)} ›</span><span class="pc num" style="color:${mxFillCol(A.fill)}">${pct(A.fill)}</span>
        ${mxBar2(A.onm, A.x, A.cap)}<span class="s num"><span>${esc(b.region)}</span><span>turgan <b>${nf0.format(A.on)}/${nf0.format(A.cap)}</b></span><span>bo'sh <b>${nf0.format(A.empty)}</b></span>${A.over ? `<span>ortiq <b>${nf0.format(A.over)}</b></span>` : ''}</span></button>`
    : `<button class="mxrow" data-b="${b.id}"><span class="n">${esc(b.name)} ›</span><span class="pc num" style="color:${mxCol(A.pct)}">${pct(A.pct)}</span>
        ${mxBar(A.pct)}<span class="s num">${mxPp(A.d)}<span>${esc(b.region)}${b.cluster ? ' · ' + esc(b.cluster) : ''}</span><span>yo'q <b>${nf0.format(A.miss)}</b></span><span>kam <b>${nf0.format(A.low)}</b></span><span>vitrina ${pct(A.fill)}</span></span></button>`;
  const ndRow = b => `<div class="mxrow nd"><span class="n">${esc(b.name)}</span><span class="pc">—</span>
          <span class="s">${esc(b.region)} · qoldiq faylida yo'q (${nf0.format(b.pos)} pozitsiya)</span></div>`;
  const regsHtml = () => {
    const R = {};
    brs.forEach(x => { const k = x.b.region_id; (R[k] = R[k] || {id: k, name: x.b.region, brs: [], nod: [], rows: []}).brs.push(x); });
    nod.forEach(b => { const k = b.region_id; (R[k] = R[k] || {id: k, name: b.region, brs: [], nod: [], rows: []}).nod.push(b); });
    rows.forEach(r => { const b = MX.G[r[0]]; if (b && R[b.region_id]) R[b.region_id].rows.push(r); });
    const list = Object.values(R).map(g => ({...g, A: mxAgg(vit && MX.over ? g.rows.filter(r => r[9] && r[10] > r[9]) : g.rows)}))
      .sort((a, b) => (vit ? (a.A.fill ?? 999) - (b.A.fill ?? 999) : (a.A.pct ?? 999) - (b.A.pct ?? 999)) || a.name.localeCompare(b.name));
    return list.map(g => {
      const op = MX.ropen.has(g.id), A = g.A, n = g.brs.length + g.nod.length;
      const v = vit ? A.fill : A.pct, col = vit ? mxFillCol(v) : mxCol(v);
      return `<button class="mxrow mxreg${op ? ' on' : ''}" data-reg="${g.id}"><span class="n">${op ? '▾' : '▸'} ${esc(g.name)} <small>${n} ta</small></span>
          <span class="pc num" style="color:${col}">${pct(v)}</span>${vit ? mxBar2(A.onm, A.x, A.cap) : mxBar(v)}
          <span class="s num">${vit ? `<span>turgan <b>${nf0.format(A.on)}/${nf0.format(A.cap)}</b></span><span>bo'sh <b>${nf0.format(A.empty)}</b></span>${A.over ? `<span>ortiq <b>${nf0.format(A.over)}</b></span>` : ''}`
            : `${mxPp(A.d)}<span>yo'q <b>${nf0.format(A.miss)}</b></span><span>kam <b>${nf0.format(A.low)}</b></span><span>omborda <b>${nf0.format(A.inwh)}</b></span>`}</span></button>
        ${op ? `<div class="mxsub">${g.brs.map(brRow).join('')}${g.nod.map(ndRow).join('')}</div>` : ''}`;
    }).join('');
  };
  host.innerHTML = `${mxViewSeg()}
    <div class="mxhr"><div class="hint">matritsa ${mxDt(d.sync.at)} · qoldiq ${dm(d.snap.b)}${!vit && d.prev ? ` · ▲▼ — ${dm(d.prev)} ga nisbatan` : ''}${MX.cat ? ` · <b>${esc(catName[MX.cat])}</b>` : ''}</div>
    ${two ? `<span class="gsw" id="mxSeg" role="group" aria-label="Filial turi"><button data-g="f" aria-pressed="${MX.g === 'f'}">🏪 Filial ${KB.f.branches}</button><button data-g="m" aria-pressed="${MX.g === 'm'}">Mini ${KB.m.branches}</button></span>` : ''}</div>
    <div class="kpis mxk">${kpis}</div>
    ${vit ? '' : '<section class="card dyn mxdaily" id="mxDaily"></section>'}
    ${!vit && ub && (ub.branches || ub.skus) ? `<div class="mxwarn">Bog'lanmagan: ${ub.branches ? `<b>${ub.branches}</b> filial` : ''}${ub.branches && ub.skus ? ' · ' : ''}${ub.skus ? `<b>${ub.skus}</b> SKU` : ''} — botda ${ub.branches ? '/yangi (filial)' : ''}${ub.branches && ub.skus ? ', ' : ''}${ub.skus ? "/matritsa → «⬇ Bog'lanish Excel»" : ''}</div>` : ''}
    ${cats.length > 1 ? mxBlock('c', "Kategoriyalar", cats.length, mxWorst(cats.map(c => ({name: c.name, A: c.A})), vit),
      `${cats.map(catRow).join('')}
      ${vit ? `<div class="mxleg"><span><i style="background:var(--accent)"></i>matritsa SKU</span><span><i style="background:var(--mxx)"></i>matritsadan tashqari</span><span><i class="e"></i>bo'sh</span></div>` : ''}
      <div class="hint mxbh">${MX.cat ? 'qayta bosing — kategoriya filtri olinadi' : 'kategoriyani bosing — pastdagi hammasi shu kategoriya bo\'yicha'}</div>`) : ''}
    ${mxBlock('b', gName + (MX.cat ? ' · ' + esc(catName[MX.cat]) : ''), brs.length + nod.length, mxWorst(brs.map(x => ({name: x.b.name, A: x.A})), vit),
      `<div class="mxgrp"><span class="seg mini" id="mxGrp"><button data-gr="reg" aria-pressed="${MX.grp === 'reg'}">Hudud bo'yicha</button><button data-gr="list" aria-pressed="${MX.grp === 'list'}">Ro'yxat</button></span>
        <span class="hint">${vit ? (MX.over ? "eng ko'p ortiqcha tepada" : "eng bo'sh tepada") : 'eng pasti tepada'}</span></div>
      ${MX.grp === 'reg' ? regsHtml() : `${brs.slice(0, MX.lim).map(brRow).join('')}${brs.length <= MX.lim ? nod.map(ndRow).join('') : ''}
        ${brs.length > MX.lim ? `<button class="more" id="mxMore">Yana ${nf0.format(brs.length - MX.lim)} ta ▾</button>` : ''}`}
      ${!brs.length && !nod.length ? `<div class="empty">Bu tanlovda matritsa pozitsiyasi yo'q</div>` : ''}`)}`;
  host.querySelectorAll('#mxSeg [data-g]').forEach(b => b.onclick = () => { if (MX.g === b.dataset.g) return; MX.g = b.dataset.g; MX.reg = null; MX.lim = 40; renderMxList(host); });
  mxWireView(host);
  host.querySelectorAll('[data-blk]').forEach(b => b.onclick = () => { const k = b.dataset.blk; MX.blk.has(k) ? MX.blk.delete(k) : MX.blk.add(k); renderMxList(host); });
  host.querySelectorAll('#mxGrp [data-gr]').forEach(b => b.onclick = () => { if (MX.grp === b.dataset.gr) return; MX.grp = b.dataset.gr; MX.lim = 40; renderMxList(host); });
  host.querySelectorAll('[data-reg]').forEach(b => b.onclick = () => { const k = +b.dataset.reg; MX.ropen.has(k) ? MX.ropen.delete(k) : MX.ropen.add(k); renderMxList(host); });
  host.querySelectorAll('[data-c]').forEach(b => b.onclick = () => { const c = +b.dataset.c; MX.cat = MX.cat === c ? null : c; MX.lim = 40; renderMxList(host); });
  const ov = $('mxOver'); if (ov) ov.onclick = () => { MX.over = !MX.over; MX.lim = 40; renderMxList(host); };
  host.querySelectorAll('[data-b]').forEach(b => b.onclick = () => { MX.y = window.scrollY; MX.br = +b.dataset.b; MX.bd = null; MX.open = {}; MX.exLim = 15; renderMx(); syncBack(); window.scrollTo(0, 0); });
  const mo = $('mxMore'); if (mo) mo.onclick = () => { MX.lim += 40; renderMxList(host); };
  if (!vit) mxDailyMx();
}
function renderMxVitBranch(host) {
  const d = MX.data, b = MX.G[MX.br];
  const catName = {}; (d.cats || []).forEach(c => { catName[c.id] = c.name; });
  const rows = d.bc.filter(r => r[0] === MX.br && (!MX.cat || r[1] === MX.cat));
  const A = mxAgg(rows);
  const cards = rows.map(r => ({r, A: mxAgg([r])})).sort((a, b) => (a.A.fill ?? 999) - (b.A.fill ?? 999)).map(({r, A: c}) => {
    const cap = r[9], on = r[10], e = cap ? Math.max(0, cap - on) : 0, o = cap ? Math.max(0, on - cap) : 0;
    return `<div class="card mxcat"><div class="h"><b>${esc(catName[r[1]] || '—')}</b><span class="num" style="color:${mxFillCol(c.fill)}">${nf0.format(on)}/${cap == null ? '—' : nf0.format(cap)}</span></div>
      ${mxBar2(c.onm, c.x, cap)}<span class="hint num">matritsa SKU ${nf0.format(c.onm)} · tashqari ${nf0.format(c.x)} · ${o ? `<b style="color:var(--warn)">sig'imdan ${o} ortiq</b>` : e ? `bo'sh ${e}` : "to'liq ✓"}</span>
      ${e ? `<div class="mxfill"><b>Bo'sh ${e} joyga:</b> ${r[4] ? `matritsada bor, filialda yo'q ${nf0.format(r[4])} SKU — omborda ${nf0.format(r[7])} tasi bor` : "matritsadagi hamma SKU filialda bor — sig'im matritsadan katta"}</div>` : ''}</div>`;
  }).join('');
  host.innerHTML = `<button class="tchip back" id="mxBack">‹ ${MX.g === 'm' ? "Mini do'konlar" : 'Filiallar'}</button>
    <div class="tot mxtot"><div class="r1"><b>${esc(b.name)}</b><span class="v num">${pct(A.fill)}</span></div>
      <span class="l num">vitrina to'lishi · turgan ${nf0.format(A.on)}/${nf0.format(A.cap)} · bo'sh ${nf0.format(A.empty)}${A.over ? ` · ortiq ${nf0.format(A.over)}` : ''}</span></div>
    ${cards || `<div class="card"><div class="empty">Ma'lumot yo'q</div></div>`}
    <button class="btn ghost" id="mxToMx">Yetishmagan SKU ro'yxati — «Matritsa bajarilishi»</button>`;
  $('mxBack').onclick = mxBack;
  $('mxToMx').onclick = () => { MX.view = 'mx'; MX.bd = null; renderMx(); };
}
function mxItem(it) {
  const w = it.wh > 0;
  return `<div class="mxit"><span class="n">${esc(it.name)}</span>
    <span class="tg ${w ? 'ok' : 'no'}">${w ? 'ombordan yuborish' : 'zakazga'}</span>
    <span class="s num">turishi ${nf0.format(it.need)} · bor ${nf0.format(it.have)} · omborda ${nf0.format(it.wh)} · 30 kun savdo ${nf0.format(it.s30)}</span></div>`;
}
async function renderMxBranch(host) {
  const seq = ++MX.seq;
  if (!MX.bd) {
    host.innerHTML = `<button class="tchip back" id="mxBack">‹ ${MX.g === 'm' ? "Mini do'konlar" : 'Filiallar'}</button><div class="empty">Yuklanmoqda…</div>`;
    $('mxBack').onclick = mxBack;
    try { const d = await api('matrix/branch', {...filters(), branch_id: MX.br}); if (seq !== MX.seq) return; MX.bd = d; }
    catch (e) { if (seq === MX.seq) host.innerHTML = `<button class="tchip back" id="mxBack">‹ ${MX.g === 'm' ? "Mini do'konlar" : 'Filiallar'}</button><div class="errbox">${esc(e.message)}</div>`; $('mxBack').onclick = mxBack; return; }
  }
  const d = MX.bd, b = d.branch;
  const ov = MX.data && MX.data.branches ? MX.data.branches.find(x => x.id === b.id) : null;
  const dc = d.cats.filter(c => !MX.cat || c.id === MX.cat);
  const pos = dc.reduce((s, c) => s + c.pos, 0), ok = dc.reduce((s, c) => s + c.ok, 0);
  const miss = dc.reduce((s, c) => s + c.miss, 0), low = dc.reduce((s, c) => s + c.low, 0);
  const p = pos ? ok / pos * 100 : null;
  const cats = d.cats.filter(c => !MX.cat || c.id === MX.cat).map(c => {
    const vc = c.cap ? (c.on >= c.cap ? 'var(--good)' : c.on / c.cap >= 0.75 ? 'var(--warn)' : 'var(--bad)') : 'var(--muted)';
    const n = MX.open[c.id] || 8;
    const rest = [c.miss ? `${c.miss} yo'q` : '', c.low ? `${c.low} kam` : ''].filter(Boolean).join(' · ') || "to'liq ✓";
    return `<div class="card mxcat"><div class="h"><b>${esc(c.name)}</b><span class="num" style="color:${vc}">vitrina ${nf0.format(c.on)}/${c.cap == null ? '—' : nf0.format(c.cap)}</span></div>
      ${mxBar(c.pct)}<span class="hint num">matritsa ${c.ok}/${c.pos} · ${rest}</span>
      ${c.items.slice(0, n).map(mxItem).join('')}
      ${c.items.length > n ? `<button class="more" data-more="${c.id}">Yana ${c.items.length - n} ta ▾</button>` : ''}</div>`;
  }).join('');
  const ex = d.extra;
  const exHtml = ex && ex.n ? `<div class="card mxcat"><div class="h"><b>Matritsadan tashqari qoldiq</b><span class="num" style="color:var(--s7)">${nf0.format(ex.qty)} dona</span></div>
      <span class="hint num">filialda turibdi, lekin matritsada yo'q · ${ex.n} SKU · tannarxi ${smoney(ex.cost)}</span>
      ${ex.items.slice(0, MX.exLim).map(x => `<div class="mxit"><span class="n">${esc(x.name)}</span><span class="q num">${nf0.format(x.qty)} dona</span>
        <span class="s num">${esc(x.cat)} · tannarx ${smoney(x.cost)} · 30 kun savdo ${nf0.format(x.s30)}</span></div>`).join('')}
      ${Math.min(ex.items.length, ex.n) > MX.exLim ? `<button class="more" id="mxExMore">Yana ${Math.min(ex.items.length, ex.n) - MX.exLim} ta ▾</button>` : ''}
      ${ex.n > ex.items.length ? `<span class="hint">eng qimmat ${ex.items.length} tasi ko'rsatildi</span>` : ''}</div>` : '';
  host.innerHTML = `<button class="tchip back" id="mxBack">‹ ${MX.g === 'm' ? "Mini do'konlar" : 'Filiallar'}</button>
    <div class="tot mxtot"><div class="r1"><b>${esc(b.name)}</b><span class="v num">${pct(p)}</span></div>
      <span class="l num">${ov && ov.d != null ? mxPp(ov.d) + ' · ' : ''}${esc(b.region)}${b.cluster ? ' · ' + esc(b.cluster) : ''} · ombor: ${esc(b.wh || '—')} · yo'q ${miss} · kam ${low}</span></div>
    ${d.nodata ? `<div class="mxwarn">Bu filial ${dm(d.snap.b)} qoldiq faylida yo'q — hamma pozitsiya «yo'q» ko'rinadi.</div>` : ''}
    ${cats || `<div class="card"><div class="empty">Bu tanlovda matritsa pozitsiyasi yo'q</div></div>`}${exHtml}`;
  $('mxBack').onclick = mxBack;
  host.querySelectorAll('[data-more]').forEach(x => x.onclick = () => { const k = x.dataset.more; MX.open[k] = (MX.open[k] || 8) + 20; renderMxBranch(host); });
  const em = $('mxExMore'); if (em) em.onclick = () => { MX.exLim += 30; renderMxBranch(host); };
}

// ============================================================ KPI (Reja → 🎯 KPI)
// Oylik maqsadlar kategoriya kesimida: nematritsa $ (hammasi / toza / boshqa joyda matritsada) va toza variant soni;
// filial / ombor / jami. Kunlik o'zgarishga urg'u; kategoriya yoki mas'ul kesimida.
const KP = {fsc: 'b', fcmp: 'day', by: 'cat', owner: null, facts: null, view: (() => { try { return localStorage.getItem('rjView') === 'kpi' ? 'kpi' : 'plan'; } catch (e) { return 'plan'; } })(),
            month: null, data: null, item: null, seq: 0, bdk: 'brand',
            kv: (() => { try { const v = localStorage.getItem('kpKv'); return ['all', 'usd', 'sku'].includes(v) ? v : 'all'; } catch (e) { return 'all'; } })()};
const KP_ST = {on: ['g', "yo'lda"], behind: ['r', 'orqada'], up: ['r', "o'smoqda ▲"], ok: ['g', 'bajarildi ✓'], fail: ['r', 'bajarilmadi'], nodata: ['n', "ma'lumot yo'q"]};
const KP_MET = {ox_usd: 'Nematritsa $ (hammasi)', ox_tusd: 'Toza nematritsa $', ox_musd: 'Boshqa joyda matritsada $', ox_sku: 'Toza nematritsa, variant'};
// qatorlar uchun qisqa nom (variant — «ta» birligi bilan ajraladi)
const KP_SHORT = {ox_usd: 'Nematritsa $', ox_tusd: 'Toza nematritsa $', ox_musd: 'Boshqa joyda $', ox_sku: 'Toza nematritsa, ta'};
const KP_SC = {b: 'Filiallar', w: 'Omborlar', a: 'Filial + ombor'};
const KP_MON = ['Yanvar', 'Fevral', 'Mart', 'Aprel', 'May', 'Iyun', 'Iyul', 'Avgust', 'Sentabr', 'Oktabr', 'Noyabr', 'Dekabr'];
const kpMonName = m => { const [y, mm] = m.split('-').map(Number); return `${KP_MON[mm - 1]} ${y}`; };
const kpShift = (m, k) => { const [y, mm] = m.split('-').map(Number), t = y * 12 + mm - 1 + k; return `${Math.floor(t / 12)}-${String(t % 12 + 1).padStart(2, '0')}`; };
const kpCnt = met => ['ox_sku', 'ox_msku', 'ox_asku', 'ox_qty', 'ox_tqty', 'ox_mqty'].includes(met);
// «Hozirgi holat» filtri: tur → [$, variant, dona] ko'rsatkichlari va kategoriya oynasidagi kalit
const KP_FK = {t: {n: '🧩 Toza', m: ['ox_tusd', 'ox_sku', 'ox_tqty'], k: 'toza'},
               m: {n: '↔️ Boshqa joyda', m: ['ox_musd', 'ox_msku', 'ox_mqty'], k: 'boshqa'},
               a: {n: 'Σ Hammasi', m: ['ox_usd', 'ox_asku', 'ox_qty'], k: 'hammasi'}};
// izoh (kichik shriftda): KPI — faqat toza nematritsa
const KP_NOTE = `<div class="kpnote">🧩 <b>Toza nematritsa</b> — qoldig'i bor, lekin <b>hech bir</b> filial matritsasida yo'q tovar (chiqarish / tugatish kerak). KPI shu bo'yicha.
  <br>Nematritsa <b>(hammasi)</b> = toza + ↔️ <b>boshqa joyda matritsada</b> — shu joy matritsasida yo'q, lekin boshqa filial matritsasida bor (ko'chirish kerak).</div>`;
const kpV = (met, v) => v == null ? '—' : kpCnt(met) ? nf0.format(Math.round(v)) + ' ta' : usd(v);
const kpD = (met, v, z) => { if (v == null) return '—'; if (Math.abs(v) < (kpCnt(met) ? 0.5 : 1)) return '±0';
  return (v > 0 ? '+' : '−') + (kpCnt(met) ? nf0.format(Math.round(Math.abs(v))) + (z ? '' : ' ta') : usd(Math.abs(v))); };
const kpDc = v => v == null || Math.abs(v) < 0.5 ? 'mu' : v > 0 ? 'bd' : 'gd';   // ko'payish — yomon
const kpGoalTxt = x => x.goal_type === 'pct' ? `−${nf0.format(x.goal)}% → ${kpV(x.metric, x.target)}` : `≤ ${kpV(x.metric, x.goal)}`;
function kpSpark(a, col) {
  if (!a || a.length < 2) return '';
  const mx = Math.max(...a), mn = Math.min(...a);
  return `<svg class="kspark" viewBox="0 0 92 28" aria-hidden="true"><polyline fill="none" stroke="${col}" stroke-width="2" stroke-linejoin="round" points="${a.map((v, i) => `${(i / (a.length - 1) * 88 + 2).toFixed(1)},${(25 - (v - mn) / (mx - mn || 1) * 22).toFixed(1)}`).join(' ')}"/></svg>`;
}
function rjSync() {        // Reja tabi: «📈 Reja | 🎯 KPI»
  const k = KP.view === 'kpi';
  document.querySelectorAll('#rjSeg [data-r]').forEach(b => b.setAttribute('aria-pressed', b.dataset.r === KP.view));
  $('plCtl').hidden = k; $('plBody').hidden = k; $('kpiBody').hidden = !k;
  if (TAB === 'Reja') $('upTitle').textContent = k ? 'KPI' : 'Reja bajarilishi';
  if (k) renderKpi();
}
document.querySelectorAll('#rjSeg [data-r]').forEach(b => b.onclick = () => {
  if (KP.view === b.dataset.r) return;
  KP.view = b.dataset.r; KP.item = null;
  try { localStorage.setItem('rjView', KP.view); } catch (e) {}
  rjSync(); window.scrollTo(0, 0);
});
async function renderKpi(force) {
  const host = $('kpiBody'), seq = ++KP.seq;
  if (!KP.month) KP.month = tashToday().slice(0, 7);
  if (KP.item) return renderKpiItem();
  if (!KP.data || KP.data.month !== KP.month || force) {
    host.innerHTML = `${kpNav()}<div class="empty">Yuklanmoqda…</div>`; kpNavWire(host);
    try {
      const [d, f] = await Promise.all([api('kpi/list', {month: KP.month}), api('kpi/facts', {month: KP.month}).catch(() => null)]);
      if (seq !== KP.seq) return; KP.data = d; KP.facts = f;
    } catch (e) { host.innerHTML = `${kpNav()}<div class="errbox">${esc(e.message)}</div>`; kpNavWire(host); return; }
  }
  const d = KP.data, adm = META.is_admin;
  let its = d.items;
  const n = (L, s) => L.filter(x => s.includes(x.status)).length;
  // bugun eng ko'p yomonlashgani tepada: orqada/o'smoqda, keyin kunlik o'zgarish (boshlang'ichga nisbatan)
  const sev = x => (['behind', 'up', 'fail'].includes(x.status) ? 1e6 : 0) + (x.dd || 0) / Math.max(1, Math.abs(x.start || 1)) * 1e4;
  const owners = {}; its.forEach(x => { const o = x.owner || "— mas'ul yo'q"; (owners[o] = owners[o] || []).push(x); });
  let body = '';
  if (KP.by === 'own' && !KP.owner) {
    body = its.length ? `<div class="kown"><div class="r h"><span>Mas'ul</span><span>KPI</span><span>orqada</span><span>kechadan</span></div>
      ${Object.entries(owners).sort((a, b) => n(b[1], ['behind', 'up', 'fail']) - n(a[1], ['behind', 'up', 'fail'])).map(([o, L]) => {
        const up = L.filter(x => (x.dd || 0) > 0).length, dn = L.filter(x => (x.dd || 0) < 0).length, cats = new Set(L.map(x => x.cat)).size;
        return `<button class="r" data-own="${esc(o)}"><span><b>${esc(o)}</b><small>${cats} kategoriya</small></span><span>${L.length}</span><span class="${n(L, ['behind', 'up', 'fail']) ? 'bd' : 'gd'}">${n(L, ['behind', 'up', 'fail'])}</span>
          <span><small class="gd">▼ ${dn}</small><small class="bd">▲ ${up}</small></span></button>`; }).join('')}</div>
      <div class="hint">«Kechadan» — nechta KPI yaxshilandi (▼ kamaydi) va nechtasi yomonlashdi (▲ ko'paydi). Mas'ul — «Mas'ullar ro'yxati» faylidan (kategoriya mas'uli). Bossangiz — uning KPI'lari.</div>`
      : `<div class="hint">${kpMonName(d.month)} uchun KPI hali qo'yilmagan.</div>`;
  } else {
    if (KP.by === 'own' && KP.owner) its = owners[KP.owner] || [];
    its = [...its].sort((a, b) => sev(b) - sev(a));
    body = `${KP.by === 'own' ? `<button class="tchip back" id="kpOwnBack">‹ Hamma mas'ullar</button><div class="sec"><h2>${esc(KP.owner)}</h2></div>` : ''}
      ${its.length ? `<div class="ksum"><div>KPI<b>${its.length}</b></div><div class="g">yo'lda<b>${n(its, ['on', 'ok'])}</b></div><div class="r">orqada<b>${n(its, ['behind', 'up', 'fail'])}</b></div></div>
        ${kpList(its, sev)}${KP_NOTE}`
        : `<div class="hint">${kpMonName(d.month)} uchun KPI hali qo'yilmagan${adm ? ' — pastdagi hozirgi holatdan kategoriyani bosib qo\'yishingiz mumkin' : ''}.</div>`}`;
  }
  host.innerHTML = `${kpNav(d)}${body}
    ${adm ? `<div class="kadd"><button class="p" id="kpAdd">＋ KPI qo'shish</button>${d.prev_n ? `<button id="kpCopy">⧉ O'tgan oydan (${d.prev_n})</button>` : ''}<button id="kpXl">⬇ Excel</button></div>`
      : (d.items.length ? `<div class="kadd"><button id="kpXl">⬇ Excel</button></div>` : '')}
    ${kpFacts(d.items)}
    <p class="foot">Nematritsa — joy matritsasida yo'q tovar qoldig'i: 🧩 toza (hech bir filial matritsasida yo'q) + ↔️ boshqa joyda matritsada (boshqa filial matritsasida bor). Qiymatlar har kungi qoldiq fayllaridan. Reja yo'li — oy boshidan maqsadgacha to'g'ri chiziq.${adm ? ' Excel — shu oy KPI\'lari; o\'zgartirib, botga yoki «📥» ga qayta yuklasangiz, fayldagi oy(lar) KPI\'lari almashtiriladi.' : ''}</p>`;
  kpNavWire(host);
  host.querySelectorAll('[data-kby]').forEach(b => b.onclick = () => { KP.by = b.dataset.kby; KP.owner = null; renderKpi(); });
  host.querySelectorAll('[data-kv]').forEach(b => b.onclick = () => { KP.kv = b.dataset.kv; try { localStorage.setItem('kpKv', KP.kv); } catch (e) {} renderKpi(); });
  host.querySelectorAll('[data-own]').forEach(b => b.onclick = () => { KP.owner = b.dataset.own; renderKpi(); window.scrollTo(0, 0); });
  const ob = $('kpOwnBack'); if (ob) ob.onclick = () => { KP.owner = null; renderKpi(); };
  host.querySelectorAll('[data-k]').forEach(b => b.onclick = () => { KP.item = {id: +b.dataset.k, data: null}; renderKpi(); window.scrollTo(0, 0); });
  const a = $('kpAdd'); if (a) a.onclick = () => kpForm(null);
  host.querySelectorAll('[data-fsc]').forEach(b => b.onclick = () => { KP.fsc = b.dataset.fsc; renderKpi(); });
  host.querySelectorAll('[data-fcmp]').forEach(b => b.onclick = () => { KP.fcmp = b.dataset.fcmp; renderKpi(); });
  host.querySelectorAll('[data-fk]').forEach(b => b.onclick = () => { KP.fk = b.dataset.fk; renderKpi(); });
  host.querySelectorAll('[data-fc]').forEach(b => b.onclick = () => kpCatSheet(+b.dataset.fc));
  const fx = $('kpFx'); if (fx) fx.onclick = async () => { const t = fx.textContent; fx.disabled = true; fx.textContent = 'Tayyorlanmoqda…';
    try { const r = await api('kpi/facts_export', {month: KP.month, scope: KP.fsc || 'b', kind: KP.fk || 't'}); fx.textContent = `✅ Botga yuborildi (${r.n} SKU)`; } catch (e) { fx.textContent = '❌ ' + e.message; }
    setTimeout(() => { fx.textContent = t; fx.disabled = false; }, 4000); };
  const c = $('kpCopy'); if (c) c.onclick = async () => { c.disabled = true; try { await api('kpi/copy', {month: KP.month}); KP.data = null; renderKpi(); } catch (e) { c.textContent = '❌ ' + e.message; } };
  const x = $('kpXl'); if (x) x.onclick = async () => { const t = x.textContent; x.disabled = true; x.textContent = 'Tayyorlanmoqda…';
    try { await api('kpi/export', {month: KP.month}); x.textContent = '✅ Botga yuborildi'; } catch (e) { x.textContent = '❌ ' + e.message; }
    setTimeout(() => { x.textContent = t; x.disabled = false; }, 4000); };
}
// KPI ro'yxati: «Birlashma» — kategoriya kartasi, ichida KPI qatorlari; «Summa» / «Variant» — bitta birlikdagi jadval
function kpRow(x, withCat) {
  const m = x.metric, st = ['on', 'ok'].includes(x.status) ? 'g' : x.status === 'nodata' ? 'n' : 'r';
  const sh = v => kpCnt(m) ? nf0.format(Math.round(v)) : usd(v).replace(/ \$$/, '');
  const g = x.gap == null ? '' : ['behind', 'up', 'fail'].includes(x.status) ? `orqada ${kpCnt(m) ? nf1.format(Math.abs(x.gap)) + ' ta' : sh(Math.abs(x.gap))}`
    : `oldinda ${kpCnt(m) ? nf1.format(Math.abs(x.gap)) + ' ta' : sh(Math.abs(x.gap))}`;
  const nm = withCat ? esc(x.cat) : esc(KP_SHORT[m] || x.metric_name);
  const sub = withCat ? `${esc(KP_SHORT[m] || '')}${x.scope !== 'b' ? ' · ' + KP_SC[x.scope].toLowerCase() : ''} · ${g}` : `${g}${x.scope !== 'b' ? ' · ' + KP_SC[x.scope].toLowerCase() : ''}`;
  return `<button class="ktr" data-k="${x.id}"><span class="dot ${st}"></span><span class="nm"><b>${nm}</b><small>${sub}</small><span class="bar"><i class="${st}" style="width:${(x.pct || 0).toFixed(0)}%"></i></span></span>
    <span class="mu">${x.start == null ? '—' : sh(x.start)}</span><span><b>${x.cur == null ? '—' : sh(x.cur)}</b><small class="${(x.pct || 0) >= (x.exp_pct || 0) ? 'gd' : 'bd'}">${nf0.format(x.pct || 0)}%</small></span><span class="mu">≤ ${x.target == null ? '—' : sh(x.target)}</span><span class="${kpDc(x.dd)}">${kpD(m, x.dd, true).replace(/ \$$/, '')}</span></button>`;
}
function kpList(its, sev) {
  const kv = KP.kv, seg = `<span class="gsw kvseg">${[['all', 'Birlashma'], ['usd', '💵 Summa'], ['sku', '🔢 Variant']].map(([k, l]) => `<button data-kv="${k}" aria-pressed="${kv === k}">${l}</button>`).join('')}</span>`;
  const head = l => `<div class="ktr h"><span></span><span>${l}</span><span>${KP.data && KP.data.dates && KP.data.dates.length ? dm(KP.data.dates[0]) : 'boshi'}</span><span>bugun<br>bajarildi</span><span>maqsad</span><span>kechadan</span></div>`;
  const hint = `<div class="hint">🔴 orqada · 🟢 yo'lda; birinchi ustun — oy boshidagi holat; «bajarildi» — oy boshidan maqsadgacha yo'lning necha foizi bosilgan (yashil — reja yo'lida yoki oldinda); chiziq — shu foiz; «kechadan» — oldingi qoldiq kuniga nisbatan (qizil — ko'paydi, yashil — kamaydi). Qatorni bossangiz — tafsilot: kunlik grafik, brend / filial / SKU.</div>`;
  if (kv === 'all') {
    const C = new Map();
    its.forEach(x => { const c = C.get(x.category_id) || {cat: x.cat, owner: x.owner, L: [], w: -1e18}; c.L.push(x); c.w = Math.max(c.w, sev(x)); C.set(x.category_id, c); });
    const ord = {ox_usd: 0, ox_tusd: 1, ox_musd: 2, ox_sku: 3};
    return seg + [...C.values()].sort((a, b) => b.w - a.w).map(c => `<div class="kbox"><div class="hd"><b>${esc(c.cat)}</b><small>${esc(c.owner || '')}</small></div>
      ${head('KPI')}${c.L.sort((a, b) => ord[a.metric] - ord[b.metric]).map(x => kpRow(x, false)).join('')}</div>`).join('') + hint;
  }
  const L = its.filter(x => kv === 'sku' ? x.metric === 'ox_sku' : x.metric !== 'ox_sku').sort((a, b) => sev(b) - sev(a));
  return seg + (L.length ? `<div class="kbox">${head('Kategoriya')}${L.map(x => kpRow(x, true)).join('')}</div>${kv === 'usd' ? '<div class="hint">Summalar — $.</div>' : ''}`
    : `<div class="card"><div class="empty">${kv === 'sku' ? 'Variant' : 'Summa'} bo'yicha KPI yo'q</div></div>`) + hint;
}
function kpCard(x) {
  const [c, t] = KP_ST[x.status] || KP_ST.nodata, m = x.metric;
  const dd = x.dd, cls = dd == null || Math.abs(dd) < (kpCnt(m) ? 0.5 : 1) ? 'nil' : dd > 0 ? 'bad' : 'good';
  const gap = kpGapTxt(x);
  return `<button class="kc kc2" data-k="${x.id}"><span class="h"><span><b>${esc(x.cat)}</b><small>${esc(KP_MET[m] || x.metric_name)} · ${KP_SC[x.scope]}${KP.by === 'cat' && x.owner ? ' · ' + esc(x.owner) : ''}</small></span><span class="st ${c}">${t}</span></span>
    <span class="n3"><span>${x.start_date ? dm(x.start_date) : 'boshi'}<b>${kpV(m, x.start)}</b></span><span class="cur">bugun<b>${kpV(m, x.cur)}</b></span><span>maqsad<b>${kpGoalTxt(x).replace(/^−\d+% → /, '≤ ')}</b></span></span>
    <span class="kday ${cls}"><span class="d">${kpD(m, dd)}</span><span class="x">${x.prev_date ? `${dm(x.prev_date)} dan` : 'kechadan'}${kpNeedTxt(x) ? `<br>${kpNeedTxt(x)}` : ''}</span>${kpSpark(x.spark, cls === 'good' ? 'var(--good)' : cls === 'bad' ? 'var(--bad)' : 'var(--muted)')}</span>
    ${gap ? `<span class="kgap">${gap}${x.goal_type === 'pct' ? ` · maqsad ${kpGoalTxt(x)}` : ''}</span>` : ''}</button>`;
}
// reja yo'lidan farq (holat bilan bir xil): orqada / oldinda; variant — kasr bilan (yo'l kasr bo'ladi)
function kpGapTxt(x) {
  const m = x.metric;
  if (x.gap == null || x.status === 'nodata') return '';
  if (x.status === 'ok' || x.status === 'fail') return `Oy yakuni: ${kpV(m, x.cur)}`;
  const v = Math.abs(x.gap), tx = kpCnt(m) ? nf1.format(v) + ' ta' : usd(v), lf = x.left ? ` · ${x.left} kun qoldi` : '';
  return ['behind', 'up'].includes(x.status) ? `Reja yo'lidan <b class="bd">${tx}</b> orqada${lf}` : `Reja yo'lidan <b class="gd">${tx}</b> oldinda${lf}`;
}
// kuniga kerak: $ — kuniga; variant — oy oxirigacha jami (kuniga kasr chiqadi)
function kpNeedTxt(x) {
  if (!x.need_day || !x.left) return '';
  return kpCnt(x.metric) ? `oy oxirigacha kerak: <b>${kpD(x.metric, x.target - x.cur)}</b>` : `kuniga kerak: <b>${kpD(x.metric, x.need_day)}</b>`;
}
// «Hozirgi holat»: toza va boshqa joyda matritsada — $ va variant; kechadan yoki oy boshidan
function kpFacts(its) {
  const f = KP.facts; if (!f || !f.rows || !f.rows.length) return '';
  const sc = KP.fsc || 'b', i0 = KP.fcmp === 'month' ? 0 : 1, has = new Set(its.map(x => x.category_id + '|' + x.metric + '|' + x.scope));
  const fk = KP.fk || 't', K = KP_FK[fk], [mu, ms, mq] = K.m;
  const g = (r, m) => r[sc + '_' + m] || [null, null, null];
  const dl = (m, v) => { const a = v[i0], b = v[2]; if (a == null || b == null) return ''; const z = b - a;
    return `<small class="${kpDc(z)}">${Math.abs(z) < (kpCnt(m) ? 0.5 : 1) ? '±0' : (z > 0 ? '▲ ' : '▼ ') + (kpCnt(m) ? nf0.format(Math.round(Math.abs(z))) : usd(Math.abs(z)))}</small>`; };
  const num = (m, v) => v == null ? '—' : kpCnt(m) ? nf0.format(Math.round(v)) : usd(v);
  const tgt = r => fk === 't' && (has.has(r.id + '|ox_tusd|' + sc) || has.has(r.id + '|ox_sku|' + sc)) ? '🎯 ' : '';
  const tot = m => [0, 1, 2].map(i => f.rows.reduce((t, r) => t + (g(r, m)[i] || 0), 0));
  const rows = [...f.rows].sort((a, b) => (g(b, mu)[2] || 0) - (g(a, mu)[2] || 0));
  const ds = (f.sdates && f.sdates[sc]) || f.dates || [];
  const c3 = (m, v, pre = '') => `<span><b>${pre}${num(m, v[2])}</b>${dl(m, v)}</span>`;
  return `<div class="sec"><h2>📊 Hozirgi holat</h2><span class="gsw">${Object.entries(KP_SC).map(([k, l]) => `<button data-fsc="${k}" aria-pressed="${sc === k}">${k === 'a' ? 'Jami' : l}</button>`).join('')}</span></div>
    <div class="seg kfk">${Object.entries(KP_FK).map(([k, x]) => `<button data-fk="${k}" aria-pressed="${fk === k}">${x.n}</button>`).join('')}</div>
    <div class="kmon"><span class="gsw">${[['day', 'Kechadan'], ['month', 'Oy boshidan']].map(([k, l]) => `<button data-fcmp="${k}" aria-pressed="${KP.fcmp === k}">${l}</button>`).join('')}</span><span class="hint">${ds.length ? `${dm(ds[i0])} → ${dm(ds[2])}` : ''}</span></div>
    <div class="kc kf3"><div class="tb h"><span>Kategoriya</span><span>$</span><span>variant</span><span>dona</span></div>
    ${rows.map(r => `<button class="tb" data-fc="${r.id}"><span><b>${esc(r.name)}</b>${r.owner ? `<small class="mu">${esc(r.owner)}</small>` : ''}</span>${c3(mu, g(r, mu), tgt(r))}${c3(ms, g(r, ms))}${c3(mq, g(r, mq))}</button>`).join('')}
    <div class="tb t"><span><b>Jami</b></span>${c3(mu, tot(mu))}${c3(ms, tot(ms))}${c3(mq, tot(mq))}</div></div>
    <div class="kpnote">Filtr: <b>🧩 Toza</b> — hech bir filial matritsasida yo'q · <b>↔️ Boshqa joyda</b> — bu joy matritsasida yo'q, boshqa filial matritsasida bor · <b>Σ Hammasi</b> = toza + boshqa joyda. Ustunlar: $ (tannarx), variant (turli SKU), dona (qoldiq). ▼ yashil — kamaygan, ▲ qizil — ko'paygan. 🎯 — KPI qo'yilgan. Kategoriyani bossangiz — shu filtr bo'yicha brend / joy / SKU.</div>
    <button class="btn ghost" id="kpFx">⬇ Ro'yxat — Excel (${K.n} · ${sc === 'a' ? 'jami' : KP_SC[sc].toLowerCase()})</button>`;
}
// kategoriya: toza va boshqa joyda — brend / joy / SKU kesimida
async function kpCatSheet(cid) {
  const r = (KP.facts.rows || []).find(x => x.id === cid) || {name: ''}, adm = META.is_admin;
  const st = {k: KP_FK[KP.fk || 't'].k, by: 'brand'};
  const h = openSheetBox(esc(r.name), `<div id="kcs"><div class="empty">Yuklanmoqda…</div></div>`,
    adm ? `<button class="btn primary" id="kcsAdd" style="flex:1">＋ KPI qo'yish</button>` : '');
  if (adm) h.querySelector('#kcsAdd').onclick = () => { closeSheet(); kpForm({category_id: cid, scope: KP.fsc || 'b'}); };
  let d;
  try { d = await api('kpi/cat', {month: KP.month, category_id: cid, scope: KP.fsc || 'b', cmp: KP.fcmp}); }
  catch (e) { const b = h.querySelector('#kcs'); if (b) b.innerHTML = `<div class="errbox">${esc(e.message)}</div>`; return; }
  const draw = () => {
    const b = h.querySelector('#kcs'); if (!b) return;
    const cnt = st.k.endsWith('_n'), met = cnt ? 'ox_sku' : 'ox_usd', L = (d[st.k] || {})[st.by] || [];
    const base = st.k.replace(/_n$/, '');
    const byOpts = cnt ? [['brand', 'Brend'], ['sku', 'SKU']] : [['brand', 'Brend'], ['place', 'Joy'], ['sku', 'SKU']];
    if (cnt && st.by === 'place') st.by = 'brand';
    b.innerHTML = `<div class="hint">${KP_SC[KP.fsc || 'b']} · ${d.dates ? `${dm(d.dates[0])} → ${dm(d.dates[1])}` : ''}</div>
      <span class="gsw">${[['toza', '🧩 Toza'], ['boshqa', '↔️ Boshqa joyda'], ['hammasi', 'Σ Hammasi']].map(([k, l]) => `<button data-ck="${k}${cnt ? '_n' : ''}" aria-pressed="${base === k}">${l}</button>`).join('')}</span>
      <span class="gsw">${[['', '$'], ['_n', 'variant']].map(([k, l]) => `<button data-cu="${k}" aria-pressed="${(cnt ? '_n' : '') === k}">${l}</button>`).join('')}</span>
      <span class="gsw">${byOpts.map(([k, l]) => `<button data-cb="${k}" aria-pressed="${st.by === k}">${l}</button>`).join('')}</span>
      ${L.length ? kpDiffTable(L, met, {brand: 'Brend', place: 'Joy', sku: 'Tovar'}[st.by]) : `<div class="empty">Yo'q 👍</div>`}`;
    b.querySelectorAll('[data-ck]').forEach(x => x.onclick = () => { st.k = x.dataset.ck; draw(); });
    b.querySelectorAll('[data-cu]').forEach(x => x.onclick = () => { st.k = base + x.dataset.cu; draw(); });
    b.querySelectorAll('[data-cb]').forEach(x => x.onclick = () => { st.by = x.dataset.cb; draw(); });
  };
  draw();
}
function kpDiffTable(L, met, head) {
  const cnt = kpCnt(met), f = v => cnt ? nf0.format(v) : usd(v).replace(/ \$$/, '');
  return `<div class="kc kb2"><div class="tb h"><span>${head}</span><span>oldin${cnt ? '' : ', $'}</span><span>hozir</span><span>farq</span></div>
    ${L.map(([n, a, b, z]) => `<div class="tb"><span>${esc(n)}</span><span>${f(a)}</span><span>${f(b)}</span><span class="${kpDc(z)}">${kpD(met, z, true).replace(/ \$$/, '')}</span></div>`).join('')}</div>`;
}
function kpNav(d) {
  const s = d && d.snap ? `qoldiq ${[d.snap.b && 'filial ' + dm(d.snap.b), d.snap.w && 'ombor ' + dm(d.snap.w)].filter(Boolean).join(' · ')}` : '';
  return `<div class="kmon"><span class="m"><button id="kpPrev" aria-label="Oldingi oy">‹</button><b>${kpMonName(KP.month)}</b><button id="kpNext" aria-label="Keyingi oy">›</button></span>
    <span class="gsw">${[['cat', 'Kategoriya'], ['own', "Mas'ul"]].map(([k, l]) => `<button data-kby="${k}" aria-pressed="${KP.by === k}">${l}</button>`).join('')}</span></div>${s ? `<div class="hint">${s}</div>` : ''}`;
}
function kpNavWire(host) {
  host.querySelector('#kpPrev').onclick = () => { KP.month = kpShift(KP.month, -1); KP.item = null; renderKpi(); };
  host.querySelector('#kpNext').onclick = () => { KP.month = kpShift(KP.month, 1); KP.item = null; renderKpi(); };
  host.querySelectorAll('[data-kby]').forEach(b => b.onclick = () => { KP.by = b.dataset.kby; KP.owner = null; renderKpi(); });
}
async function renderKpiItem() {
  const host = $('kpiBody'), it = KP.item, seq = KP.seq;
  const back = `<button class="tchip back" id="kpBack">‹ KPI · ${kpMonName(KP.month)}</button>`;
  if (!it.data) {
    host.innerHTML = `${back}<div class="empty">Yuklanmoqda…</div>`; $('kpBack').onclick = kpBack;
    try { it.data = await api('kpi/item', {id: it.id}); } catch (e) { host.innerHTML = `${back}<div class="errbox">${esc(e.message)}</div>`; $('kpBack').onclick = kpBack; return; }
    if (seq !== KP.seq || KP.item !== it) return;
  }
  const x = it.data, [c, t] = KP_ST[x.status] || KP_ST.nodata, adm = META.is_admin, m = x.metric;
  // kunlik o'zgarish ustunlari: har qoldiq kuni oldingisiga nisbatan; yashil chiziq — kuniga kerakli o'zgarish
  const S = x.series || [], D = S.slice(1).map((p, i) => ({date: p.date, z: p.v - S[i].v})).slice(-14);
  let bars = '';
  if (D.length && D.some(p => Math.abs(p.z) >= (kpCnt(m) ? 0.5 : 1))) {
    const W = 320, H = 130, mid = 64, need = x.need_day || 0, mx = Math.max(1, ...D.map(p => Math.abs(p.z)), Math.abs(need));
    const sc = v => v / mx * 52, bw = Math.min(30, (W - 20) / D.length - 6);
    bars = `<svg viewBox="0 0 ${W} ${H}" class="kbars"><line x1="0" x2="${W}" y1="${mid}" y2="${mid}" stroke="var(--line)"/>
 ${need && !kpCnt(m) ? `<line x1="0" x2="${W}" y1="${mid - sc(need)}" y2="${mid - sc(need)}" stroke="var(--good)" stroke-dasharray="4 3"/>` : ''}
      ${D.map((p, i) => { const xx = 10 + i * ((W - 20) / D.length), hh = Math.abs(sc(p.z)), up = p.z > 0;
        return `<rect x="${xx.toFixed(1)}" y="${(up ? mid - hh : mid).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1, hh).toFixed(1)}" rx="2.5" fill="${up ? 'var(--bad)' : Math.abs(p.z) < 0.5 ? 'var(--muted)' : 'var(--good)'}"/>
          <text x="${(xx + bw / 2).toFixed(1)}" y="${H - 4}" font-size="8.5" text-anchor="middle" fill="var(--muted)">${dm(p.date).slice(0, 5)}</text>`; }).join('')}</svg>`;
  }
  const bd = x.bd || {}, kk = KP.bdk;
  const byOpts = [['brand', 'Brend'], ['place', x.scope === 'w' ? 'Ombor' : 'Joy'], ['sku', 'SKU']].filter(([k]) => bd[k]);
  const L = bd[kk] || bd.brand || [];
  const gap = kpGapTxt(x).replace(/ · \d+ kun qoldi$/, '');
  host.innerHTML = `${back}
    <div class="kc kc2"><span class="h"><span><b>${esc(x.cat)}</b><small>${esc(KP_MET[m] || x.metric_name)} · ${KP_SC[x.scope]} · ${kpMonName(x.month)}${x.owner ? ' · ' + esc(x.owner) : ''}</small></span><span class="st ${c}">${t}</span></span>
      <span class="n3"><span>${x.start_date ? dm(x.start_date) : 'boshi'}<b>${kpV(m, x.start)}</b></span><span class="cur">bugun<b>${kpV(m, x.cur)}</b></span><span>maqsad<b>${kpV(m, x.target)}</b></span></span>
      <span class="kgap">${gap}${x.left && x.need_day ? ` · qolgan ${x.left} kunda ${kpCnt(m) ? `jami <b>${kpD(m, x.target - x.cur)}</b>` : `kuniga <b>${kpD(m, x.need_day)}</b>`} kerak` : ''}${x.avg7 != null && !kpCnt(m) ? ` · oxirgi kunlar o'rtachasi: <b class="${kpDc(x.avg7)}">${kpD(m, x.avg7)}</b>/kun` : ''}</span></div>
    ${KP_NOTE}
    <div class="sec"><h2>Kunlik o'zgarish</h2><span class="hint">▼ yashil · ▲ qizil${x.need_day && !kpCnt(m) ? ' · - - kerakli' : ''}</span></div>
    ${bars ? `<div class="kc">${bars}</div>` : `<div class="card"><div class="empty">Oy davomida o'zgarmagan</div></div>`}
    ${byOpts.length ? `<div class="sec"><h2>Oxirgi kunda nima o'zgardi</h2><span class="gsw">${byOpts.map(([k, l]) => `<button data-bdk="${k}" aria-pressed="${(bd[kk] ? kk : 'brand') === k}">${l}</button>`).join('')}</span></div>
      <div class="hint">${x.prev_date ? `${dm(x.prev_date)} → ${dm(x.cur_date)}` : ''} · eng ko'p o'zgargani tepada — kim ko'paytirdi, kim kamaytirdi</div>
      ${L.length ? kpDiffTable(L, m, {brand: 'Brend', place: x.scope === 'w' ? 'Ombor' : 'Joy', sku: 'Tovar'}[bd[kk] ? kk : 'brand']) : `<div class="card"><div class="empty">O'zgarish yo'q</div></div>`}` : ''}
    <button class="tchip" id="kpMx" style="align-self:flex-start">Matritsa → Nematritsa'da ko'rish ›</button>
    ${x.note || x.by ? `<div class="hint">${x.note ? 'Izoh: ' + esc(x.note) : ''}${x.note && x.by ? ' · ' : ''}${x.by ? 'qo\'ydi: ' + esc(x.by) : ''}</div>` : ''}
    ${adm ? `<div class="kadd"><button id="kpEd">✏️ Tahrirlash</button><button id="kpDel">🗑 O'chirish</button></div>` : ''}`;
  $('kpBack').onclick = kpBack;
  host.querySelectorAll('[data-bdk]').forEach(b => b.onclick = () => { KP.bdk = b.dataset.bdk; renderKpiItem(); });
  $('kpMx').onclick = () => { MX.view = 'tash'; MX.cat = x.category_id; STALE.Matritsa = true; setTab('Matritsa'); };
  const e = $('kpEd'); if (e) e.onclick = () => kpForm(x);
  const dl = $('kpDel'); if (dl) dl.onclick = async () => {
    if (dl.dataset.sure !== '1') { dl.dataset.sure = '1'; dl.textContent = "Rostdan o'chirilsinmi? Yana bosing"; return; }
    dl.disabled = true;
    try { await api('kpi/delete', {id: x.id}); KP.item = null; KP.data = null; renderKpi(); } catch (er) { dl.textContent = '❌ ' + er.message; }
  };
}
function kpBack() { KP.item = null; renderKpi(); window.scrollTo(0, 0); }
function kpForm(x) {
  const cats = (KP.data && KP.data.cats) || [];
  const F = x && x.id ? {id: x.id, category_id: x.category_id, metric: x.metric, scope: x.scope, goal_type: x.goal_type, goal: x.goal, note: x.note || ''}
    : {id: null, category_id: (x && x.category_id) || (cats.length ? cats[0].id : null), metric: 'ox_tusd', scope: (x && x.scope) || 'b', goal_type: 'value', goal: '', note: ''};
  const pill = (name, opts) => `<span class="kpills" data-f="${name}">${opts.map(([k, l]) => `<button type="button" data-v="${k}" aria-pressed="${String(F[name]) === k}">${l}</button>`).join('')}</span>`;
  const host = openSheetBox(`${x && x.id ? '✏️ KPI' : '＋ Yangi KPI'} · ${kpMonName(KP.month)}`, `<div class="kfm">
    <label>Kategoriya<select id="kfCat" class="pkin">${cats.map(c => `<option value="${c.id}" ${c.id === F.category_id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>
    <label>Ko'rsatkich${pill('metric', [['ox_tusd', KP_MET.ox_tusd], ['ox_sku', KP_MET.ox_sku]])}</label>
    <label>Joy${pill('scope', [['b', 'Filiallar'], ['w', 'Omborlar'], ['a', 'Filial + ombor']])}</label>
    <label>Maqsad turi${pill('goal_type', [['value', 'Oy oxiridagi qiymat'], ['pct', '% kamayish']])}</label>
    <div class="two"><label><span id="kfGl">Maqsad</span><input id="kfGoal" class="pkin" inputmode="decimal" value="${F.goal === '' ? '' : F.goal}"></label>
      <label>Izoh (ixtiyoriy)<input id="kfNote" class="pkin" maxlength="300" value="${esc(F.note)}"></label></div>
    <div class="prev" id="kfPrev">…</div><div id="kfErr"></div></div>`, `<button class="btn primary" id="kfSave" style="flex:1">Saqlash</button>`);
  let pv = null, pseq = 0;
  const num = () => { const v = parseFloat(String($('kfGoal').value).replace(/\s/g, '').replace(',', '.')); return isFinite(v) ? v : null; };
  const draw = () => {
    $('kfGl').textContent = F.goal_type === 'pct' ? 'Maqsad, % kamayish' : F.metric !== 'ox_sku' ? 'Maqsad, $' : 'Maqsad, ta';
    const b = $('kfPrev'); if (!pv) { b.textContent = 'Boshlang\'ich qiymat hisoblanmoqda…'; return; }
    const s = pv.start[F.scope], cur = pv.cur[F.scope], g = num();
    if (s == null) { b.innerHTML = "Bu oy uchun qoldiq ma'lumoti hali yo'q — boshlang'ich qiymat birinchi qoldiq faylidan olinadi."; return; }
    let h = `${pv.start_date ? dm(pv.start_date) : 'Oy boshi'}dagi holat: <b>${kpV(F.metric, s)}</b> · hozir ${kpV(F.metric, cur)}`;
    if (g != null) {
      const tg = F.goal_type === 'pct' ? s * (1 - g / 100) : g, ch = s ? (tg / s - 1) * 100 : 0;
      h += `<br>→ maqsad <b>${kpV(F.metric, tg)}</b> (${ch <= 0 ? '−' : '+'}${nf0.format(Math.abs(ch))}%)`;
      if (cur > tg && pv.left) h += `. Kuniga ≈ <b>${kpV(F.metric, (cur - tg) / pv.left)}</b> kamayishi kerak.`;
    }
    b.innerHTML = h;
  };
  const load = async () => {
    pv = null; draw(); const q = ++pseq;
    try { const r = await api('kpi/preview', {month: KP.month, category_id: F.category_id, metric: F.metric}); if (q === pseq) { pv = r; draw(); } }
    catch (e) { if (q === pseq) $('kfPrev').textContent = e.message; }
  };
  host.querySelectorAll('.kpills').forEach(g => g.querySelectorAll('button').forEach(b => b.onclick = () => {
    F[g.dataset.f] = b.dataset.v; g.querySelectorAll('button').forEach(z => z.setAttribute('aria-pressed', z === b));
    if (g.dataset.f === 'metric') load(); else draw();
  }));
  $('kfCat').onchange = e => { F.category_id = +e.target.value; load(); };
  $('kfGoal').oninput = draw;
  $('kfSave').onclick = async () => {
    const g = num(), btn = $('kfSave');
    if (g == null || g < 0 || (F.goal_type === 'pct' && g > 100)) { $('kfErr').innerHTML = `<div class="errbox">Maqsadni to'g'ri kiriting${F.goal_type === 'pct' ? ' (0–100)' : ''}</div>`; return; }
    btn.disabled = true;
    try {
      await api('kpi/save', {id: F.id, month: KP.month, category_id: F.category_id, metric: F.metric, scope: F.scope, goal_type: F.goal_type, goal: g, note: $('kfNote').value});
      closeSheet(); KP.data = null; if (KP.item) KP.item.data = null; renderKpi();
    } catch (e) { btn.disabled = false; $('kfErr').innerHTML = `<div class="errbox">${esc(e.message)}</div>`; }
  };
  load();
}

init();
})();
