import { netFetch } from "./net.mjs";
// ─────────────────────────────────────────────────────────────────────────────
// Per-protocol deep-link SOURCES. Some protocols key their URL off an internal
// pool/vault address DefiLlama doesn't give us — so at build time we fetch the
// protocol's own API and build a lookup (matched by underlying-token-address set)
// that deeplinks.mjs consults. Each source fails soft: on any error the protocol
// simply falls back to its site link. Verified against the live apps.
// ─────────────────────────────────────────────────────────────────────────────

// key = sorted, lowercased set of underlying token addresses (identifies a pool)
export const addrKey = (addrs) =>
  (addrs || []).map((a) => String(a).toLowerCase()).sort().join(",");

// ── Curve ────────────────────────────────────────────────────────────────────
// URL: https://curve.finance/dex/<chain>/pools/<poolAddress>  (verified live)
export const CURVE_CHAIN = {
  Ethereum: "ethereum", Arbitrum: "arbitrum", Base: "base",
  Optimism: "optimism", Polygon: "polygon",
};

async function curveSource(chains) {
  const map = new Map(); // `${slug}|${addrKey}` -> { slug, address, usd }
  for (const chain of chains) {
    const slug = CURVE_CHAIN[chain];
    if (!slug) continue;
    try {
      const j = await (await netFetch(`https://api.curve.finance/api/getPools/all/${slug}`)).json();
      for (const p of j?.data?.poolData || []) {
        const addrs = (p.coins || []).map((c) => c.address).filter(Boolean);
        if (!addrs.length || !p.address) continue;
        const k = `${slug}|${addrKey(addrs)}`;
        const prev = map.get(k);
        if (!prev || (p.usdTotal || 0) > prev.usd) map.set(k, { slug, address: p.address, usd: p.usdTotal || 0 });
      }
    } catch (e) {
      console.warn(`  curve source ${slug} failed:`, e.message);
    }
  }
  return map;
}

// ── Morpho (MetaMorpho V1 + V2 vaults) ───────────────────────────────────────
// DefiLlama lists MetaMorpho vaults as morpho-blue pools whose `symbol` is the
// vault share token (e.g. STEAKUSDC) — which our stable filter drops. We fetch the
// vault registry to (a) resolve each to its underlying asset so it can be tiered,
// and (b) build its exact URL app.morpho.org/<network>/vault/<address>.
// Curators reuse a V1 vault's name + symbol for its V2 successor (Kabu USDC), so a
// key can hold several vaults; intake picks the one whose TVL matches DefiLlama's.
export const MORPHO_NET = { 1: "ethereum", 8453: "base", 42161: "arbitrum", 10: "optimism", 137: "polygon" };
export const MORPHO_CHAINID = { Ethereum: 1, Base: 8453, Arbitrum: 42161, Optimism: 10, Polygon: 137 };

// Morpho's GraphQL API is removed on 2027-01-31 (#73), so the registry comes from its
// keyless REST API. The REST lists carry no USD figures: TVL = the vault's total_assets
// (from its /state) × the asset's DefiLlama price. A vault whose state or price is
// missing gets TVL 0, so intake's TVL guard drops its exact link rather than guessing.
const MORPHO_REST = "https://api.morpho.org";
const LLAMA_COINS = "https://coins.llama.fi/prices/current/";
const MORPHO_KINDS = [
  { list: "/v0/vaults-v1", state: (sel) => `/v0/vaults-v1/${sel}/state` },
  { list: "/v0/vaults-v2", state: (sel) => `/v1/vaults-v2/${sel}/state` }, // V2 state lives under v1
];
const lc = (a) => String(a).toLowerCase();

