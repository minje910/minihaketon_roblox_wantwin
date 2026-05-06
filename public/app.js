const listEl = document.getElementById('list');
const statusEl = document.getElementById('status');
const updatedEl = document.getElementById('updated');
const countdownEl = document.getElementById('countdown');
const refreshBtn = document.getElementById('refresh');
const refreshIntervalEl = document.getElementById('refresh-interval');
const filterEl = document.getElementById('filter');
const langFilterEl = document.getElementById('lang-filter');
const hideNoPriceEl = document.getElementById('hide-no-price');
const tpl = document.getElementById('row-tpl');

let lastItems = [];
let currentFilter = 'all';
let currentLangFilter = 'all';
let hideNoPrice = false;
let refreshIntervalMs = 30_000;
let nextRefreshAt = 0;
let refreshTimer = null;
let countdownTimer = null;

// 사용자 설정을 새로고침에도 유지하도록 저장
function loadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem('rbx-prefs') || '{}');
    if (p.filter) { currentFilter = p.filter; filterEl.value = p.filter; }
    if (p.lang) { currentLangFilter = p.lang; langFilterEl.value = p.lang; }
    if (typeof p.hideNoPrice === 'boolean') {
      hideNoPrice = p.hideNoPrice;
      hideNoPriceEl.checked = p.hideNoPrice;
    }
    if (typeof p.refreshIntervalMs === 'number') {
      refreshIntervalMs = p.refreshIntervalMs;
      refreshIntervalEl.value = String(p.refreshIntervalMs);
    }
  } catch {}
}
function savePrefs() {
  localStorage.setItem('rbx-prefs', JSON.stringify({
    filter: currentFilter,
    lang: currentLangFilter,
    hideNoPrice,
    refreshIntervalMs,
  }));
}

const LANG_LABEL = {
  ko: '한국어', ja: '日本語', zh: '中文', en: 'EN', ru: 'RU', ar: 'AR', other: '기타', unknown: '?',
};

function passesLangFilter(item) {
  const lang = item.language || 'unknown';
  switch (currentLangFilter) {
    case 'all': return true;
    case 'exclude-en': return lang !== 'en';
    default: return lang === currentLangFilter;
  }
}

