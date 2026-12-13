// Bib Detective: names running races from the date and GPS location saved in race-day photos.
// A static site with no build step. It calls the Claude API straight from the browser with the
// user's own key (kept in localStorage), and uses Claude's web search tool to find each race.
'use strict';
{
const MODEL = 'claude-sonnet-5-5';
const SEARCH_TOOL = { type: 'web_search_20250305', name: 'web_search', max_uses: 5 };
const PARALLEL = 2; // race days looked up at the same time

const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get(k, d) { try { const v = localStorage.getItem('bibdet:' + k); return v ? JSON.parse(v) : d } catch (e) { return d } },
  set(k, v) { try { localStorage.setItem('bibdet:' + k, JSON.stringify(v)) } catch (e) {} },
  del(k) { try { localStorage.removeItem('bibdet:' + k) } catch (e) {} }
};
const sleep = (ms, signal) => new Promise((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); rej(new DOMException('Aborted', 'AbortError')) }, { once: true });
});
const grid = $('#grid'), say = t => { $('#status').textContent = t };

/* track lanes in the header */
{
  let a = '', n = '';
  [50, 92, 134, 176, 218, 260].forEach((r, i) => {
    a += `<path d="M560 ${210 - r} A${r} ${r} 0 0 0 ${560 - r} 210"/>`;
    if (i < 5) n += `<text x="${560 - (r + 21) * 0.72}" y="${210 - (r + 21) * 0.70 + 9}">${i + 1}</text>`;
  });
  $('#arcs').innerHTML = a; $('#nums').innerHTML = n;
}

let photos = [], events = [], skipped = [];
let results = store.get('results', {}), hints = store.get('hints', {}), geo = store.get('geo', {});
const busy = new Set(), failed = new Set();
let ctl = null, running = false;
const getKey = () => store.get('key', '');

const EXAMPLES = [
  { id: 'ex1', example: true, date: '2024-04-15', count: 8, t: '9:52 AM to 2:41 PM', r: { place: 'Boston, MA', spot: 'Boylston Street', race: 'Boston Marathon', distance: 'Marathon', confidence: 'high', why: 'Run on Patriots’ Day each April, finishing on Boylston Street.' } },
  { id: 'ex2', example: true, date: '2023-07-04', count: 5, t: '7:05 AM to 9:30 AM', r: { place: 'Atlanta, GA', spot: 'Piedmont Park', race: 'AJC Peachtree Road Race', distance: '10K', confidence: 'high', why: 'Atlanta’s 10K, run every Fourth of July, finishing in Piedmont Park.' } },
  { id: 'ex3', example: true, date: '2023-11-23', count: 6, t: '9:40 AM to 11:15 AM', r: { place: 'Manchester, CT', race: 'Manchester Road Race', distance: '4.748 miles', confidence: 'medium', why: 'Thanksgiving morning race through downtown Manchester.', alts: ['A local turkey trot'] } }
];

