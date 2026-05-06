// 지원 게임 레지스트리
// - hasInlineValues: true 면 우리 백엔드가 시세를 직접 가져옴
// - false 면 검색 결과에서 외부 시세 사이트로 바로가기만 노출
const petsim99 = require('./petsim99');

const adapters = [petsim99];

// universeId → adapter
const adapterByUniverse = new Map();
for (const a of adapters) {
  for (const uid of a.universeIds || []) adapterByUniverse.set(uid, a);
}
const adapterBySlug = new Map(adapters.map((a) => [a.slug, a]));

// 인라인 시세 미지원 게임의 외부 시세 사이트 안내 (검색 결과에서 바로가기)
// universeId 단위로 매칭 — 정확히 일치할 때만 외부 링크 노출
const externalValueSites = {
  994732206: { // Blox Fruits
    name: 'Blox Fruits',
    sites: [
      { label: 'Fruity Blox', url: 'https://fruityblox.com/values' },
      { label: 'Blox Fruits Fandom', url: 'https://blox-fruits.fandom.com/wiki/Trading' },
    ],
  },
  1451439645: { // King Legacy (한국에서 흔히 "킹피스")
    name: 'King Legacy',
    sites: [
      { label: 'King Legacy Fandom', url: 'https://king-legacy.fandom.com/wiki/Trading' },
      { label: 'King Legacy Trading Discord', url: 'https://discord.gg/kinglegacy' },
    ],
  },
  2644656496: { // Haze Piece
    name: 'Haze Piece',
    sites: [
      { label: 'Haze Piece Fandom', url: 'https://haze-piece.fandom.com/wiki/Trading' },
    ],
  },
  648454481: { // Grand Piece Online
    name: 'Grand Piece Online',
    sites: [
      { label: 'GPO Fandom', url: 'https://grand-piece-online.fandom.com/wiki/Trading' },
    ],
  },
  66654135: { // Murder Mystery 2
    name: 'Murder Mystery 2',
    sites: [
      { label: 'MM2 Values', url: 'https://www.mm2values.com/' },
      { label: 'Supreme Values', url: 'https://supremevalues.com/' },
    ],
  },
  383310974: { // Adopt Me
    name: 'Adopt Me',
    sites: [
      { label: 'Adopt Me Trading Values', url: 'https://www.adoptmetradingvalues.com/' },
    ],
  },
};

module.exports = {
  adapters,
  adapterByUniverse,
  adapterBySlug,
  externalValueSites,
};
