/**
 * popup.js — PageLens Popup Controller
 *
 * Responsibilities:
 * - Render current tab info
 * - Manage settings UI (provider, key, style, theme)
 * - Orchestrate the summarise flow (extract → background → render)
 * - Cache lookup / invalidation
 * - In-page highlight toggle
 *
 * Security notes:
 * - API key is NEVER included in chrome.runtime.sendMessage payloads.
 *   The background service worker reads it directly from chrome.storage.
 * - All dynamic content is set via textContent, never innerHTML.
 *   The only innerHTML uses are for static, hardcoded SVG strings
 *   that contain zero user or AI-derived data.
 */

'use strict';

// ─── State ───────────────────────────────────────────────────────────────────

let currentTab   = null;
let lastSummary  = null;
let highlighting = false;

// ─── Boot ────────────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', async () => {
  await Promise.all([loadTheme(), loadCurrentTab(), loadSettings()]);
  await renderView();
  bindEvents();

  // Re-run renderView in case storage read was too fast
  setTimeout(async () => {
    await renderView();
  }, 150);
});

// ─── Tab Info ────────────────────────────────────────────────────────────────

async function loadCurrentTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    currentTab = tab || null;

    if (!tab) return;

    // Title — textContent only
    const titleEl = document.getElementById('pageTitle');
    titleEl.textContent = tab.title || 'Untitled page';

    // Host
    const hostEl = document.getElementById('pageHost');
    try {
      hostEl.textContent = new URL(tab.url).hostname;
    } catch {
      hostEl.textContent = '';
    }

    // Favicon — safe: we control the img element, src is from chrome API
    if (tab.favIconUrl) {
      const wrap = document.getElementById('faviconWrap');
      const img = document.createElement('img');
      img.alt = '';
      img.width = 16;
      img.height = 16;
      img.onerror = () => { /* leave default SVG in place */ };
      img.src = tab.favIconUrl;
      wrap.innerHTML = ''; // clear default SVG (static, safe)
      wrap.appendChild(img);
    }
  } catch (err) {
    console.warn('[PageLens] Could not load tab info:', err);
  }
}

// ─── View Routing ─────────────────────────────────────────────────────────────

async function renderView() {
  const { apiKey } = await chrome.storage.local.get('apiKey');
  const hasKey = Boolean(apiKey && apiKey.trim());

  const onboarding = document.getElementById('onboarding');
  const mainView   = document.getElementById('mainView');

  if (!onboarding || !mainView) {
    console.warn('[PageLens] renderView: elements not found yet, retrying...');
    setTimeout(renderView, 100);
    return;
  }

  onboarding.style.display = hasKey ? 'none'  : 'flex';
  mainView.style.display   = hasKey ? 'flex'  : 'none';

  console.log('[PageLens] renderView — hasKey:', hasKey);
}
// ─── Settings ────────────────────────────────────────────────────────────────

async function loadSettings() {
  const data = await chrome.storage.local.get(['apiKey', 'provider', 'summaryStyle']);

  if (data.apiKey)       val('apiKeyInput',    data.apiKey);
  if (data.provider)     val('providerSelect', data.provider);
  if (data.summaryStyle) val('summaryStyle',   data.summaryStyle);
}

async function saveSettings() {
  const apiKey      = val('apiKeyInput').trim();
  const provider    = val('providerSelect');
  const summaryStyle = val('summaryStyle');

  await chrome.storage.local.set({ apiKey, provider, summaryStyle });
  closeSettings();
  await renderView();
  showInlineStatus('Settings saved ✓', 'ok');
}

function closeSettings() {
  const panel = document.getElementById('settingsPanel');
  panel.classList.add('hidden');
  document.getElementById('settingsBtn').setAttribute('aria-expanded', 'false');
}

function openSettings() {
  const panel = document.getElementById('settingsPanel');
  panel.classList.remove('hidden');
  document.getElementById('settingsBtn').setAttribute('aria-expanded', 'true');
  document.getElementById('apiKeyInput').focus();
}

// ─── Theme ────────────────────────────────────────────────────────────────────

async function loadTheme() {
  const { theme } = await chrome.storage.local.get('theme');
  applyTheme(theme || 'light');
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  // Toggle moon/sun icons — these are static SVGs, no dynamic data
  document.querySelector('.icon-moon').classList.toggle('hidden', theme === 'dark');
  document.querySelector('.icon-sun').classList.toggle('hidden',  theme !== 'dark');
}

async function toggleTheme() {
  const { theme } = await chrome.storage.local.get('theme');
  const next = theme === 'dark' ? 'light' : 'dark';
  await chrome.storage.local.set({ theme: next });
  applyTheme(next);
}