const dkey = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const local = k => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d) };
const longDate = k => local(k).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
const fullDate = k => local(k).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const tm = d => d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const km = (a, b, c, d) => { const r = Math.PI / 180, x = Math.sin((c - a) * r / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin((d - b) * r / 2) ** 2; return 12742 * Math.asin(Math.sqrt(x)) };
const coords = e => `${e.lat.toFixed(4)}, ${e.lon.toFixed(4)}`;
const geoKey = e => `${e.lat.toFixed(4)},${e.lon.toFixed(4)}`;
const hasAnswer = id => { const r = results[id]; return !!(r && (r.race || r.place)) };
const host = u => { try { return new URL(u).hostname.replace(/^www\./, '') } catch (e) { return '' } };

/* ---------- reading photos ---------- */
async function makeThumb(p) {
  const f = p.file, heic = /\.hei[cf]$/i.test(f.name) || /hei[cf]/i.test(f.type);
  if (!heic && /^image\/(jpeg|png|webp|gif)$/.test(f.type)) { p.thumb = URL.createObjectURL(f); p.send = f; return }
  try {
    const t = await exifr.thumbnail(f);
    if (t && t.length) { const b = new Blob([t], { type: 'image/jpeg' }); p.thumb = URL.createObjectURL(b); p.send = b; return }
  } catch (e) {}
  p.thumb = URL.createObjectURL(f); // Safari can show HEIC itself
}
async function addFiles(list) {
  const files = [...list].filter(f => f.type.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif|tiff?|dng)$/i.test(f.name));
  if (!files.length) { say('Those don’t look like photos.'); return }
  if (!window.exifr) { say('The photo reader didn’t load. Check your connection and reload the page.'); return }
  const seen = new Set([...photos, ...skipped].map(p => p.file.name + '|' + p.file.size));
  let i = 0;
  for (const f of files) {
    i++; say(`Reading photo ${i} of ${files.length}…`);
    if (seen.has(f.name + '|' + f.size)) continue;
    seen.add(f.name + '|' + f.size);
    let m = null;
    try { m = await exifr.parse(f, { tiff: true, exif: true, gps: true, xmp: false, icc: false, iptc: false, jfif: false, ihdr: false }) } catch (e) {}
    const w = m && (m.DateTimeOriginal || m.CreateDate || m.DateTime);
    const ok = m && Number.isFinite(m.latitude) && Number.isFinite(m.longitude) && !(m.latitude === 0 && m.longitude === 0);
    const p = { file: f, when: w instanceof Date && !isNaN(w) ? w : null, lat: ok ? m.latitude : null, lon: ok ? m.longitude : null, thumb: null, send: null };
    if (!p.when) { skipped.push(p); continue }
    await makeThumb(p);
    photos.push(p);
  }
  cluster(); render();
  const nl = events.filter(e => e.lat == null).length;
  say(events.length
    ? `${photos.length} photo${photos.length > 1 ? 's' : ''} from ${events.length} race day${events.length > 1 ? 's' : ''}.` + (nl ? ` ${nl} ${nl > 1 ? 'have' : 'has'} no location saved, so type the town on ${nl > 1 ? 'those bibs' : 'that bib'} first.` : '')
    : 'None of these photos had a date saved.');
}
// Photos from the same local date within 30 km of each other form one race day.
function cluster() {
  const ps = [...photos].sort((a, b) => a.when - b.when), evs = [];
  for (const p of ps.filter(p => p.lat != null)) {
    const k = dkey(p.when);
    let e = evs.find(e => e.date === k && e.lat != null && km(e.lat, e.lon, p.lat, p.lon) < 30);
    if (!e) { e = { date: k, lat: p.lat, lon: p.lon, photos: [] }; evs.push(e) }
    e.photos.push(p);
  }
  for (const p of ps.filter(p => p.lat == null)) {
    const k = dkey(p.when), same = evs.filter(e => e.date === k);
    let e = same.length === 1 ? same[0] : same.find(e => e.lat == null);
    if (!e) { e = { date: k, lat: null, lon: null, photos: [] }; evs.push(e) }
    e.photos.push(p);
  }
  for (const e of evs) { e.photos.sort((a, b) => a.when - b.when); e.id = e.date + (e.lat != null ? `@${e.lat.toFixed(2)},${e.lon.toFixed(2)}` : '@none') }
  events = evs.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : a.photos[0].when - b.photos[0].when);
}