// Pure: REST vault rows + asset info + raw total_assets → the registry map.
//   assets: Map "chainId:assetAddr" → { symbol, decimals, price }
//   states: Map "chainId:vaultAddr" → total_assets (raw units, string)
export function morphoRegistryMap(vaults, assets, states) {
  // key: `${chainId}|${SYMBOL}|${assetAddr}` -> [{ address, assetSymbol, assetDecimals, name, network, tvl }]
  const map = new Map();
  for (const v of vaults) {
    const network = MORPHO_NET[v.chain_id];
    if (!network || !v.symbol || !v.asset_address || !v.vault_address) continue;
    const asset = assets.get(`${v.chain_id}:${lc(v.asset_address)}`);
    const raw = states.get(`${v.chain_id}:${lc(v.vault_address)}`);
    const tvl = asset && raw != null && Number.isFinite(asset.price) && Number.isFinite(asset.decimals)
      ? (Number(raw) / 10 ** asset.decimals) * asset.price : 0;
    const k = `${v.chain_id}|${v.symbol.toUpperCase()}|${lc(v.asset_address)}`;
    if (!map.has(k)) map.set(k, []);
    map.get(k).push({ address: v.vault_address, assetSymbol: asset?.symbol ?? null, assetDecimals: asset?.decimals ?? null, name: v.name, network, tvl: tvl || 0 });
  }
  return map;
}

async function getJson(path, net) {
  const url = path.startsWith("http") ? path : MORPHO_REST + path;
  const r = await netFetch(url, { headers: { accept: "application/json", "user-agent": "Mozilla/5.0" } }, net);
  if (!r.ok) throw new Error(`HTTP ${r.status} from ${new URL(url).host}`);
  return r.json();
}

// Run fn over items, at most `limit` at a time.
async function pool(items, limit, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const it = items[i++]; await fn(it); }
  }));
}

export async function morphoSource(net = {}) {
  const log = net.log || console;
  try {
    // 1. both vault lists, fully (all or nothing: a V1-only registry is what caused wrong links)
    const vaults = [];
    for (const kind of MORPHO_KINDS) {
      let cursor = null, pages = 0;
      do {
        const j = await getJson(`${kind.list}?limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, net);
        if (!Array.isArray(j?.data)) throw new Error(`${kind.list}: no data`);
        for (const v of j.data) if (MORPHO_NET[v.chain_id]) vaults.push({ ...v, kind });
        cursor = j.cursor;
      } while (cursor && ++pages < 50);
    }
    if (!vaults.length) throw new Error("no vaults listed");

    // 2. each vault's total assets (one failure only zeroes that vault's TVL)
    const states = new Map();
    let stateFails = 0;
    await pool(vaults, 8, async (v) => {
      try {
        const j = await getJson(v.kind.state(`${v.chain_id}:${v.vault_address}`), net);
        if (j?.data?.total_assets != null) states.set(`${v.chain_id}:${lc(v.vault_address)}`, j.data.total_assets);
      } catch { stateFails++; }
    });

    // 3. asset symbol, decimals and USD price from DefiLlama, in batches
    const ids = [...new Set(vaults.map((v) => `${MORPHO_NET[v.chain_id]}:${v.asset_address}`))];
    const assets = new Map();
    for (let i = 0; i < ids.length; i += 50) {
      try {
        const j = await getJson(LLAMA_COINS + ids.slice(i, i + 50).join(","), net);
        for (const [id, c] of Object.entries(j?.coins || {})) {
          const [net_, addr] = id.split(":");
          const chainId = Object.keys(MORPHO_NET).find((c2) => MORPHO_NET[c2] === net_);
          if (chainId) assets.set(`${chainId}:${lc(addr)}`, { symbol: c.symbol, decimals: c.decimals, price: c.price });
        }
      } catch (e) { log.warn("  morpho source: asset prices batch failed:", e.message); }
    }
    if (stateFails) log.warn(`  morpho source: ${stateFails} of ${vaults.length} vault states unreadable (TVL 0)`);
    return morphoRegistryMap(vaults, assets, states);
  } catch (e) {
    log.warn("  morpho source failed:", e.message);
    return new Map(); // all or nothing: a V1-only registry is what caused wrong links
  }
}

// Build all sources up front (in parallel where independent).
export async function buildSources(chains) {
  const [curve, morpho] = await Promise.all([curveSource(chains), morphoSource()]);
  console.log(`  deeplink sources: curve=${curve.size} pools, morpho=${morpho.size} vaults`);
  return { curve, morpho };
}