// ─── Summarise Flow ───────────────────────────────────────────────────────────

async function summarisePage(forceRefresh = false) {
  if (!currentTab?.url) { showError('Cannot access the current tab.'); return; }

  if (/^chrome(-extension)?:\/\//i.test(currentTab.url)) {
    showError('PageLens cannot summarise browser internal pages.');
    return;
  }

  // Check API key before doing anything expensive
  const { apiKey } = await chrome.storage.local.get('apiKey');
  if (!apiKey?.trim()) {
    showError('No API key configured — open Settings (⚙) to add one.');
    return;
  }

  resetSummary();
  setLoading(true, 'Reading page content…');

  try {
    // ── Cache check ───────────────────────────────────────────────────
    if (!forceRefresh) {
      const cacheKey = `cache_${currentTab.url}`;
      const hit = await chrome.storage.local.get(cacheKey);
      if (hit[cacheKey]) {
        setLoading(false);
        renderSummary(hit[cacheKey], /* fromCache */ true);
        return;
      }
    }

    // ── Step 1: extract content ──────────────────────────────────────
    setLoading(true, 'Extracting page content…');
    let extracted;
    try {
      extracted = await chrome.tabs.sendMessage(currentTab.id, { type: 'EXTRACT_CONTENT' });
    } catch {
      throw new Error('Could not reach the page. Try reloading it and trying again.');
    }

    if (!extracted?.content) {
      throw new Error('Could not extract readable content from this page.');
    }

    // ── Step 2: send to background (NO api key in payload) ───────────
    setLoading(true, 'Generating summary…');

    // Only send content + metadata. The background reads the key from storage itself.
    const result = await chrome.runtime.sendMessage({
      type: 'SUMMARIZE',
      payload: {
        content:   extracted.content,
        title:     extracted.title,
        url:       currentTab.url,
        wordCount: extracted.wordCount
      }
    });

    if (result?.error) throw new Error(result.error);
    if (!result)       throw new Error('No response from background. Try again.');

    // ── Cache ─────────────────────────────────────────────────────────
    const cacheKey = `cache_${currentTab.url}`;
    await chrome.storage.local.set({ [cacheKey]: { ...result, cachedAt: Date.now() } });

    setLoading(false);
    renderSummary(result, false);

  } catch (err) {
    setLoading(false);
    showError(err.message || 'An unexpected error occurred.');
    console.error('[PageLens]', err);
  }
}

// ─── Render Summary ───────────────────────────────────────────────────────────

function renderSummary(data, fromCache) {
  lastSummary = data;

  // ── Stats (all safe: numbers + static strings) ──────────────────────
  const mins = data.wordCount ? Math.max(1, Math.round(data.wordCount / 200)) : null;

  const statTime = document.getElementById('statTime');
  statTime.textContent = '';
  if (mins !== null) {
    statTime.appendChild(clockSVG());
    statTime.appendChild(document.createTextNode(` ${mins} min read`));
  }

  const statWords = document.getElementById('statWords');
  statWords.textContent = '';
  if (data.wordCount) {
    statWords.appendChild(lineSVG());
    statWords.appendChild(document.createTextNode(` ${data.wordCount.toLocaleString()} words`));
  }

  const cachedEl = document.getElementById('statCached');
  cachedEl.classList.toggle('hidden', !fromCache);

  // ── Sections ─────────────────────────────────────────────────────────
  const body = document.getElementById('summaryBody');
  body.textContent = ''; // safe clear

  if (data.summary?.length) {
    body.appendChild(buildSection('Summary', bulletIconSVG(), buildBullets(data.summary)));
  }
  if (data.insights?.length) {
    body.appendChild(buildSection('Key Insights', insightIconSVG(), buildInsights(data.insights)));
  }

  // Show output, enable highlight button
  setEl('summaryOut', false);
  document.getElementById('summaryOut').classList.remove('hidden');
  const hlBtn = document.getElementById('highlightBtn');
  hlBtn.disabled = false;
}

function buildSection(titleText, iconSVGEl, contentEl) {
  const section = document.createElement('div');
  section.className = 's-section';

  const header = document.createElement('div');
  header.className = 's-header';

  const iconWrap = document.createElement('div');
  iconWrap.className = 's-icon';
  iconWrap.appendChild(iconSVGEl);

  const titleEl = document.createElement('span');
  titleEl.className = 's-title';
  titleEl.textContent = titleText; // static string — safe

  header.appendChild(iconWrap);
  header.appendChild(titleEl);

  const bodyEl = document.createElement('div');
  bodyEl.className = 's-body';
  bodyEl.appendChild(contentEl);

  section.appendChild(header);
  section.appendChild(bodyEl);
  return section;
}