/* ---------- drawing bibs ---------- */
function bibHTML(e) {
  const r = e.example ? e.r : (results[e.id] || {}), isBusy = busy.has(e.id), isFail = failed.has(e.id) && !isBusy;
  const n = e.example ? e.count : e.photos.length, shown = e.example ? [0, 1, 2, 3] : e.photos.slice(0, 4), more = n - 4;
  let chip = '';
  if (isFail) chip = '<span class="chip c-fail">Couldn’t look up</span>';
  else if (r.edited && r.race) chip = '<span class="chip c-edit">Your edit</span>';
  else if (r.race) chip = { high: '<span class="chip c-high">Sure</span>', medium: '<span class="chip c-medium">Likely</span>', low: '<span class="chip c-low">Best guess, check it</span>' }[r.confidence] || '';
  else if (r.place) chip = '<span class="chip c-none">No race found</span>';
  if (r.race && r.distance) chip += `<span class="chip c-dist">${esc(r.distance)}</span>`;
  const g = !e.example && e.lat != null ? geo[geoKey(e)] : null;
  const place = [r.spot, r.place].filter(Boolean).join(', ') || (g && g.short) || (e.lat != null ? coords(e) : 'No location saved');
  const time = e.example ? e.t : (n > 1 ? `${tm(e.photos[0].when)} to ${tm(e.photos[n - 1].when)}` : tm(e.photos[0].when));
  const alts = (r.alts || []).length ? `<span>Or: ${esc(r.alts.join('; '))}</span>` : '';
  const src = r.src && /^https:\/\//.test(r.src) ? `<div class="src"><a href="${esc(r.src)}" target="_blank" rel="noopener noreferrer">Source: ${esc(host(r.src))}</a></div>` : '';
  return `<article class="bib${isBusy ? ' busy' : ''}" data-id="${esc(e.id)}">
    <i class="pin a"></i><i class="pin b"></i><i class="pin c"></i><i class="pin d"></i>
    <div class="top"><span>${esc(longDate(e.date))}</span><span>${e.example ? 'Example' : `${n} photo${n > 1 ? 's' : ''}`}</span></div>
    <textarea class="name" rows="1" aria-label="Race name" placeholder="${isBusy ? 'Searching…' : 'Race name'}"${e.example ? ' readonly' : ''}>${esc(r.race || '')}</textarea>
    <div class="pl">${esc(place)}</div>
    <div class="tmr">${esc(time)}</div>
    ${chip || r.why || alts ? `<div class="why">${chip}${r.why ? `<span>${esc(r.why)}</span>` : ''}${alts}</div>` : ''}
    ${src}
    ${!e.example && e.lat == null ? `<label class="hint">Where was it?<input data-hint placeholder="Town, state" value="${esc(hints[e.id] || '')}"></label>` : ''}
    ${!e.example && !isBusy && !running && (hasAnswer(e.id) || isFail) ? '<button class="again" data-again>Look up again</button>' : ''}
    <div class="space"></div>
    <div class="thumbs">${shown.map((p, i) => `<span class="th">${p && p.thumb ? `<img src="${esc(p.thumb)}" alt="" loading="lazy" onerror="this.remove()">` : ''}${i === 3 && more > 0 ? `<b>+${more}</b>` : ''}</span>`).join('')}</div>
  </article>`;
}
const size = t => { if (!t) return; t.style.height = 'auto'; t.style.height = t.scrollHeight + 'px' };
function render() {
  grid.innerHTML = (events.length ? events : EXAMPLES).map(bibHTML).join('');
  grid.querySelectorAll('textarea.name').forEach(size);
  $('#exnote').hidden = !!events.length; $('#out').hidden = !events.length;
  const s = $('#skipped'); s.hidden = !skipped.length;
  if (skipped.length) {
    const names = skipped.slice(0, 6).map(p => p.file.name).join(', ') + (skipped.length > 6 ? ` and ${skipped.length - 6} more` : '');
    s.innerHTML = `<b>${skipped.length} photo${skipped.length > 1 ? 's' : ''} had no date saved, so ${skipped.length > 1 ? 'they were' : 'it was'} left out:</b> ${esc(names)}. Photos sent through some messaging apps lose their date and location. Originals shared by AirDrop or email at full size usually keep them.`;
  }
  buttons();
}
function refresh(id) {
  const el = grid.querySelector(`.bib[data-id="${CSS.escape(id)}"]`), e = events.find(x => x.id === id);
  if (!el || !e) return;
  if (el.contains(document.activeElement)) { el.dataset.stale = '1'; return }
  const t = document.createElement('div'); t.innerHTML = bibHTML(e); const b = t.firstElementChild; el.replaceWith(b); size(b.querySelector('textarea'));
}
function buttons() {
  const go = $('#go'), miss = events.filter(e => !hasAnswer(e.id)).length;
  go.disabled = !events.length || running;
  go.textContent = running ? 'Searching…' : !events.length ? 'Find race names' : miss ? `Find race names (${miss})` : 'Look up all again';
  $('#stop').hidden = !running;
}
function keyUI() {
  const k = getKey();
  $('#keysum').textContent = k ? 'Claude API key saved on this device' : 'Add your Claude API key';
  $('#key').value = ''; $('#key').placeholder = k ? '••••••••' + k.slice(-4) : 'sk-ant-…';
  $('#forgetkey').hidden = !k;
  if (!k) $('#keybox').open = true;
}

