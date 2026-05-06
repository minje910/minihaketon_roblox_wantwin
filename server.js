const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

const CACHE_FILE = path.join(__dirname, 'cache.json');
const CACHE_TTL_MS = 5 * 60 * 1000;        // 카탈로그 응답 캐시 5분 (Roblox 429 완화)
const HISTORY_KEEP_MS = 24 * 60 * 60 * 1000; // 24시간치 판매 히스토리 보관
const PAGE_DELAY_MS = 800;                 // 페이지 사이 딜레이
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let cache = {
  items: null,
  fetchedAt: 0,
};
let history = loadHistory(); // { [assetId]: [{t, sales, price}, ...] }
let groupGameCache = new Map(); // groupId -> { universeId, visits, name, fetchedAt }
const GROUP_GAME_TTL_MS = 30 * 60 * 1000;

function loadHistory() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
      return raw.history || {};
    }
  } catch (e) {
    console.warn('history load failed:', e.message);
  }
  return {};
}

function saveHistory() {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify({ history }, null, 0));
  } catch (e) {
    console.warn('history save failed:', e.message);
  }
}

let xsrfToken = null;

// 429 백오프 + CSRF 자동 재시도 헬퍼.
// _retried: 0=초기, 1=CSRF 한번 시도함, 2~=429 백오프 횟수
async function rfetch(url, opts = {}, _retried = 0, _rateRetries = 0) {
  const headers = {
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': 'Mozilla/5.0 (limited-tracker)',
    ...(opts.headers || {}),
  };
  if (xsrfToken && (opts.method === 'POST' || opts.method === 'PUT' || opts.method === 'DELETE')) {
    headers['X-CSRF-TOKEN'] = xsrfToken;
  }
  const res = await fetch(url, { ...opts, headers });

  // CSRF: 첫 POST 응답이 403 + x-csrf-token 헤더면 토큰 갱신 후 재시도
  if (res.status === 403 && _retried === 0) {
    const newToken = res.headers.get('x-csrf-token');
    if (newToken) {
      xsrfToken = newToken;
      return rfetch(url, opts, 1, _rateRetries);
    }
  }

  // 429: Roblox 가 throttle 했을 때 점진 백오프(1.5s → 3s → 6s) 후 최대 3회 재시도
  if (res.status === 429 && _rateRetries < 3) {
    const wait = 1500 * Math.pow(2, _rateRetries);
    const retryAfter = parseInt(res.headers.get('retry-after') || '0', 10) * 1000;
    const delay = Math.max(wait, retryAfter);
    console.warn(`[rfetch] 429 received, backing off ${delay}ms (attempt ${_rateRetries + 1}/3) :: ${url}`);
    await sleep(delay);
    return rfetch(url, opts, _retried, _rateRetries + 1);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Roblox API ${res.status} ${url} :: ${text.slice(0, 200)}`);
  }
  return res.json();
}

// 1) 카탈로그에서 한정(Collectibles, Category=11) 목록을 가져옴
//    Roblox 가 Category 이름 기반 조회를 막아놔서 숫자 ID 로 호출. SortType=3 = 베스트셀링.
//    페이지 사이엔 딜레이를 주어 429 throttle 회피.
async function fetchLimitedList(limit = 60) {
  const base = `https://catalog.roblox.com/v1/search/items?Category=11&Limit=30&SortType=3`;
  const first = await rfetch(base);
  let data = first.data || [];
  let nextCursor = first.nextPageCursor;
  while (data.length < limit && nextCursor) {
    await sleep(PAGE_DELAY_MS);
    try {
      const more = await rfetch(`${base}&Cursor=${encodeURIComponent(nextCursor)}`);
      data = data.concat(more.data || []);
      nextCursor = more.nextPageCursor;
    } catch (e) {
      // 페이지 일부 실패해도 지금까지 모은 결과는 반환 (서비스 끊기지 않게)
      console.warn('[fetchLimitedList] paging stopped early:', e.message);
      break;
    }
  }
  return data.slice(0, limit);
}

// 2) 상세 정보를 가져옴 (이름, 가격, 판매수, 잔여 수량, 크리에이터 등)
async function fetchItemDetails(items) {
  const body = {
    items: items.map((it) => ({ itemType: it.itemType || 'Asset', id: it.id })),
  };
  const detail = await rfetch('https://catalog.roblox.com/v1/catalog/items/details', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  return detail.data || [];
}

// 3) 썸네일 일괄 조회
async function fetchThumbnails(assetIds) {
  if (!assetIds.length) return {};
  const url = `https://thumbnails.roblox.com/v1/assets?assetIds=${assetIds.join(',')}&size=420x420&format=Png&isCircular=false`;
  const json = await rfetch(url);
  const map = {};
  for (const t of json.data || []) {
    map[t.targetId] = t.imageUrl;
  }
  return map;
}

// 4) (선택) 그룹 → 대표 게임 정보 (게임 인기도 보정용)
async function fetchGroupTopGame(groupId) {
  if (!groupId) return null;
  const cached = groupGameCache.get(groupId);
  if (cached && Date.now() - cached.fetchedAt < GROUP_GAME_TTL_MS) return cached;
  try {
    const games = await rfetch(
      `https://games.roblox.com/v2/groups/${groupId}/games?accessFilter=Public&sortOrder=Desc&limit=10`
    );
    if (!games.data || !games.data.length) {
      const empty = { universeId: null, visits: 0, name: null, fetchedAt: Date.now() };
      groupGameCache.set(groupId, empty);
      return empty;
    }
    // 가장 방문수 많은 게임 선택
    const universeIds = games.data.map((g) => g.id).join(',');
    const detail = await rfetch(`https://games.roblox.com/v1/games?universeIds=${universeIds}`);
    let best = null;
    for (const u of detail.data || []) {
      if (!best || u.visits > best.visits) best = u;
    }
    const out = best
      ? { universeId: best.id, visits: best.visits, name: best.name, fetchedAt: Date.now() }
      : { universeId: null, visits: 0, name: null, fetchedAt: Date.now() };
    groupGameCache.set(groupId, out);
    return out;
  } catch (e) {
    const out = { universeId: null, visits: 0, name: null, fetchedAt: Date.now() };
    groupGameCache.set(groupId, out);
    return out;
  }
}

// Roblox assetType 숫자 → 이름 매핑 (필요한 것만)
const ASSET_TYPE_NAMES = {
  2: 'TShirt', 8: 'Hat', 11: 'Shirt', 12: 'Pants', 17: 'Head', 18: 'Face',
  19: 'Gear', 24: 'Animation', 27: 'Torso', 41: 'HairAccessory', 42: 'FaceAccessory',
  43: 'NeckAccessory', 44: 'ShoulderAccessory', 45: 'FrontAccessory',
  46: 'BackAccessory', 47: 'WaistAccessory', 61: 'EmoteAnimation',
  64: 'TShirtAccessory', 65: 'ShirtAccessory', 66: 'PantsAccessory',
  67: 'JacketAccessory', 68: 'SweaterAccessory', 69: 'ShortsAccessory',
  70: 'LeftShoeAccessory', 71: 'RightShoeAccessory', 72: 'DressSkirtAccessory',
};

const COSMETIC_TYPES = new Set([
  'Hat', 'HairAccessory', 'FaceAccessory', 'NeckAccessory', 'ShoulderAccessory',
  'FrontAccessory', 'BackAccessory', 'WaistAccessory', 'TShirt', 'Shirt', 'Pants',
  'Face', 'Bundle', 'Head', 'Torso', 'TShirtAccessory', 'ShirtAccessory',
  'PantsAccessory', 'JacketAccessory', 'SweaterAccessory', 'ShortsAccessory',
  'LeftShoeAccessory', 'RightShoeAccessory', 'DressSkirtAccessory',
]);
const GAME_ITEM_TYPES = new Set(['Gear', 'Animation', 'EmoteAnimation']);

function assetTypeName(at) {
  if (typeof at === 'string') return at;
  return ASSET_TYPE_NAMES[at] || 'Unknown';
}

function classify(detail) {
  const t = assetTypeName(detail.assetType);
  if (GAME_ITEM_TYPES.has(t)) return 'game';
  if (COSMETIC_TYPES.has(t)) return 'cosmetic';
  return 'cosmetic';
}

// 아이템 이름의 스크립트(문자 종류)를 분석해 언어 추정.
// 한 아이템에 여러 스크립트가 섞일 수 있어 카운트 기반으로 결정.
function detectLanguage(text) {
  if (!text) return 'unknown';
  const c = { ko: 0, ja: 0, zh: 0, en: 0, cyrillic: 0, arabic: 0, other: 0 };
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if ((code >= 0xAC00 && code <= 0xD7AF) || (code >= 0x3131 && code <= 0x318E)) c.ko++;
    else if ((code >= 0x3040 && code <= 0x309F) || (code >= 0x30A0 && code <= 0x30FF)) c.ja++;
    else if (code >= 0x4E00 && code <= 0x9FFF) c.zh++; // CJK 통합 한자 (일본어와 공유)
    else if ((code >= 0x41 && code <= 0x5A) || (code >= 0x61 && code <= 0x7A)) c.en++;
    else if (code >= 0x0400 && code <= 0x04FF) c.cyrillic++;
    else if (code >= 0x0600 && code <= 0x06FF) c.arabic++;
  }
  // 우선순위: 한글이 한 글자라도 있으면 ko, 가나가 있으면 ja, 그 외 한자만이면 zh
  if (c.ko > 0) return 'ko';
  if (c.ja > 0) return 'ja';
  if (c.zh > 0) return 'zh';
  if (c.cyrillic > 0) return 'ru';
  if (c.arabic > 0) return 'ar';
  if (c.en > 0) return 'en';
  return 'other';
}

function recordHistory(assetId, sales, favorites, price) {
  const now = Date.now();
  if (!history[assetId]) history[assetId] = [];
  const arr = history[assetId];
  const last = arr[arr.length - 1];
  if (!last || last.sales !== sales || last.favorites !== favorites || last.price !== price) {
    arr.push({ t: now, sales: sales || 0, favorites: favorites || 0, price: price || 0 });
  }
  while (arr.length > 1 && now - arr[0].t > HISTORY_KEEP_MS) arr.shift();
}

// 단위시간당 증가율
//  - sales / fav: 절대 증가량 (개/시)
//  - pricePct: 시작가 대비 가격 상승률 (%/시) — 하락은 0 으로 클립
function growthPerHour(assetId) {
  const arr = history[assetId];
  if (!arr || arr.length < 2) return { sales: 0, fav: 0, pricePct: 0, priceAbs: 0 };
  const first = arr[0];
  const last = arr[arr.length - 1];
  const dt = (last.t - first.t) / 1000 / 3600;
  if (dt <= 0) return { sales: 0, fav: 0, pricePct: 0, priceAbs: 0 };
  const p0 = first.price || 0;
  const p1 = last.price || 0;
  const priceAbs = (p1 - p0) / dt; // R$ per hour
  const pricePct = p0 > 0 ? ((p1 - p0) / p0) * 100 / dt : 0; // % per hour
  return {
    sales: Math.max(0, (last.sales - first.sales) / dt),
    fav: Math.max(0, ((last.favorites || 0) - (first.favorites || 0)) / dt),
    pricePct: Math.max(0, pricePct),
    priceAbs: Math.max(0, priceAbs),
  };
}

// 0~1 범위 정규화 (log 스케일)
function normLog(v, max) {
  if (v <= 0) return 0;
  if (max <= 1) return 0;
  return Math.log(1 + v) / Math.log(1 + max);
}

function buildScores(items) {
  const maxOriginalRank = items.length;
  const maxSales = Math.max(1, ...items.map((i) => i.sales || 0));
  const maxFavs = Math.max(1, ...items.map((i) => i.favoriteCount || 0));
  const maxPriceGrowth = Math.max(1, ...items.map((i) => i.priceGrowthPctPerHour || 0));
  const maxVisits = Math.max(1, ...items.map((i) => i.gameVisits || 0));
  const maxPrice = Math.max(1, ...items.map((i) => i.price || 0));

  for (const it of items) {
    const nBest = 1 - (it.originalRank - 1) / maxOriginalRank; // 베스트셀링 위치
    const nSales = normLog(it.sales || 0, maxSales);
    const nFavs = normLog(it.favoriteCount || 0, maxFavs);
    const nVisits = normLog(it.gameVisits || 0, maxVisits);
    const nPriceGrowth = normLog(it.priceGrowthPctPerHour || 0, maxPriceGrowth);
    const nPrice = normLog(it.price || 0, maxPrice);

    // ── 인기도(0~1) 합성 ────────────────────────────────────────────
    // 역대 판매량(누적 sales)을 가장 큰 단일 시그널로 두고 그 외 인기 신호와 결합.
    // 코스튬/스킨: 역대 판매량 0.50 + 즐겨찾기 0.30 + 베스트셀링 위치 0.20
    // 게임 아이템: 역대 판매량 0.45 + 게임 방문수 0.30 + 베스트셀링 위치 0.15 + 즐겨찾기 0.10
    const popularity =
      it.category === 'game'
        ? 0.45 * nSales + 0.30 * nVisits + 0.15 * nBest + 0.10 * nFavs
        : 0.50 * nSales + 0.30 * nFavs + 0.20 * nBest;

    // ── 종합 점수 ──────────────────────────────────────────────────
    //   인기도 0.55  +  역대 판매량 단독 보너스 0.10  +  가격 상승률 0.20  +  가격대 0.10  +  베스트셀링 0.05
    //   역대 판매량은 인기도 합성에도 들어가고 추가 보너스로도 한 번 더 반영 → 누적 판매가 강하게 작용.
    const score =
      0.55 * popularity +
      0.10 * nSales +
      0.20 * nPriceGrowth +
      0.10 * nPrice +
      0.05 * nBest;

    const breakdown = {
      인기도: +popularity.toFixed(3),
      가격상승률: +nPriceGrowth.toFixed(3),
      가격: +nPrice.toFixed(3),
      베스트셀링순위: +nBest.toFixed(3),
      _세부: it.category === 'game'
        ? {
            게임방문수: +nVisits.toFixed(3),
            판매량: +nSales.toFixed(3),
            즐겨찾기: +nFavs.toFixed(3),
          }
        : {
            즐겨찾기: +nFavs.toFixed(3),
            판매량: +nSales.toFixed(3),
          },
    };

    it.score = +(score * 100).toFixed(2);
    it.popularity = +(popularity * 100).toFixed(1);
    it.scoreBreakdown = breakdown;
  }
  items.sort((a, b) => b.score - a.score);
  items.forEach((it, i) => (it.rank = i + 1));
  return items;
}

async function buildDataset(limit = 60) {
  const list = await fetchLimitedList(limit);
  if (!list.length) return [];

  const details = await fetchItemDetails(list);
  const assetIds = details.map((d) => d.id).filter(Boolean);
  const thumbs = await fetchThumbnails(assetIds);

  // details 응답을 list 순서대로 정렬해서 originalRank 보존
  const detailsById = new Map(details.map((d) => [d.id, d]));
  const items = [];
  list.forEach((listItem, idx) => {
    const d = detailsById.get(listItem.id);
    if (!d) return;

    const total = d.totalQuantity || 0;
    const remaining = d.unitsAvailableForConsumption ?? 0;
    // 한정수량 아이템(totalQuantity > 0)은 sold 계산 가능; 무한재고 UGC 는 0
    const sales = total > 0 ? Math.max(0, total - remaining) : 0;
    const favoriteCount = d.favoriteCount || 0;
    const price = d.lowestPrice || d.price || 0;

    recordHistory(d.id, sales, favoriteCount, price);
    const g = growthPerHour(d.id);

    const item = {
      id: d.id,
      itemType: d.itemType || 'Asset',
      name: d.name,
      description: d.description,
      assetType: assetTypeName(d.assetType),
      creatorType: d.creatorType,
      creatorTargetId: d.creatorTargetId,
      creatorName: d.creatorName,
      price,
      sales,
      favoriteCount,
      totalQuantity: total || null,
      remaining: total > 0 ? remaining : null,
      lowestResalePrice: d.lowestResalePrice || 0,
      hasResellers: !!d.hasResellers,
      thumbnail: thumbs[d.id] || null,
      url:
        d.itemType === 'Bundle'
          ? `https://www.roblox.com/bundles/${d.id}`
          : `https://www.roblox.com/catalog/${d.id}`,
      category: classify(d),
      language: detectLanguage(d.name),
      originalRank: idx + 1,
      salesGrowthPerHour: g.sales,
      favGrowthPerHour: g.fav,
      priceGrowthPctPerHour: g.pricePct,
      priceGrowthAbsPerHour: g.priceAbs,
      gameVisits: 0,
      gameName: null,
      gameUrl: null,
    };
    items.push(item);
  });

  // 게임 카테고리에 한해 그룹 게임 정보 조회 — 직렬 처리로 동시 요청 줄여 429 회피
  const gameItems = items.filter(
    (it) => it.category === 'game' && it.creatorType === 'Group' && it.creatorTargetId
  );
  for (const it of gameItems) {
    try {
      const g = await fetchGroupTopGame(it.creatorTargetId);
      if (g) {
        it.gameVisits = g.visits || 0;
        it.gameName = g.name;
        if (g.universeId) it.gameUrl = `https://www.roblox.com/games/?Universe=${g.universeId}`;
      }
    } catch (e) {
      console.warn('[group game lookup] skip:', it.creatorTargetId, e.message);
    }
    await sleep(150); // 호출 간 짧은 텀
  }

  saveHistory();
  return buildScores(items);
}

// ──────────────────────────────────────────────────────────────────
// 게임 검색 + 시세 어댑터
// ──────────────────────────────────────────────────────────────────
const gameRegistry = require('./games/registry');

async function searchGames(keyword) {
  if (!keyword || !keyword.trim()) return [];
  const url = `https://apis.roblox.com/search-api/omni-search?searchQuery=${encodeURIComponent(
    keyword
  )}&sessionId=tracker&pageType=all`;
  const json = await rfetch(url);
  const results = [];
  for (const group of json.searchResults || []) {
    if (group.contentGroupType !== 'Game') continue;
    for (const c of group.contents || []) {
      if (!c.universeId) continue;
      results.push({
        universeId: c.universeId,
        rootPlaceId: c.rootPlaceId,
        name: c.name,
        description: c.description,
        creator: c.creatorName,
      });
    }
  }
  return results.slice(0, 30);
}

async function enrichGameThumbnails(games) {
  if (!games.length) return games;
  const ids = games.map((g) => g.universeId).join(',');
  try {
    const url = `https://thumbnails.roblox.com/v1/games/icons?universeIds=${ids}&size=150x150&format=Png&isCircular=false&returnPolicy=PlaceHolder`;
    const r = await rfetch(url);
    const map = {};
    for (const t of r.data || []) map[t.targetId] = t.imageUrl;
    for (const g of games) g.thumbnail = map[g.universeId] || null;
  } catch {}
  return games;
}

app.get('/api/games/search', async (req, res) => {
  try {
    const q = (req.query.q || '').trim();
    if (!q) return res.json({ games: [] });
    const games = await searchGames(q);
    await enrichGameThumbnails(games);
    // 어댑터 / 외부 시세 사이트 정보 부착
    for (const g of games) {
      const adapter = gameRegistry.adapterByUniverse.get(g.universeId);
      const ext = gameRegistry.externalValueSites[g.universeId];
      g.support = adapter
        ? { type: 'inline', slug: adapter.slug, source: adapter.source }
        : ext
          ? { type: 'external', sites: ext.sites }
          : { type: 'none' };
      g.gameUrl = `https://www.roblox.com/games/${g.rootPlaceId || ''}`;
    }
    res.json({ games });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/games/:slug/items', async (req, res) => {
  try {
    const adapter = gameRegistry.adapterBySlug.get(req.params.slug);
    if (!adapter) return res.status(404).json({ error: 'unsupported game' });
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
    let items = await adapter.fetchItems({ limit });
    if (adapter.enrichThumbnails) items = await adapter.enrichThumbnails(items);
    res.json({
      game: { slug: adapter.slug, name: adapter.name, source: adapter.source },
      items,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/limited', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 60, 120);
    const force = req.query.force === '1';
    if (!force && cache.items && Date.now() - cache.fetchedAt < CACHE_TTL_MS) {
      return res.json({ items: cache.items, fetchedAt: cache.fetchedAt, cached: true });
    }
    const items = await buildDataset(limit);
    cache = { items, fetchedAt: Date.now() };
    res.json({ items, fetchedAt: cache.fetchedAt, cached: false });
  } catch (e) {
    console.error('[/api/limited]', e.message);
    if (cache.items) {
      // 실패해도 마지막 캐시 (stale) 는 그대로 보여주기
      return res.status(200).json({
        items: cache.items,
        fetchedAt: cache.fetchedAt,
        cached: true,
        stale: true,
        error: e.message,
      });
    }
    // 콜드 스타트 + Roblox throttle: 빈 결과로 응답 (프론트엔드가 자동 재시도)
    const isRateLimit = /429|too many/i.test(e.message);
    res.status(isRateLimit ? 503 : 500).json({
      items: [],
      error: isRateLimit
        ? 'Roblox API 일시 throttle 중. 잠시 후 자동으로 다시 시도됩니다.'
        : e.message,
      retryAfter: isRateLimit ? 30 : 0,
    });
  }
});

app.use(express.static(path.join(__dirname, 'public')));

app.listen(PORT, () => {
  console.log(`Roblox limited tracker running at http://localhost:${PORT}`);
});