function buildBullets(items) {
  const ul = document.createElement('ul');
  ul.className = 'bullets';
  items.forEach((text, i) => {
    const li = document.createElement('li');
    li.textContent = text; // AI content — textContent only, never innerHTML
    li.style.animationDelay = `${i * 55}ms`;
    ul.appendChild(li);
  });
  return ul;
}

function buildInsights(insights) {
  const wrap = document.createElement('div');
  insights.forEach((item, i) => {
    const div = document.createElement('div');
    div.className = 'insight';
    div.style.animationDelay = `${i * 55}ms`;

    const labelEl = document.createElement('div');
    labelEl.className = 'insight-label';
    labelEl.textContent = item.label; // AI content — textContent only

    const textEl = document.createElement('div');
    textEl.className = 'insight-text';
    textEl.textContent = item.text; // AI content — textContent only

    div.appendChild(labelEl);
    div.appendChild(textEl);
    wrap.appendChild(div);
  });
  return wrap;
}

// ─── Inline SVG Builders (no dynamic data — all hardcoded paths) ─────────────

function clockSVG() {
  const svg = svgEl('12', '12');
  svg.innerHTML = '<circle cx="6" cy="6" r="5" stroke="currentColor" stroke-width="1.2"/><path d="M6 3.5V6l1.5 1.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>';
  return svg;
}
function lineSVG() {
  const svg = svgEl('12', '12');
  svg.innerHTML = '<path d="M1 3h10M1 6h7M1 9h8" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>';
  return svg;
}
function bulletIconSVG() {
  const svg = svgEl('10', '10');
  svg.innerHTML = '<path d="M3 2.5h6M3 5h6M3 7.5h4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="1" cy="2.5" r=".8" fill="currentColor"/><circle cx="1" cy="5" r=".8" fill="currentColor"/><circle cx="1" cy="7.5" r=".8" fill="currentColor"/>';
  return svg;
}
function insightIconSVG() {
  const svg = svgEl('10', '10');
  svg.innerHTML = '<circle cx="5" cy="5" r="1.8" stroke="currentColor" stroke-width="1.2"/><path d="M5 1v1M5 8v1M1 5h1M8 5h1M2.22 2.22l.7.7M7.08 7.08l.7.7M2.22 7.78l.7-.7M7.08 2.92l.7-.7" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/>';
  return svg;
}
function svgEl(w, h) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('width', w);
  s.setAttribute('height', h);
  s.setAttribute('viewBox', `0 0 ${w} ${h}`);
  s.setAttribute('fill', 'none');
  s.setAttribute('aria-hidden', 'true');
  return s;
}

// ─── Highlights ───────────────────────────────────────────────────────────────

async function toggleHighlights() {
  if (!lastSummary || !currentTab) return;

  const btn = document.getElementById('highlightBtn');

  if (highlighting) {
    await chrome.tabs.sendMessage(currentTab.id, { type: 'REMOVE_HIGHLIGHTS' });
    highlighting = false;
    btn.setAttribute('aria-pressed', 'false');
    btn.title = 'Highlight key phrases on page';
  } else {
    const phrases = extractHighlightPhrases(lastSummary);
    await chrome.tabs.sendMessage(currentTab.id, { type: 'HIGHLIGHT_CONTENT', phrases });
    highlighting = true;
    btn.setAttribute('aria-pressed', 'true');
    btn.title = 'Remove highlights';
  }
}

/**
 * Pull multi-word phrases from both summary bullets and insights.
 * Prefers longer, more specific phrases for better highlight precision.
 */
function extractHighlightPhrases(data) {
  const candidates = [];

  // From summary bullets — take second 3-5 word chunk (often the subject, not "The article…")
  (data.summary || []).forEach(bullet => {
    const words = bullet.trim().split(/\s+/);
    if (words.length >= 5) {
      candidates.push(words.slice(2, 7).join(' '));   // skip opener words
    } else if (words.length >= 3) {
      candidates.push(words.slice(0, 4).join(' '));
    }
  });

  // From insights — the text fields tend to be more specific
  (data.insights || []).forEach(insight => {
    const words = insight.text.trim().split(/\s+/);
    if (words.length >= 4) {
      candidates.push(words.slice(0, 5).join(' '));
    }
  });

  // Deduplicate and limit
  const seen = new Set();
  return candidates
    .filter(p => p.length >= 10)
    .filter(p => { if (seen.has(p)) return false; seen.add(p); return true; })
    .slice(0, 6);
}

// ─── Copy ─────────────────────────────────────────────────────────────────────