/* ---------- place names from OpenStreetMap (max one request per second) ---------- */
let geoNext = 0;
async function geocode(e, signal) {
  if (e.lat == null) return null;
  const k = geoKey(e);
  if (geo[k]) return geo[k];
  const now = Date.now(), wait = Math.max(0, geoNext - now);
  geoNext = Math.max(now, geoNext) + 1100;
  if (wait) await sleep(wait, signal);
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${e.lat}&lon=${e.lon}&zoom=17&addressdetails=1&accept-language=en`, { signal });
    if (!r.ok) return null;
    const j = await r.json(), a = j.address || {};
    const city = a.city || a.town || a.village || a.hamlet || a.suburb || a.county || '';
    const g = {
      label: String(j.display_name || '').slice(0, 300), name: String(j.name || '').slice(0, 120),
      city, state: a.state || '', cc: String(a.country_code || '').toUpperCase(),
      short: [j.name, city, a.state].filter(Boolean).join(', ').slice(0, 160)
    };
    geo[k] = g; store.set('geo', geo);
    return g;
  } catch (err) { if (err.name === 'AbortError') throw err; return null }
}

/* ---------- asking Claude, with web search ---------- */
async function jpeg64(blob) {
  try {
    const bmp = await createImageBitmap(blob);
    const s = Math.min(1, 1024 / Math.max(bmp.width, bmp.height)), c = document.createElement('canvas');
    c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height); bmp.close?.();
    const b = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.85));
    if (!b) return null;
    const url = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(b) });
    return String(url).split(',')[1] || null;
  } catch (e) { return null }
}
async function api(body, signal) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', 'x-api-key': getKey(), 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
      body: JSON.stringify(body)
    });
    let data = null; try { data = await res.json() } catch (e) {}
    if (res.ok) return data;
    const msg = data?.error?.message || `Request failed (${res.status})`;
    if ((res.status === 429 || res.status === 529 || res.status >= 500) && attempt < 2) {
      const ra = Number(res.headers.get('retry-after'));
      await sleep((ra > 0 ? ra : 8 + attempt * 12) * 1000, signal);
      continue;
    }
    const err = new Error(msg); err.status = res.status; throw err;
  }
}
const pick = (a, n) => a.length <= n ? a : Array.from({ length: n }, (_, i) => a[Math.floor(i * a.length / n)]);
function promptFor(e, g, nImg) {
  const n = e.photos.length, h = (hints[e.id] || '').trim();
  return `Help identify an organised running event (5K, 10K, half marathon, marathon, trail race, relay, triathlon, fun run, turkey trot and so on) from when and where race-day photos were taken.

Date: ${fullDate(e.date)} (local date ${e.date})
Photos taken: ${tm(e.photos[0].when)} to ${tm(e.photos[n - 1].when)} local time (${n} photo${n > 1 ? 's' : ''})
${e.lat != null ? `GPS: ${e.lat.toFixed(5)}, ${e.lon.toFixed(5)}` : 'GPS: not saved'}
${g && g.label ? `That GPS point is at: ${g.label}` : ''}
${h ? `The user says it was in or near: ${h.slice(0, 120)}` : ''}
${nImg ? `Attached: ${nImg} photo${nImg > 1 ? 's' : ''} from that day.` : ''}

1. Search the web for organised races held at or near this place on this exact date. Combine the town (and the park, street or landmark) with the date, for example "<town> 5K <month> <day> <year>" or "<park> race <month> <year>". Race calendars and sign-up sites (RunSignup, Running in the USA, Athlinks, RaceEntry), results pages, club sites and local news are good sources.
2. Confirm the date. The race must have been held on this date in this year: results or event pages for that year are the best proof. Annual races move between years, so don't rely on another year's date.
3. If several races fit, prefer the one whose start, finish or course is closest to the GPS point and whose start time fits the photo times.
4. Use attached photos only to choose between candidates. Bibs often show just a number and sponsors.
5. Never invent a race. If you can't confirm one, give your best candidate with confidence "low", or race null.

End your reply with only this JSON object in a \`\`\`json code block:
{"place":"Town, ST","spot":"park, street or landmark, or empty","race":"official race name without the year, or null","distance":"for example 5K or Half marathon, or empty","confidence":"high, medium or low","why":"under 25 words on the evidence","source_url":"the page that best confirms it, or empty","alternatives":["other candidate race names"]}
Use "high" only when a page confirms this race at this place on this date.`.replace(/\n{3,}/g, '\n\n');
}
async function askOne(e, signal, usePhotos) {
  const g = await geocode(e, signal);
  const content = [];
  if (usePhotos) {
    for (const p of pick(e.photos.filter(p => p.send), 2)) {
      const d = await jpeg64(p.send);
      if (d) content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: d } });
    }
  }
  content.push({ type: 'text', text: promptFor(e, g, content.length) });
  const tool = { ...SEARCH_TOOL };
  if (g && /^[A-Z]{2}$/.test(g.cc)) tool.user_location = { type: 'approximate', country: g.cc, ...(g.city ? { city: g.city } : {}), ...(g.state ? { region: g.state } : {}) };

  const user = { role: 'user', content }, assistant = [], urls = new Set(), cites = [];
  let text = '';
  for (let turn = 0; turn < 4; turn++) {
    const d = await api({ model: MODEL, max_tokens: 3000, tools: [tool], messages: assistant.length ? [user, { role: 'assistant', content: assistant }] : [user] }, signal);
    for (const b of d.content || []) {
      if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) b.content.forEach(x => x && x.url && urls.add(x.url));
      if (b.type === 'text') { text += b.text + '\n'; (b.citations || []).forEach(c => { if (c && c.url) { urls.add(c.url); cites.push(c.url) } }) }
    }
    if (d.stop_reason !== 'pause_turn') break;
    assistant.push(...d.content); // a long search turn paused: send it back so Claude carries on
  }
  const fences = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)];
  let o = null;
  for (const raw of [fences.length ? fences[fences.length - 1][1] : '', text.slice(text.lastIndexOf('{"'), text.lastIndexOf('}') + 1)]) {
    try { o = JSON.parse(raw); if (o && typeof o === 'object') break } catch (err) { o = null }
  }
  if (!o) throw new Error('Claude didn’t return an answer in the expected form');

  const str = (v, n) => typeof v === 'string' ? v.trim().slice(0, n) : '';
  const race = str(o.race, 140) || null, prev = results[e.id] || {}, keep = prev.edited && prev.race;
  let src = str(o.source_url, 500);
  if (!/^https:\/\//.test(src) || !(urls.has(src) || [...urls].some(u => host(u) === host(src)))) src = race ? (cites.find(u => /^https:\/\//.test(u)) || '') : '';
  results[e.id] = {
    place: str(o.place, 120), spot: str(o.spot, 120), race: keep ? prev.race : race, distance: str(o.distance, 40),
    confidence: ['high', 'medium', 'low'].includes(o.confidence) ? o.confidence : 'low', why: str(o.why, 220),
    alts: (Array.isArray(o.alternatives) ? o.alternatives : []).filter(a => typeof a === 'string' && a.trim() && a !== race).slice(0, 3).map(a => a.slice(0, 100)),
    src, edited: !!keep
  };
  store.set('results', results);
}
async function find(ids) {
  if (running) return;
  if (!getKey()) { $('#keybox').open = true; $('#key').focus(); say('Add your Claude API key first.'); return }
  let todo = events.filter(e => ids ? ids.includes(e.id) : !hasAnswer(e.id));
  if (!todo.length && !ids) todo = events.filter(e => !(results[e.id] && results[e.id].edited && results[e.id].race));
  if (!todo.length) { say('Every race day has a name you typed in, so there is nothing to look up.'); return }
  running = true; ctl = new AbortController();
  const signal = ctl.signal, usePhotos = $('#usephotos').checked;
  todo.forEach(e => { busy.add(e.id); failed.delete(e.id) });
  render();
  let stop = '', lastErr = '', next = 0, done = 0;
  const progress = () => say(`Searching the web: ${done} of ${todo.length} race day${todo.length > 1 ? 's' : ''} done. Each one takes about half a minute.`);
  progress();
  const worker = async () => {
    while (!stop && next < todo.length) {
      const e = todo[next++];
      try { await askOne(e, signal, usePhotos) }
      catch (err) {
        if (err.name === 'AbortError') stop = stop || 'Stopped. Press Find race names to carry on.';
        else if (err.status === 401 || err.status === 403) { stop = stop || 'Your API key wasn’t accepted. Check it, save it again, then press Find race names.'; $('#keybox').open = true }
        else if (err.status === 400 && /credit|billing|balance|web search|not enabled|model/i.test(err.message)) stop = stop || `The API said: ${err.message}`;
        else if (err.status === 429) stop = stop || 'You’ve hit your API rate limit. Wait a minute, then press Find race names again.';
        else { failed.add(e.id); lastErr = err instanceof TypeError ? 'couldn’t reach the Claude API' : err.message }
        if (stop) ctl.abort();
      }
      busy.delete(e.id); done++;
      refresh(e.id); if (!stop) progress();
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, todo.length) }, worker));
  todo.forEach(e => busy.delete(e.id));
  running = false; ctl = null; render();
  const f = todo.filter(e => failed.has(e.id)).length;
  const u = todo.filter(e => { const r = results[e.id]; return r && !failed.has(e.id) && !(r.edited && r.race) && (!r.race || r.confidence !== 'high') }).length;
  say(stop || (f ? `Done, but ${f} race day${f > 1 ? 's' : ''} couldn’t be looked up (${lastErr}). Press “Look up again” on ${f > 1 ? 'them' : 'it'}.`
    : u ? `Done. ${u} race day${u > 1 ? 's are' : ' is'} not certain: check the source links on bibs marked “Likely” or “Best guess”.` : 'Done. Every race was confirmed by a web page.'));
}

