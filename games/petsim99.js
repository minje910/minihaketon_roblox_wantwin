// Pet Simulator 99 — biggames API 어댑터
// 인라인 RAP(Recent Average Price) + 메타데이터 조회 가능
const https = null; // we use global fetch

let cache = { items: null, fetchedAt: 0 };
const TTL_MS = 5 * 60 * 1000; // 5분

async function rget(url) {
  const res = await fetch(url, {
    headers: { 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0 (limited-tracker)' },
  });
  if (!res.ok) throw new Error(`biggames ${res.status} ${url}`);
  return res.json();
}

async function fetchItems({ limit = 100 } = {}) {
  if (cache.items && Date.now() - cache.fetchedAt < TTL_MS) {
    return cache.items.slice(0, limit);
  }

  // RAP(가치) + Pets 컬렉션(썸네일·희귀도) 병렬 조회
  const [rapRes, petsRes] = await Promise.all([
    rget('https://biggamesapi.io/api/rap'),
    rget('https://biggamesapi.io/api/collection/Pets'),
  ]);

  const meta = new Map();
  for (const p of petsRes.data || []) {
    const id = p.configName || p.configData?.name || p.configData?.id;
    if (id) meta.set(id, p.configData);
  }

  const items = (rapRes.data || [])
    .filter((x) => (x.value || 0) > 0)
    .sort((a, b) => (b.value || 0) - (a.value || 0))
    .map((x) => {
      const id = x.configData?.id || x.configName;
      const m = meta.get(id) || {};
      const thumb = m.thumbnail || m.goldenThumbnail || '';
      const assetMatch = thumb.match(/rbxassetid:\/\/(\d+)/);
      const assetId = assetMatch ? assetMatch[1] : null;
      return {
        id,
        name: id,
        category: x.category || 'Item',
        rarity: m.rarity?.DisplayName || null,
        rarityColor: m.rarity?.Color || null,
        value: x.value,
        valueLabel: 'RAP',
        thumbnailAssetId: assetId,
        thumbnail: assetId
          ? `https://thumbnails.roblox.com/v1/assets?assetIds=${assetId}&size=150x150&format=Png`
          : null,
      };
    });

  cache = { items, fetchedAt: Date.now() };
  return items.slice(0, limit);
}

// 썸네일은 별도 일괄 호출이 필요 (Roblox thumbnails API)
async function enrichThumbnails(items) {
  const ids = items.map((i) => i.thumbnailAssetId).filter(Boolean);
  if (!ids.length) return items;
  const chunks = [];
  for (let i = 0; i < ids.length; i += 50) chunks.push(ids.slice(i, i + 50));
  const map = {};
  for (const chunk of chunks) {
    try {
      const url = `https://thumbnails.roblox.com/v1/assets?assetIds=${chunk.join(',')}&size=150x150&format=Png&isCircular=false`;
      const r = await rget(url);
      for (const t of r.data || []) map[t.targetId] = t.imageUrl;
    } catch {}
  }
  for (const it of items) {
    if (it.thumbnailAssetId && map[it.thumbnailAssetId]) it.thumbnail = map[it.thumbnailAssetId];
    else it.thumbnail = null;
  }
  return items;
}

module.exports = {
  slug: 'petsim99',
  name: 'Pet Simulator 99',
  universeIds: [3317771874],
  source: 'biggamesapi.io',
  hasInlineValues: true,
  fetchItems,
  enrichThumbnails,
};