async function copySummary() {
  if (!lastSummary) return;

  const lines = [];
  if (lastSummary.summary?.length) {
    lines.push('## Summary');
    lastSummary.summary.forEach(b => lines.push(`• ${b}`));
    lines.push('');
  }
  if (lastSummary.insights?.length) {
    lines.push('## Key Insights');
    lastSummary.insights.forEach(i => lines.push(`${i.label}: ${i.text}`));
  }

  try {
    await navigator.clipboard.writeText(lines.join('\n').trim());
    showInlineStatus('Copied ✓', 'ok');
  } catch {
    showInlineStatus('Copy failed — try again', 'err');
  }
}

// ─── Cache Management ─────────────────────────────────────────────────────────

async function clearCache() {
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter(k => k.startsWith('cache_'));
  if (keys.length) await chrome.storage.local.remove(keys);
  showInlineStatus(`Cleared ${keys.length} cached summar${keys.length === 1 ? 'y' : 'ies'}`, 'ok');
}

// ─── UI Helpers ───────────────────────────────────────────────────────────────

function setLoading(on, label = 'Processing…') {
  const el = document.getElementById('loadingState');
  const lbl = document.getElementById('loadingLabel');
  lbl.textContent = label; // static-ish strings only, never AI content
  el.classList.toggle('hidden', !on);
  document.getElementById('summarizeBtn').disabled = on;

  if (on) {
    document.getElementById('errorState').classList.add('hidden');
    document.getElementById('summaryOut').classList.add('hidden');
  }
}

function showError(msg) {
  document.getElementById('errorMsg').textContent = msg; // textContent only
  document.getElementById('errorState').classList.remove('hidden');
  document.getElementById('loadingState').classList.add('hidden');
  document.getElementById('summaryOut').classList.add('hidden');
}

function resetSummary() {
  lastSummary = null;
  highlighting = false;
  document.getElementById('errorState').classList.add('hidden');
  document.getElementById('summaryOut').classList.add('hidden');
  document.getElementById('summaryBody').textContent = '';
  const hlBtn = document.getElementById('highlightBtn');
  hlBtn.disabled = true;
  hlBtn.setAttribute('aria-pressed', 'false');
}

/** Show a brief status message by temporarily changing the Copy button label */
let _statusTimer;
function showInlineStatus(msg, _type) {
  const btn = document.getElementById('copyBtn');
  if (!btn) return;
  const orig = btn.textContent;
  btn.textContent = msg; // safe: our own string
  clearTimeout(_statusTimer);
  _statusTimer = setTimeout(() => { btn.textContent = orig; }, 2400);
}

/** Helper: show/hide an element by id using the .hidden class */
function setEl(id, hidden) {
  document.getElementById(id)?.classList.toggle('hidden', hidden);
}

/** Helper: get or set an input/select value */
function val(id, v) {
  const el = document.getElementById(id);
  if (v !== undefined) { el.value = v; return v; }
  return el.value;
}

// ─── Events ───────────────────────────────────────────────────────────────────

function bindEvents() {
  // Primary action
  document.getElementById('summarizeBtn').addEventListener('click', () => summarisePage(false));

  // Highlight toggle
  document.getElementById('highlightBtn').addEventListener('click', toggleHighlights);

  // Settings open/close
  document.getElementById('settingsBtn').addEventListener('click', () => {
    const panel = document.getElementById('settingsPanel');
    const isHidden = panel.classList.contains('hidden');
    if (isHidden) openSettings(); else closeSettings();
  });

  // Onboarding → settings
  document.getElementById('onboardingSetupBtn').addEventListener('click', () => {
    setEl('onboarding', true);
    setEl('mainView', false);
    openSettings();
  });

  // Theme
  document.getElementById('themeToggle').addEventListener('click', toggleTheme);

  // Settings actions
  document.getElementById('saveSettings').addEventListener('click', saveSettings);
  document.getElementById('clearCacheBtn').addEventListener('click', clearCache);

  // Toggle key visibility
  document.getElementById('toggleKey').addEventListener('click', () => {
    const inp = document.getElementById('apiKeyInput');
    const isText = inp.type === 'text';
    inp.type = isText ? 'password' : 'text';
    document.querySelector('.eye-show').classList.toggle('hidden',  !isText);
    document.querySelector('.eye-hide').classList.toggle('hidden',   isText);
  });

  // Output actions
  document.getElementById('copyBtn').addEventListener('click', copySummary);
  document.getElementById('clearBtn').addEventListener('click', resetSummary);
  document.getElementById('refreshBtn').addEventListener('click', () => summarisePage(true));
  document.getElementById('retryBtn').addEventListener('click', () => summarisePage(false));

  // Keyboard
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') closeSettings();
    if (e.key === 'Enter' && document.activeElement?.id === 'apiKeyInput') saveSettings();
  });
}