/* ---------- sharing the results ---------- */
const rows = () => events.map(e => { const r = results[e.id] || {}; return { e, r, date: longDate(e.date), place: [r.spot, r.place].filter(Boolean).join(', ') || (hints[e.id] || '').trim() || (e.lat != null ? coords(e) : 'unknown place'), race: r.race || '' } });
function copy(text, what) {
  const f = $('#fallback'), t = f.querySelector('textarea'), m = $('#copymsg');
  const done = good => { const s = good ? `${what} copied.` : 'Couldn’t copy automatically. Select all the text in the box below and copy it.'; m.textContent = s; f.hidden = good; if (!good) { f.open = true; t.value = text; t.focus(); t.select() } };
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(() => done(true), () => done(false));
  else done(false);
}
$('#copylist').onclick = () => copy(rows().map(x => `${x.date} — ${x.race || 'Race not found'} — ${x.place}`).join('\n'), 'List');
$('#csv').onclick = () => {
  const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = 'date,weekday,race,distance,place,latitude,longitude,confidence,source,photos\n' + rows().map(x => [x.e.date, local(x.e.date).toLocaleDateString('en-US', { weekday: 'long' }), x.race, x.r.distance, x.place, x.e.lat ?? '', x.e.lon ?? '', x.r.edited ? 'edited' : x.r.race ? x.r.confidence : '', x.r.src, x.e.photos.map(p => p.file.name).join('; ')].map(q).join(',')).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })); a.download = 'race-days.csv';
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
};
let armed = 0;
$('#clear').onclick = () => {
  const b = $('#clear');
  if (Date.now() - armed > 4000) { armed = Date.now(); b.textContent = 'Tap again to clear photos'; setTimeout(() => { b.textContent = 'Start over' }, 4000); return }
  if (ctl) ctl.abort();
  [...photos, ...skipped].forEach(p => p.thumb && URL.revokeObjectURL(p.thumb));
  photos = []; events = []; skipped = []; armed = 0; b.textContent = 'Start over'; $('#fallback').hidden = true; render();
  say('Cleared. Names you found are remembered if you add the same photos again.');
};

