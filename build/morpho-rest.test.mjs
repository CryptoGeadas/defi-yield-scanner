// Tests for the Morpho vault registry built from Morpho's REST API (#73).
// Run: node --test build/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { morphoRegistryMap, morphoSource } from "./deeplink-sources.mjs";
import { venueNotices } from "./notices.mjs";

const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const V1 = { chain_id: 1, vault_address: "0xV1", name: "Steakhouse USDC", symbol: "steakUSDC", asset_address: USDC };
const V2 = { chain_id: 1, vault_address: "0xV2", name: "Steakhouse USDC", symbol: "steakUSDC", asset_address: USDC };
const assets = new Map([[`1:${USDC.toLowerCase()}`, { symbol: "USDC", decimals: 6, price: 1 }]]);

test("REST vaults → the same map shape the GraphQL registry gave", () => {
  const states = new Map([["1:0xv1", "5000000000000"], ["1:0xv2", "1000000"]]);
  const map = morphoRegistryMap([V1, V2], assets, states);
  const k = `1|STEAKUSDC|${USDC.toLowerCase()}`;
  assert.deepEqual([...map.keys()], [k]);
  assert.deepEqual(map.get(k), [
    { address: "0xV1", assetSymbol: "USDC", assetDecimals: 6, name: "Steakhouse USDC", network: "ethereum", tvl: 5_000_000 },
    { address: "0xV2", assetSymbol: "USDC", assetDecimals: 6, name: "Steakhouse USDC", network: "ethereum", tvl: 1 },
  ], "V1 and V2 sharing name + symbol stay as two candidates; intake picks by TVL");
});

test("chains the Scanner does not cover, and vaults without symbol or asset, are skipped", () => {
  const map = morphoRegistryMap([
    { ...V1, chain_id: 999 },
    { ...V1, symbol: "" },
    { ...V1, asset_address: null },
  ], assets, new Map());
  assert.equal(map.size, 0);
});

test("a missing state or price gives TVL 0 (the TVL guard then drops the exact link), never a guess", () => {
  const noState = morphoRegistryMap([V1], assets, new Map());
  assert.equal([...noState.values()][0][0].tvl, 0);
  const noPrice = morphoRegistryMap([V1], new Map(), new Map([["1:0xv1", "5000000000000"]]));
  const v = [...noPrice.values()][0][0];
  assert.equal(v.tvl, 0);
  assert.equal(v.assetSymbol, null);
  assert.equal(v.assetDecimals, null);
});

// A fake fetch for morphoSource: answers by URL.
function fakeFetch(routes) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    for (const [re, body] of routes) if (re.test(url)) return typeof body === "function" ? body(url) : { ok: true, status: 200, json: async () => body };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { impl, calls };
}

test("morphoSource pages both lists, reads each vault's state and prices assets", async () => {
  const { impl, calls } = fakeFetch([
    [/v0\/vaults-v1\?.*cursor=c2/, { data: [{ ...V1, vault_address: "0xV1b", symbol: "bbUSDC" }], cursor: null }],
    [/v0\/vaults-v1\?/, { data: [V1], cursor: "c2" }],
    [/v0\/vaults-v2\?/, { data: [V2], cursor: null }],
    [/v0\/vaults-v1\/1:0xV1\/state/, { data: { total_assets: "2000000" } }],
    [/v0\/vaults-v1\/1:0xV1b\/state/, { data: { total_assets: "3000000" } }],
    [/v1\/vaults-v2\/1:0xV2\/state/, { data: { total_assets: "4000000" } }],
    [/coins\.llama\.fi/, { coins: { [`ethereum:${USDC}`]: { symbol: "USDC", decimals: 6, price: 1 } } }],
  ]);
  const map = await morphoSource({ fetchImpl: impl, log: { warn() {} }, sleep: async () => {} });
  assert.equal(map.size, 2);
  assert.deepEqual(map.get(`1|STEAKUSDC|${USDC.toLowerCase()}`).map((v) => v.tvl), [2, 4]);
  assert.deepEqual(map.get(`1|BBUSDC|${USDC.toLowerCase()}`).map((v) => v.tvl), [3]);
  assert.ok(!calls.some((u) => u.includes("blue-api.morpho.org")), "no GraphQL call");
});

test("morphoSource: a failed vault list → empty map (all or nothing)", async () => {
  const { impl } = fakeFetch([
    [/v0\/vaults-v1\?/, { data: [V1], cursor: null }],
    [/v0\/vaults-v2\?/, () => ({ ok: false, status: 500, json: async () => ({}) })],
  ]);
  const map = await morphoSource({ fetchImpl: impl, log: { warn() {} }, sleep: async () => {} });
  assert.equal(map.size, 0);
});

test("an empty Morpho registry → a page notice; a filled one or none passed → no notice", () => {
  const kamino = [{ address: "KV" }];
  assert.deepEqual(venueNotices({ kamino, morpho: new Map() }), [{ id: "morpho-unavailable", text: "Morpho vault data unavailable at this refresh — Morpho vaults hidden." }]);
  assert.deepEqual(venueNotices({ kamino, morpho: new Map([["k", []]]) }), []);
  assert.deepEqual(venueNotices({ kamino }), []);
});