function fmtNum(n) {
  if (n == null) return '—';
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M';
  if (n >= 1_000) return (n / 1_000).toFixed(1) + 'K';
  return n.toLocaleString();
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return d.toLocaleString('ko-KR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function renderSkeleton() {
  listEl.innerHTML = '';
  for (let i = 0; i < 10; i++) {
    const li = document.createElement('li');
    li.className = 'skeleton';
    listEl.appendChild(li);
  }
}

function renderError(msg) {
  listEl.innerHTML = `<li class="error">에러: ${msg}</li>`;
}

function renderEmpty() {
  listEl.innerHTML = `<li class="empty">표시할 한정 아이템이 없어요.</li>`;
}

function render(items) {
  let filtered = items;
  if (currentFilter !== 'all') {
    filtered = filtered.filter((it) => it.category === currentFilter);
  }
  filtered = filtered.filter(passesLangFilter);
  if (hideNoPrice) {
    filtered = filtered.filter((it) => (it.price || 0) > 0);
  }

  if (!filtered.length) return renderEmpty();

  listEl.innerHTML = '';
  for (const it of filtered) {
    const node = tpl.content.cloneNode(true);
    const row = node.querySelector('.row');
    row.dataset.rank = it.rank;

    node.querySelector('.rank').textContent = it.rank;

    const img = node.querySelector('.thumb');
    if (it.thumbnail) img.src = it.thumbnail;
    else img.style.visibility = 'hidden';
    img.alt = it.name || '';

    node.querySelector('.name').textContent = it.name || '(이름 없음)';

    const tags = node.querySelector('.tags');
    const catTag = document.createElement('span');
    catTag.className = `tag tag-${it.category}`;
    catTag.textContent = it.category === 'game' ? '게임 아이템' : '코스튬/스킨';
    tags.appendChild(catTag);

    if (it.assetType) {
      const t = document.createElement('span');
      t.className = 'tag';
      t.textContent = it.assetType;
      tags.appendChild(t);
    }
    if (it.language && it.language !== 'unknown') {
      const t = document.createElement('span');
      t.className = `tag tag-lang tag-lang-${it.language}`;
      t.textContent = LANG_LABEL[it.language] || it.language;
      tags.appendChild(t);
    }
    if ((it.priceGrowthPctPerHour || 0) > 0) {
      const t = document.createElement('span');
      t.className = 'tag tag-price-growth';
      t.textContent = `↑ 가격 ${it.priceGrowthPctPerHour.toFixed(1)}%/시`;
      tags.appendChild(t);
    }
    const growth = Math.max(it.salesGrowthPerHour || 0, it.favGrowthPerHour || 0);
    if (growth > 0) {
      const t = document.createElement('span');
      t.className = 'tag tag-growth';
      const label = it.salesGrowthPerHour > 0 ? '판매' : '관심';
      t.textContent = `↑ ${label} ${fmtNum(Math.round(growth))}/시`;
      tags.appendChild(t);
    }

    const stats = node.querySelector('.stats');
    stats.innerHTML = `
      <span>가격 <b>R$ ${fmtNum(it.price)}</b></span>
      ${it.sales > 0 ? `<span>판매 <b>${fmtNum(it.sales)}</b></span>` : ''}
      <span>♥ <b>${fmtNum(it.favoriteCount)}</b></span>
      ${it.remaining != null ? `<span>잔여 <b>${fmtNum(it.remaining)}</b></span>` : ''}
      ${it.gameVisits ? `<span>게임 방문 <b>${fmtNum(it.gameVisits)}</b></span>` : ''}
      ${it.creatorName ? `<span>제작 <b>${it.creatorName}</b></span>` : ''}
    `;

    node.querySelector('.score-num').textContent = it.score.toFixed(1);

    const pop = Math.max(0, Math.min(100, it.popularity || 0));
    const fill = node.querySelector('.popularity-meter-fill');
    // 다음 페인트에 transition 적용되도록 약간 지연
    requestAnimationFrame(() => {
      fill.style.width = pop + '%';
    });
    node.querySelector('.popularity-meter-value').textContent = pop.toFixed(0);

    const primary = node.querySelector('.btn-primary');
    primary.href = it.url;
    primary.title = '로블록스에서 열기';

    const gameLink = node.querySelector('.game-link');
    if (it.gameUrl) {
      gameLink.href = it.gameUrl;
      gameLink.hidden = false;
      gameLink.title = it.gameName || '연관 게임 열기';
    }

    listEl.appendChild(node);
  }
}

async function load(force = false) {
  refreshBtn.disabled = true;
  refreshBtn.textContent = '⏳ 가져오는 중…';
  statusEl.textContent = '데이터 가져오는 중…';
  if (!lastItems.length) renderSkeleton();
  try {
    const res = await fetch(`/api/limited?limit=60${force ? '&force=1' : ''}`);
    const json = await res.json();
    if (!res.ok && !json.items) throw new Error(json.error || '요청 실패');

    lastItems = json.items || [];
    render(lastItems);
    statusEl.textContent = json.cached ? '캐시된 데이터' : `총 ${lastItems.length}개 아이템`;
    updatedEl.textContent = `· 업데이트 ${fmtTime(json.fetchedAt)}`;
    if (json.error) statusEl.textContent += ` (경고: ${json.error})`;
  } catch (e) {
    renderError(e.message);
    statusEl.textContent = '에러';
  } finally {
    refreshBtn.disabled = false;
    refreshBtn.textContent = '🔄 새로고침';
  }
}

refreshBtn.addEventListener('click', () => {
  load(true);
  scheduleNext();
});
filterEl.addEventListener('change', (e) => {
  currentFilter = e.target.value;
  savePrefs();
  if (lastItems.length) render(lastItems);
});
langFilterEl.addEventListener('change', (e) => {
  currentLangFilter = e.target.value;
  savePrefs();
  if (lastItems.length) render(lastItems);
});
hideNoPriceEl.addEventListener('change', (e) => {
  hideNoPrice = e.target.checked;
  savePrefs();
  if (lastItems.length) render(lastItems);
});
refreshIntervalEl.addEventListener('change', (e) => {
  refreshIntervalMs = parseInt(e.target.value, 10) || 0;
  savePrefs();
  scheduleNext();
});

// ── 지속 갱신 + 카운트다운 ───────────────────────────────────────
function scheduleNext() {
  if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
  if (refreshIntervalMs <= 0) {
    nextRefreshAt = 0;
    countdownEl.textContent = '⏸ 자동 갱신 꺼짐';
    countdownEl.classList.remove('refreshing');
    return;
  }
  nextRefreshAt = Date.now() + refreshIntervalMs;
  refreshTimer = setTimeout(async () => {
    countdownEl.classList.add('refreshing');
    await load(false);
    countdownEl.classList.remove('refreshing');
    scheduleNext();
  }, refreshIntervalMs);
}

function tickCountdown() {
  if (refreshIntervalMs <= 0 || !nextRefreshAt) return;
  const remaining = Math.max(0, Math.round((nextRefreshAt - Date.now()) / 1000));
  countdownEl.textContent = `⏱ 다음 갱신: ${remaining}초`;
}
countdownTimer = setInterval(tickCountdown, 1000);

// 최초 로드 + 자동 갱신 시작
loadPrefs();
load().then(() => scheduleNext());

// ────────────────────────────────────────────────────────────────
// 게임 검색 + 시세 보기
// ────────────────────────────────────────────────────────────────
const gameSearchForm = document.getElementById('game-search-form');
const gameSearchInput = document.getElementById('game-search-input');
const gameResultsEl = document.getElementById('game-results');
const gameItemsEl = document.getElementById('game-items');

gameSearchForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = gameSearchInput.value.trim();
  if (!q) return;
  await searchGames(q);
});

