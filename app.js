// Weekly Radar Reader – Private Editorial Web-App (PWA)
// Enthält keinerlei private Daten. Liest Ausgaben & schreibt Klick-Feedback direkt
// über die GitHub Contents API in das konfigurierte private Repository
// (oder im lokalen Vorschaumodus per relativen Pfaden).

const STORAGE_CFG = 'weekly_radar_github_cfg_v1';
const STORAGE_LOCAL_FB = 'weekly_radar_local_feedback_v1';
const STORAGE_THEME = 'weekly_radar_theme_v1';

const state = {
  cfg: loadConfig(),
  mode: 'none', // 'github' | 'local' | 'none'
  index: null,
  currentKw: null,
  view: 'ai', // 'ai' | 'events' | 'saved'
  aiData: null,
  eventsData: null,
  feedback: { version: 1, aktualisiert: null, eintraege: {} },
  feedbackSha: null,
  syncTimer: null,
  eventFilter: { ring: 'alle', kategorie: 'alle', nurFrei: false },
};

// --- DOM-Referenzen ---
const root = document.getElementById('app-root');
const kwSelect = document.getElementById('kw-select');
const syncBtn = document.getElementById('sync-status');
const savedCountEl = document.getElementById('saved-count');
const modal = document.getElementById('settings-modal');
const settingsForm = document.getElementById('settings-form');
const cfgError = document.getElementById('cfg-error');
const toastEl = document.getElementById('toast');

// --- Konfiguration & Theme ---

function loadConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_CFG);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveConfig(cfg) {
  state.cfg = cfg;
  if (cfg) localStorage.setItem(STORAGE_CFG, JSON.stringify(cfg));
  else localStorage.removeItem(STORAGE_CFG);
}

function initTheme() {
  const saved = localStorage.getItem(STORAGE_THEME);
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const theme = saved || (prefersDark ? 'dark' : 'light');
  document.documentElement.dataset.theme = theme;
}

function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  localStorage.setItem(STORAGE_THEME, next);
}

let toastTimer = null;
function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 2800);
}

function setSyncUi(kind, label) {
  syncBtn.className = `sync-pill ${kind}`;
  syncBtn.querySelector('.sync-label').textContent = label;
}

// --- Base64 UTF-8 Helfer für GitHub Contents API ---

function decodeBase64Utf8(b64) {
  const bin = atob(b64.replace(/\n/g, ''));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder('utf-8').decode(bytes);
}

function encodeBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function esc(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// --- Datenzugriff (GitHub API oder lokaler Repo-Modus) ---

async function ghGetFile(relPath, { throwOn404 = false } = {}) {
  const { owner, repo, branch, basePath, token } = state.cfg;
  const cleanOwner = owner.replace(/^https?:\/\/github\.com\//i, '').replace(/^\/|\/$/g, '');
  const cleanRepo = repo.replace(/^https?:\/\/github\.com\/[^/]+\//i, '').replace(/\.git$/i, '').replace(/^\/|\/$/g, '');
  const cleanPath = [basePath.replace(/^\/|\/$/g, ''), relPath.replace(/^\//, '')].filter(Boolean).join('/');
  const url = `https://api.github.com/repos/${encodeURIComponent(cleanOwner)}/${encodeURIComponent(cleanRepo)}/contents/${cleanPath.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(branch)}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
    },
    cache: 'no-store',
  });
  if (res.status === 404 && !throwOn404) return null;
  if (!res.ok) {
    if (res.status === 404) {
      throw new Error(`HTTP 404 für „${cleanOwner}/${cleanRepo}@${branch}:${cleanPath}“. Prüfe Schreibweise und ob dein Token unter „Repository access“ Zugriff auf das Repo sowie unter „Repository permissions“ → „Contents: Read and write“ hat.`);
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(`HTTP ${res.status} (Zugriff verweigert). Prüfe, ob das Token vollständig kopiert ist und „Contents: Read and write“ besitzt.`);
    }
    throw new Error(`GitHub HTTP ${res.status}: ${res.statusText}`);
  }
  const data = await res.json();
  return { content: decodeBase64Utf8(data.content), sha: data.sha };
}

async function ghPutFile(relPath, textContent, sha, message) {
  const { owner, repo, branch, basePath, token } = state.cfg;
  const cleanOwner = owner.replace(/^https?:\/\/github\.com\//i, '').replace(/^\/|\/$/g, '');
  const cleanRepo = repo.replace(/^https?:\/\/github\.com\/[^/]+\//i, '').replace(/\.git$/i, '').replace(/^\/|\/$/g, '');
  const cleanPath = [basePath.replace(/^\/|\/$/g, ''), relPath.replace(/^\//, '')].filter(Boolean).join('/');
  const url = `https://api.github.com/repos/${encodeURIComponent(cleanOwner)}/${encodeURIComponent(cleanRepo)}/contents/${cleanPath.split('/').map(encodeURIComponent).join('/')}`;
  const body = {
    message,
    content: encodeBase64Utf8(textContent),
    branch,
  };
  if (sha) body.sha = sha;
  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`GitHub Commit ${res.status}: ${res.statusText}`);
  return await res.json();
}

async function fetchJsonResource(relPath, opts = {}) {
  if (state.mode === 'github') {
    const file = await ghGetFile(relPath, opts);
    if (!file) return null;
    return { json: JSON.parse(file.content), sha: file.sha };
  }
  if (state.mode === 'local') {
    const res = await fetch(`../${relPath}`, { cache: 'no-store' });
    if (!res.ok) return null;
    return { json: await res.json(), sha: null };
  }
  return null;
}

// --- Feedback-Speicherung (Optimistic + GitHub-Commit) ---

function getFeedback(itemId) {
  return state.feedback.eintraege?.[itemId] || {};
}

function updateFeedback(itemId, meta, patch) {
  const prev = state.feedback.eintraege[itemId] || {};
  const next = {
    ...prev,
    ...patch,
    kw: meta.kw || state.currentKw,
    typ: meta.typ,
    titel: meta.titel,
    kategorie: meta.kategorie || '',
    aktualisiert: new Date().toISOString(),
  };

  // Leere Bewertungen sauber aufräumen
  if (!next.bewertung && !next.gemerkt && !next.notiz) {
    delete state.feedback.eintraege[itemId];
  } else {
    state.feedback.eintraege[itemId] = next;
  }
  state.feedback.aktualisiert = new Date().toISOString();

  localStorage.setItem(STORAGE_LOCAL_FB, JSON.stringify(state.feedback));
  updateSavedCount();

  if (state.mode === 'github') {
    setSyncUi('pending', 'Speichert…');
    clearTimeout(state.syncTimer);
    state.syncTimer = setTimeout(() => syncFeedbackToGithub(), 1200);
  } else {
    setSyncUi('pending', 'Lokal gespeichert');
  }
}

async function syncFeedbackToGithub() {
  if (state.mode !== 'github') return;
  try {
    // Vor dem Schreiben aktuellen Stand holen & sauber mergen (verhindert SHA-Konflikte)
    const remote = await ghGetFile('feedback.json');
    let merged = { version: 1, aktualisiert: new Date().toISOString(), eintraege: {} };
    let sha = null;
    if (remote) {
      sha = remote.sha;
      const remoteJson = JSON.parse(remote.content);
      merged.eintraege = { ...(remoteJson.eintraege || {}), ...(state.feedback.eintraege || {}) };
    } else {
      merged.eintraege = { ...(state.feedback.eintraege || {}) };
    }
    const text = JSON.stringify(merged, null, 2) + '\n';
    const datum = new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin' }).format(new Date());
    const result = await ghPutFile('feedback.json', text, sha, `chore(radar): Feedback aktualisiert (${datum})`);
    state.feedback = merged;
    state.feedbackSha = result?.content?.sha || null;
    setSyncUi('synced', 'Synchronisiert');
  } catch (err) {
    console.error('Feedback-Sync fehlgeschlagen:', err);
    setSyncUi('error', 'Sync-Fehler');
    showToast(`Sync-Fehler: ${err.message}`);
  }
}

function updateSavedCount() {
  const count = Object.values(state.feedback.eintraege || {}).filter((e) => e.gemerkt).length;
  savedCountEl.textContent = String(count);
  savedCountEl.hidden = count === 0;
}

// --- Routing (#ai/2026-KW50, #events/latest, #saved) ---

function parseHash() {
  const raw = (window.location.hash || '').replace(/^#\/?/, '');
  if (!raw) return { view: 'ai', kw: 'latest' };
  const [viewPart, kwPart] = raw.split('/');
  const view = ['ai', 'events', 'saved'].includes(viewPart) ? viewPart : 'ai';
  return { view, kw: kwPart || 'latest' };
}

function setHash(view, kw) {
  const target = view === 'saved' ? '#saved' : `#${view}/${kw || state.currentKw || 'latest'}`;
  if (window.location.hash !== target) {
    history.replaceState(null, '', target);
  }
}

// --- Initialisierung & Laden ---

async function bootstrap() {
  initTheme();
  wireEvents();

  if (state.cfg && state.cfg.owner && state.cfg.repo && state.cfg.token) {
    state.mode = 'github';
    setSyncUi('synced', 'GitHub');
  } else {
    // Prüfe ob wir lokal im Repo laufen (z. B. lokaler Dev-Server)
    try {
      const probe = await fetch('../ausgaben/index.json', { cache: 'no-store' });
      if (probe.ok) {
        state.mode = 'local';
        setSyncUi('pending', 'Lokal');
      }
    } catch {
      state.mode = 'none';
    }
  }

  if (state.mode === 'none') {
    renderConnectGate();
    return;
  }

  await loadIndexAndFeedback();
}

async function loadIndexAndFeedback() {
  root.innerHTML = `<div class="loading-state"><p class="eyebrow">WIRD GELADEN</p><p class="loading-text">Ausgaben werden abgerufen…</p></div>`;
  try {
    const idxRes = await fetchJsonResource('ausgaben/index.json', { throwOn404: true });
    if (!idxRes?.json?.ausgaben?.length) {
      throw new Error('Keine Ausgaben in ausgaben/index.json gefunden.');
    }
    state.index = idxRes.json;

    // Feedback laden
    const fbRes = await fetchJsonResource('feedback.json');
    if (fbRes?.json) {
      state.feedback = fbRes.json;
      state.feedbackSha = fbRes.sha;
    } else {
      const localFb = localStorage.getItem(STORAGE_LOCAL_FB);
      if (localFb) state.feedback = JSON.parse(localFb);
    }
    updateSavedCount();

    populateKwSelect();

    const route = parseHash();
    state.view = route.view;
    const availableKws = state.index.ausgaben.map((a) => a.kw);
    state.currentKw = route.kw === 'latest' || !availableKws.includes(route.kw)
      ? state.index.ausgaben[0].kw
      : route.kw;

    kwSelect.value = state.currentKw;
    await loadCurrentEdition();
  } catch (err) {
    console.error(err);
    setSyncUi('error', 'Fehler');
    root.innerHTML = `
      <div class="empty-card">
        <p class="eyebrow">VERBINDUNGSFEHLER</p>
        <h1>Ausgabe konnte nicht geladen werden</h1>
        <p>${esc(err.message)}</p>
        <button type="button" class="btn-primary" id="retry-settings">Verbindung prüfen</button>
      </div>
    `;
    document.getElementById('retry-settings')?.addEventListener('click', openSettingsModal);
  }
}

function populateKwSelect() {
  kwSelect.innerHTML = state.index.ausgaben
    .map((a) => `<option value="${esc(a.kw)}">${esc(a.kw)} · ${esc(a.datum)}</option>`)
    .join('');
}

async function loadCurrentEdition() {
  const entry = state.index.ausgaben.find((a) => a.kw === state.currentKw) || state.index.ausgaben[0];
  state.currentKw = entry.kw;
  kwSelect.value = entry.kw;
  setHash(state.view, entry.kw);
  updateModeTabs();

  const [aiRes, evRes] = await Promise.all([
    entry.ai ? fetchJsonResource(`ausgaben/${entry.ai}`).catch(() => null) : null,
    entry.events ? fetchJsonResource(`ausgaben/${entry.events}`).catch(() => null) : null,
  ]);
  state.aiData = aiRes?.json || null;
  state.eventsData = evRes?.json || null;

  render();
}

function updateModeTabs() {
  document.querySelectorAll('.mode-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === state.view);
  });
}

// --- Rendering ---

function render() {
  if (state.view === 'ai') renderAiView();
  else if (state.view === 'events') renderEventsView();
  else renderSavedView();
}

function renderLocalBanner() {
  if (state.mode !== 'local') return '';
  return `
    <div class="local-banner">
      <span><strong>Lokaler Vorschaumodus:</strong> Klick-Feedback wird vorerst im Browser gespeichert.</span>
      <button type="button" class="btn-secondary" id="banner-connect-btn">Mit GitHub verbinden</button>
    </div>
  `;
}

function renderFeedbackBar(itemId, meta, tags = []) {
  const fb = getFeedback(itemId);
  const isRel = fb.bewertung === 'relevant';
  const isNoise = fb.bewertung === 'noise';
  const isStar = Boolean(fb.gemerkt);
  const noteText = fb.notiz || '';

  return `
    <div class="feedback-bar" data-item-id="${esc(itemId)}" data-typ="${esc(meta.typ)}" data-titel="${esc(meta.titel)}" data-kat="${esc(meta.kategorie || '')}">
      <div class="feedback-buttons">
        <button type="button" class="fb-btn ${isRel ? 'active-relevant' : ''}" data-action="relevant">↑ Relevant</button>
        <button type="button" class="fb-btn ${isNoise ? 'active-noise' : ''}" data-action="noise">↓ Weniger</button>
        <button type="button" class="fb-btn ${isStar ? 'active-star' : ''}" data-action="star">★ ${isStar ? 'Gemerkt' : 'Merken'}</button>
        <button type="button" class="fb-btn" data-action="toggle-note">${noteText ? 'Notiz bearbeiten' : '+ Notiz'}</button>
      </div>
      ${tags.length ? `<div class="story-tags">${tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>` : ''}
    </div>
    ${noteText ? `<p class="note-saved">Notiz: „${esc(noteText)}“</p>` : ''}
    <div class="note-box" data-note-for="${esc(itemId)}" hidden>
      <input type="text" class="note-input" placeholder="Kurze Lernnotiz (z. B. „Mehr davon“ oder „Künftig rausfiltern“)…" value="${esc(noteText)}">
      <button type="button" class="btn-secondary" data-save-note="${esc(itemId)}">Speichern</button>
    </div>
  `;
}

function renderAiView() {
  const d = state.aiData;
  if (!d) {
    root.innerHTML = `${renderLocalBanner()}<div class="empty-card"><p class="eyebrow">${esc(state.currentKw)}</p><h1>Noch keine AI-Ausgabe</h1><p>Für diese Kalenderwoche liegt noch kein AI-Briefing im Repository vor.</p></div>`;
    bindBannerConnect();
    return;
  }

  const sections = d.sektionen || [];
  const navLinks = [
    ...sections.map((s) => `<a class="section-pill" href="#sec-${esc(s.id)}">${esc(s.titel)}</a>`),
    d.setup_review ? `<a class="section-pill" href="#sec-setup-review">Setup-Review</a>` : '',
  ].join('');

  const sectionsHtml = sections.map((sec) => {
    const itemsHtml = (sec.eintraege || []).map((item) => {
      const fb = getFeedback(item.id);
      const cls = [
        'story',
        fb.bewertung === 'noise' ? 'is-noise' : '',
        fb.bewertung === 'relevant' ? 'is-relevant' : '',
        fb.gemerkt ? 'is-starred' : '',
      ].filter(Boolean).join(' ');

      const linksHtml = (item.weitere_links || [])
        .map((l) => `<a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.titel)} ↗</a>`)
        .join('');

      return `
        <article class="${cls}" id="item-${esc(item.id)}">
          <div class="story-meta">
            <span class="story-eyebrow">${esc(item.unterkategorie || sec.titel)}</span>
            <span class="story-source">${esc(item.quelle || '')}${item.datum ? ` · ${esc(item.datum)}` : ''}</span>
          </div>
          <h3 class="story-title">
            ${item.url ? `<a href="${esc(item.url)}" target="_blank" rel="noopener">${esc(item.titel)}<span class="ext-arrow">↗</span></a>` : esc(item.titel)}
          </h3>
          <p class="story-prose">${esc(item.zusammenfassung)}</p>
          ${item.relevanz_fuer_dich ? `<div class="story-relevance"><strong>Relevanz für deine Arbeit:</strong> ${esc(item.relevanz_fuer_dich)}</div>` : ''}
          ${item.aktion ? `<div class="story-action"><span class="action-badge">${esc(item.aktion_typ || 'Action')}</span><span>${esc(item.aktion)}</span></div>` : ''}
          ${(item.vertiefung || linksHtml) ? `
            <details class="deep-dive">
              <summary>Vertiefung, Zahlen &amp; Quellen</summary>
              <div class="deep-dive-body">
                ${item.vertiefung ? `<p>${esc(item.vertiefung)}</p>` : ''}
                ${linksHtml ? `<div class="deep-dive-links">${linksHtml}</div>` : ''}
              </div>
            </details>
          ` : ''}
          ${renderFeedbackBar(item.id, { typ: 'ai', titel: item.titel, kategorie: sec.titel, kw: d.kw }, item.tags || [])}
        </article>
      `;
    }).join('');

    return `
      <section class="editorial-section" id="sec-${esc(sec.id)}">
        <div class="section-heading">
          <h2>${esc(sec.titel)}</h2>
          <span class="section-count">${(sec.eintraege || []).length} Beiträge</span>
        </div>
        ${itemsHtml}
      </section>
    `;
  }).join('');

  // News-unabhängiger Setup-Review
  let setupHtml = '';
  if (d.setup_review) {
    const sr = d.setup_review;
    const triggersHtml = (sr.playbook_check || []).map((t) => `
      <div class="setup-card">
        <div class="setup-card-top">
          <span class="setup-card-name">${esc(t.baustein)}</span>
          <span class="status-chip status-${esc((t.status || '').toLowerCase())}">${esc(t.status)}</span>
        </div>
        <p>${esc(t.einschaetzung)}</p>
      </div>
    `).join('');

    const recItems = (sr.empfehlungen || []).map((rec) => {
      const fb = getFeedback(rec.id);
      const cls = ['story', fb.bewertung === 'noise' ? 'is-noise' : '', fb.bewertung === 'relevant' ? 'is-relevant' : '', fb.gemerkt ? 'is-starred' : ''].filter(Boolean).join(' ');
      return `
        <article class="${cls}" id="item-${esc(rec.id)}">
          <div class="story-meta">
            <span class="story-eyebrow">${esc(rec.bereich || 'SETUP-REVIEW')}</span>
            <span class="story-source">${esc(rec.aufwand || '')}</span>
          </div>
          <h3 class="story-title">${esc(rec.titel)}</h3>
          <p class="story-prose">${esc(rec.begruendung)}</p>
          ${rec.naechster_schritt ? `<div class="story-action"><span class="action-badge">Ausbaustufe</span><span>${esc(rec.naechster_schritt)}</span></div>` : ''}
          ${renderFeedbackBar(rec.id, { typ: 'setup', titel: rec.titel, kategorie: 'Setup-Review', kw: d.kw }, rec.tags || [])}
        </article>
      `;
    }).join('');

    setupHtml = `
      <section class="editorial-section" id="sec-setup-review">
        <div class="section-heading">
          <h2>News-unabhängiger Weekly Setup-Review</h2>
          <span class="section-count">Gesamt-Setup &amp; Radar-Meta</span>
        </div>
        ${sr.zusammenfassung ? `<div class="executive-brief"><p>${esc(sr.zusammenfassung)}</p></div>` : ''}
        ${triggersHtml ? `<div class="setup-grid">${triggersHtml}</div>` : ''}
        ${sr.meta_reflexion ? `
          <article class="story" id="item-${esc(sr.meta_reflexion.id || 'meta-reflexion-' + d.kw)}">
            <div class="story-meta">
              <span class="story-eyebrow">META-REFLEXION · DIESE ROUTINE SELBST</span>
              <span class="story-source">${esc(sr.meta_reflexion.collector_health || '')}</span>
            </div>
            <h3 class="story-title">${esc(sr.meta_reflexion.titel || 'Qualität & Ausbau des Weekly Radars')}</h3>
            <p class="story-prose">${esc(sr.meta_reflexion.bewertung)}</p>
            ${sr.meta_reflexion.naechste_stufe ? `<div class="story-action"><span class="action-badge">Routine-Ausbau</span><span>${esc(sr.meta_reflexion.naechste_stufe)}</span></div>` : ''}
            ${renderFeedbackBar(sr.meta_reflexion.id || `meta-${d.kw}`, { typ: 'setup', titel: 'Radar Meta-Reflexion', kategorie: 'Meta', kw: d.kw })}
          </article>
        ` : ''}
        ${recItems}
      </section>
    `;
  }

  root.innerHTML = `
    ${renderLocalBanner()}
    <header class="issue-header">
      <div class="issue-kicker">
        <span>AI WEEKLY &amp; SETUP-REVIEW</span>
        <span class="muted">·</span>
        <span class="muted">${esc(d.kw)}</span>
        <span class="muted">·</span>
        <span class="muted">${esc(d.datum)}</span>
      </div>
      <h1 class="issue-title">${esc(d.titel)}</h1>
      <p class="issue-subtitle">${esc(d.untertitel || '')}</p>
      <div class="issue-meta-bar">
        ${d.lesezeit ? `<span>Lesezeit: ${esc(d.lesezeit)}</span>` : ''}
        ${d.quellen_statistik ? `<span>${esc(d.quellen_statistik)}</span>` : ''}
        ${d.modell ? `<span>Modell: ${esc(d.modell)}</span>` : ''}
      </div>
    </header>

    ${(d.executive_brief || []).length ? `
      <section class="executive-brief" aria-label="Executive Brief">
        <h2>Executive Brief</h2>
        ${d.executive_brief.map((p) => `<p>${esc(p)}</p>`).join('')}
      </section>
    ` : ''}

    <nav class="section-nav" aria-label="Kapitel">${navLinks}</nav>
    ${sectionsHtml}
    ${setupHtml}
  `;

  bindBannerConnect();
  bindFeedbackHandlers();
}

function renderEventsView() {
  const d = state.eventsData;
  if (!d) {
    root.innerHTML = `${renderLocalBanner()}<div class="empty-card"><p class="eyebrow">${esc(state.currentKw)}</p><h1>Noch keine Event-Ausgabe</h1><p>Für diese Kalenderwoche liegt noch kein Event-Radar im Repository vor.</p></div>`;
    bindBannerConnect();
    return;
  }

  const allEvents = d.events || [];
  const urgent = allEvents.filter((e) => e.frist_dringend);
  const categories = [...new Set(allEvents.map((e) => e.kategorie).filter(Boolean))];

  const filtered = allEvents.filter((e) => {
    if (state.eventFilter.ring !== 'alle' && e.ring !== state.eventFilter.ring) return false;
    if (state.eventFilter.kategorie !== 'alle' && e.kategorie !== state.eventFilter.kategorie) return false;
    if (state.eventFilter.nurFrei && e.kalender_status === 'konflikt') return false;
    return true;
  });

  const ringLabel = { muenster: 'Ring 1 · Lokal', nrw: 'Ring 2 · Region', dach: 'Ring 3 · Überregional', online: 'Online-Highlight', ...(d.ring_labels || {}) };

  const urgentHtml = urgent.length ? `
    <section class="deadline-alert" aria-label="Dringende Bewerbungsfristen">
      <h2>Bewerbungsfristen in den nächsten ~3 Wochen (${urgent.length})</h2>
      <ul class="deadline-list">
        ${urgent.map((e) => `
          <li class="deadline-item">
            <a href="#item-${esc(e.id)}"><strong>${esc(e.titel)}</strong> · ${esc(e.veranstalter || e.ort)}</a>
            <span class="deadline-countdown">Frist: ${esc(e.bewerbungsfrist)}${e.frist_countdown ? ` (${esc(e.frist_countdown)})` : ''}</span>
          </li>
        `).join('')}
      </ul>
    </section>
  ` : '';

  const cardsHtml = filtered.length ? filtered.map((ev) => {
    const fb = getFeedback(ev.id);
    const cls = [
      'story',
      fb.bewertung === 'noise' ? 'is-noise' : '',
      fb.bewertung === 'relevant' ? 'is-relevant' : '',
      fb.gemerkt ? 'is-starred' : '',
    ].filter(Boolean).join(' ');

    const calClass = ev.kalender_status === 'konflikt' ? 'badge-cal-konflikt' : 'badge-cal-frei';
    const calText = ev.kalender_status === 'konflikt'
      ? `Konflikt: ${ev.kalender_hinweis || 'Termin belegt'}`
      : (ev.kalender_hinweis || 'Kalender frei');

    return `
      <article class="${cls}" id="item-${esc(ev.id)}">
        <div class="event-badges">
          <span class="badge badge-ring-${esc(ev.ring || 'dach')}">${esc(ringLabel[ev.ring] || ev.ring)}</span>
          <span class="badge">${esc(ev.datum_anzeige || ev.datum)}</span>
          <span class="badge">${esc(ev.ort)}</span>
          ${ev.kosten ? `<span class="badge">${esc(ev.kosten)}</span>` : ''}
          <span class="badge ${calClass}">${esc(calText)}</span>
          ${ev.bewerbungsfrist ? `<span class="badge ${ev.frist_dringend ? 'badge-deadline-urgent' : ''}">Frist: ${esc(ev.bewerbungsfrist)}</span>` : ''}
        </div>
        <h3 class="story-title">
          ${ev.url ? `<a href="${esc(ev.url)}" target="_blank" rel="noopener">${esc(ev.titel)}<span class="ext-arrow">↗</span></a>` : esc(ev.titel)}
        </h3>
        ${ev.veranstalter ? `<p class="event-org">${esc(ev.veranstalter)} · ${esc(ev.kategorie || '')}</p>` : ''}
        <p class="story-prose">${esc(ev.warum_relevant)}</p>
        ${ev.format_details ? `<div class="story-relevance"><strong>Format &amp; Zielgruppe:</strong> ${esc(ev.format_details)}</div>` : ''}
        ${ev.url ? `<div class="story-action"><span class="action-badge">Details</span><a href="${esc(ev.url)}" target="_blank" rel="noopener">Anmeldung &amp; Ausschreibung öffnen ↗</a></div>` : ''}
        ${renderFeedbackBar(ev.id, { typ: 'event', titel: ev.titel, kategorie: `${ev.ring}/${ev.kategorie || ''}`, kw: d.kw }, ev.tags || [])}
      </article>
    `;
  }).join('') : `<div class="empty-card"><p class="eyebrow">FILTER</p><p>Keine Events für diese Filterkombination.</p></div>`;

  root.innerHTML = `
    ${renderLocalBanner()}
    <header class="issue-header">
      <div class="issue-kicker">
        <span>${esc(d.kicker || 'EVENT RADAR')}</span>
        <span class="muted">·</span>
        <span class="muted">${esc(d.kw)}</span>
        <span class="muted">·</span>
        <span class="muted">${esc(d.datum)}</span>
      </div>
      <h1 class="issue-title">${esc(d.titel)}</h1>
      <p class="issue-subtitle">${esc(d.untertitel || '')}</p>
      <div class="issue-meta-bar">
        <span>${allEvents.length} kuratierte Events</span>
        ${d.quellen_statistik ? `<span>${esc(d.quellen_statistik)}</span>` : ''}
      </div>
    </header>

    ${urgentHtml}

    <div class="filter-bar">
      <div class="filter-pills" id="ring-filters">
        ${['alle', 'muenster', 'nrw', 'dach', 'online'].map((r) => {
          const labels = { alle: 'Alle', muenster: 'Ring 1', nrw: 'Ring 2', dach: 'Ring 3', online: 'Online-Highlights', ...(d.ring_kurz || {}) };
          return `<button type="button" class="filter-pill ${state.eventFilter.ring === r ? 'active' : ''}" data-ring="${r}">${esc(labels[r])}</button>`;
        }).join('')}
      </div>
      <div class="filter-controls">
        <select id="kat-filter" class="filter-select" aria-label="Kategorie filtern">
          <option value="alle">Alle Kategorien</option>
          ${categories.map((c) => `<option value="${esc(c)}" ${state.eventFilter.kategorie === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}
        </select>
        <label class="filter-check">
          <input type="checkbox" id="frei-filter" ${state.eventFilter.nurFrei ? 'checked' : ''}>
          <span>Nur ohne Konflikt</span>
        </label>
      </div>
    </div>

    <section class="editorial-section">
      <div class="section-heading">
        <h2>Relevante Termine &amp; Ausschreibungen</h2>
        <span class="section-count">${filtered.length} von ${allEvents.length}</span>
      </div>
      ${cardsHtml}
    </section>
  `;

  bindBannerConnect();
  bindFeedbackHandlers();

  document.getElementById('ring-filters')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-ring]');
    if (!btn) return;
    state.eventFilter.ring = btn.dataset.ring;
    renderEventsView();
  });
  document.getElementById('kat-filter')?.addEventListener('change', (e) => {
    state.eventFilter.kategorie = e.target.value;
    renderEventsView();
  });
  document.getElementById('frei-filter')?.addEventListener('change', (e) => {
    state.eventFilter.nurFrei = e.target.checked;
    renderEventsView();
  });
}

function renderSavedView() {
  const entries = Object.entries(state.feedback.eintraege || {})
    .sort((a, b) => (b[1].aktualisiert || '').localeCompare(a[1].aktualisiert || ''));
  const starred = entries.filter(([, v]) => v.gemerkt);
  const rated = entries.filter(([, v]) => v.bewertung);

  const renderRow = ([id, v]) => `
    <article class="story">
      <div class="story-meta">
        <span class="story-eyebrow">${esc((v.typ || '').toUpperCase())} · ${esc(v.kategorie || '')}</span>
        <span class="story-source">${esc(v.kw || '')}</span>
      </div>
      <h3 class="story-title">${esc(v.titel || id)}</h3>
      ${renderFeedbackBar(id, { typ: v.typ, titel: v.titel, kategorie: v.kategorie, kw: v.kw })}
    </article>
  `;

  root.innerHTML = `
    ${renderLocalBanner()}
    <header class="issue-header">
      <div class="issue-kicker"><span>PERSÖNLICHES LERNSIGNAL &amp; MERKLISTE</span></div>
      <h1 class="issue-title">Gemerkt &amp; Feedback-Log</h1>
      <p class="issue-subtitle">Jede Bewertung hier wird automatisch vom nächsten Freitags-Agent eingelesen, um Themen, Quellen und Event-Filter kontinuierlich auf dich zuzuschneiden.</p>
    </header>

    <section class="editorial-section">
      <div class="section-heading">
        <h2>★ Gemerkte Beiträge &amp; Events</h2>
        <span class="section-count">${starred.length}</span>
      </div>
      ${starred.length ? starred.map(renderRow).join('') : '<p class="issue-subtitle">Noch nichts gemerkt. Tippe bei einem Thema oder Event auf „★ Merken“.</p>'}
    </section>

    <section class="editorial-section">
      <div class="section-heading">
        <h2>Alle Lernsignale (Relevant / Weniger)</h2>
        <span class="section-count">${rated.length}</span>
      </div>
      ${rated.length ? rated.map(renderRow).join('') : '<p class="issue-subtitle">Noch keine Bewertungen abgegeben.</p>'}
    </section>
  `;

  bindBannerConnect();
  bindFeedbackHandlers();
}

function renderConnectGate() {
  root.innerHTML = `
    <div class="empty-card">
      <p class="eyebrow">PRIVATE EDITORIAL READER</p>
      <h1>Weekly Radar verbinden</h1>
      <p>
        Diese Reader-Oberfläche speichert keine Daten auf externen Servern. Verbinde einmalig dein privates GitHub-Repository, um deine AI-Briefings, Setup-Reviews und den Event-Radar zu lesen und per 1 Klick Feedback zurückzuspielen.
      </p>
      <button type="button" class="btn-primary" id="gate-connect-btn">Repository verbinden</button>
    </div>
  `;
  document.getElementById('gate-connect-btn')?.addEventListener('click', openSettingsModal);
}

// --- Event-Binding ---

function bindBannerConnect() {
  document.getElementById('banner-connect-btn')?.addEventListener('click', openSettingsModal);
}

function bindFeedbackHandlers() {
  root.querySelectorAll('.feedback-bar').forEach((bar) => {
    const itemId = bar.dataset.itemId;
    const meta = { typ: bar.dataset.typ, titel: bar.dataset.titel, kategorie: bar.dataset.kat };

    bar.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      const cur = getFeedback(itemId);

      if (action === 'relevant') {
        updateFeedback(itemId, meta, { bewertung: cur.bewertung === 'relevant' ? null : 'relevant' });
        render();
      } else if (action === 'noise') {
        updateFeedback(itemId, meta, { bewertung: cur.bewertung === 'noise' ? null : 'noise' });
        render();
      } else if (action === 'star') {
        updateFeedback(itemId, meta, { gemerkt: !cur.gemerkt });
        render();
      } else if (action === 'toggle-note') {
        const box = root.querySelector(`[data-note-for="${CSS.escape(itemId)}"]`);
        if (box) {
          box.hidden = !box.hidden;
          if (!box.hidden) box.querySelector('input')?.focus();
        }
      }
    });
  });

  root.querySelectorAll('[data-save-note]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const itemId = btn.dataset.saveNote;
      const box = root.querySelector(`[data-note-for="${CSS.escape(itemId)}"]`);
      const bar = root.querySelector(`.feedback-bar[data-item-id="${CSS.escape(itemId)}"]`);
      const val = box?.querySelector('input')?.value.trim() || '';
      const meta = { typ: bar?.dataset.typ, titel: bar?.dataset.titel, kategorie: bar?.dataset.kat };
      updateFeedback(itemId, meta, { notiz: val || null });
      showToast('Notiz gespeichert');
      render();
    });
  });
}

function openSettingsModal() {
  document.getElementById('cfg-owner').value = state.cfg?.owner || '';
  document.getElementById('cfg-repo').value = state.cfg?.repo || '';
  document.getElementById('cfg-branch').value = state.cfg?.branch || 'main';
  document.getElementById('cfg-path').value = state.cfg?.basePath || '';
  document.getElementById('cfg-token').value = state.cfg?.token || '';
  cfgError.hidden = true;
  modal.showModal();
}

function wireEvents() {
  document.getElementById('theme-toggle').addEventListener('click', toggleTheme);
  document.getElementById('settings-btn').addEventListener('click', openSettingsModal);
  document.getElementById('modal-close').addEventListener('click', () => modal.close());
  document.getElementById('cfg-cancel').addEventListener('click', () => modal.close());

  syncBtn.addEventListener('click', () => {
    if (state.mode === 'github') {
      syncFeedbackToGithub();
      showToast('Synchronisation gestartet…');
    } else {
      openSettingsModal();
    }
  });

  document.getElementById('cfg-disconnect').addEventListener('click', () => {
    saveConfig(null);
    state.mode = 'none';
    modal.close();
    setSyncUi('', 'Getrennt');
    renderConnectGate();
  });

  settingsForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    cfgError.hidden = true;
    const nextCfg = {
      owner: document.getElementById('cfg-owner').value.trim(),
      repo: document.getElementById('cfg-repo').value.trim(),
      branch: document.getElementById('cfg-branch').value.trim() || 'main',
      basePath: document.getElementById('cfg-path').value.trim() || 'bereiche/organisation/radar',
      token: document.getElementById('cfg-token').value.trim(),
    };
    if (!nextCfg.token) {
      cfgError.textContent = 'Bitte ein GitHub Fine-Grained Personal Access Token eintragen.';
      cfgError.hidden = false;
      return;
    }
    saveConfig(nextCfg);
    state.mode = 'github';
    modal.close();
    setSyncUi('synced', 'GitHub');
    await loadIndexAndFeedback();
  });

  document.querySelectorAll('.mode-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.view = btn.dataset.view;
      setHash(state.view, state.currentKw);
      updateModeTabs();
      render();
      window.scrollTo({ top: 0, behavior: 'instant' });
    });
  });

  kwSelect.addEventListener('change', async () => {
    state.currentKw = kwSelect.value;
    await loadCurrentEdition();
  });

  window.addEventListener('hashchange', async () => {
    if (!state.index) return;
    const route = parseHash();
    state.view = route.view;
    if (route.kw && route.kw !== 'latest' && route.kw !== state.currentKw) {
      state.currentKw = route.kw;
      await loadCurrentEdition();
    } else {
      updateModeTabs();
      render();
    }
  });
}

bootstrap();