/* ---------- wiring ---------- */
const drop = $('#drop');
$('#pick').onchange = ev => { addFiles(ev.target.files); ev.target.value = '' };
['dragenter', 'dragover'].forEach(t => drop.addEventListener(t, ev => { ev.preventDefault(); drop.classList.add('over') }));
['dragleave', 'drop'].forEach(t => drop.addEventListener(t, () => drop.classList.remove('over')));
drop.addEventListener('drop', ev => { ev.preventDefault(); if (ev.dataTransfer?.files?.length) addFiles(ev.dataTransfer.files) });
document.addEventListener('dragover', ev => ev.preventDefault());
document.addEventListener('drop', ev => ev.preventDefault());
$('#go').onclick = () => find();
$('#stop').onclick = () => { if (ctl) ctl.abort() };
$('#savekey').onclick = () => {
  const v = $('#key').value.trim();
  if (!v) { say('Paste your key into the box first.'); return }
  store.set('key', v); keyUI(); $('#keybox').open = false; say('Key saved on this device.');
};
$('#key').addEventListener('keydown', ev => { if (ev.key === 'Enter') $('#savekey').click() });
$('#forgetkey').onclick = () => { store.del('key'); keyUI(); say('Key removed from this device.') };
$('#usephotos').checked = store.get('photos', false);
$('#usephotos').onchange = ev => store.set('photos', ev.target.checked);
grid.addEventListener('input', ev => {
  const b = ev.target.closest('.bib'); if (!b || ev.target.readOnly) return;
  const id = b.dataset.id;
  if (ev.target.matches('textarea.name')) { size(ev.target); results[id] = { ...(results[id] || {}), race: ev.target.value.trim(), edited: true }; store.set('results', results); buttons() }
  else if (ev.target.matches('[data-hint]')) { hints[id] = ev.target.value; store.set('hints', hints) }
});
grid.addEventListener('change', ev => { const b = ev.target.closest('.bib'); if (b && ev.target.matches('textarea.name')) b.dataset.stale = '1' });
grid.addEventListener('focusout', ev => { const b = ev.target.closest('.bib'); if (b && b.dataset.stale && !b.contains(ev.relatedTarget)) setTimeout(() => refresh(b.dataset.id)) });
grid.addEventListener('click', ev => { const a = ev.target.closest('[data-again]'); if (!a) return; const id = a.closest('.bib').dataset.id; delete results[id]; store.set('results', results); find([id]) });
const ro = new ResizeObserver(() => grid.querySelectorAll('textarea.name').forEach(size)); ro.observe(grid);

keyUI(); render();
}