async function searchGames(q) {
  gameItemsEl.innerHTML = '';
  gameResultsEl.innerHTML = '<div class="empty">게임 검색 중…</div>';
  try {
    const res = await fetch(`/api/games/search?q=${encodeURIComponent(q)}`);
    const json = await res.json();
    if (!json.games || !json.games.length) {
      gameResultsEl.innerHTML = '<div class="empty">검색 결과가 없어요.</div>';
      return;
    }
    renderGameResults(json.games);
  } catch (e) {
    gameResultsEl.innerHTML = `<div class="error">검색 실패: ${e.message}</div>`;
  }
}

function renderGameResults(games) {
  const grid = document.createElement('div');
  grid.className = 'game-results-grid';
  for (const g of games) {
    const card = document.createElement('div');
    card.className = 'game-card';
    const supportBadge = g.support.type === 'inline'
      ? '<span class="support-badge support-inline">시세 인라인</span>'
      : g.support.type === 'external'
        ? '<span class="support-badge support-external">외부 시세</span>'
        : '<span class="support-badge support-none">시세 미지원</span>';
    card.innerHTML = `
      <img class="game-card-thumb" src="${g.thumbnail || ''}" alt="${escapeHtml(g.name)}" loading="lazy" />
      <div class="game-card-name">${escapeHtml(g.name)}</div>
      <div class="game-card-creator">${escapeHtml(g.creator || '')}</div>
      <div>${supportBadge}</div>
      <div class="game-card-actions"></div>
    `;
    const actions = card.querySelector('.game-card-actions');

    if (g.support.type === 'inline') {
      const btn = document.createElement('button');
      btn.className = 'btn btn-primary';
      btn.textContent = '시세 보기';
      btn.addEventListener('click', () => loadGameItems(g.support.slug, g.name));
      actions.appendChild(btn);
    } else if (g.support.type === 'external') {
      for (const s of g.support.sites) {
        const a = document.createElement('a');
        a.className = 'btn btn-primary';
        a.href = s.url;
        a.target = '_blank';
        a.rel = 'noopener';
        a.textContent = s.label;
        actions.appendChild(a);
      }
    }
    const goRoblox = document.createElement('a');
    goRoblox.className = 'btn btn-ghost';
    goRoblox.href = g.gameUrl;
    goRoblox.target = '_blank';
    goRoblox.rel = 'noopener';
    goRoblox.textContent = '게임으로';
    actions.appendChild(goRoblox);

    grid.appendChild(card);
  }
  gameResultsEl.innerHTML = '';
  gameResultsEl.appendChild(grid);
}

async function loadGameItems(slug, gameName) {
  gameItemsEl.innerHTML = `<div class="game-items-panel"><div class="empty">시세 가져오는 중…</div></div>`;
  try {
    const res = await fetch(`/api/games/${encodeURIComponent(slug)}/items?limit=80`);
    const json = await res.json();
    if (!json.items || !json.items.length) {
      gameItemsEl.innerHTML = `<div class="game-items-panel"><div class="empty">표시할 아이템이 없어요.</div></div>`;
      return;
    }
    renderGameItems(json.game?.name || gameName, json.game?.source, json.items);
  } catch (e) {
    gameItemsEl.innerHTML = `<div class="game-items-panel"><div class="error">로드 실패: ${e.message}</div></div>`;
  }
}

function renderGameItems(gameName, source, items) {
  const panel = document.createElement('div');
  panel.className = 'game-items-panel';
  panel.innerHTML = `
    <div class="game-items-panel-header">
      <h3>${escapeHtml(gameName)} 시세 <span style="color:var(--text-dim);font-weight:400;font-size:12px">· ${escapeHtml(source || '')}</span></h3>
      <button class="close-btn" type="button">닫기</button>
    </div>
    <div class="game-items-grid"></div>
  `;
  const grid = panel.querySelector('.game-items-grid');
  for (const it of items) {
    const card = document.createElement('div');
    card.className = 'game-item-card';
    card.innerHTML = `
      ${it.thumbnail ? `<img class="game-item-thumb" src="${it.thumbnail}" loading="lazy" alt="" />` : '<div class="game-item-thumb"></div>'}
      <div class="game-item-name">${escapeHtml(it.name)}</div>
      <div class="game-item-rarity">${escapeHtml([it.category, it.rarity].filter(Boolean).join(' · '))}</div>
      <div class="game-item-value">${fmtNum(it.value)} ${escapeHtml(it.valueLabel || '')}</div>
    `;
    grid.appendChild(card);
  }
  panel.querySelector('.close-btn').addEventListener('click', () => {
    gameItemsEl.innerHTML = '';
  });
  gameItemsEl.innerHTML = '';
  gameItemsEl.appendChild(panel);
  panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}
