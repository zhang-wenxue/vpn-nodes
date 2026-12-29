#!/usr/bin/env node
/**
 * 合并 GitHub Actions 各分片输出的候选队列。
 * 只写 data/remote-candidates.json 与 data/remote-stats.json，不覆盖正式订阅。
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const DATA_DIR = process.env.INPUT_DIR || path.join(ROOT, "data");
const MERGE_DIR = process.env.REMOTE_MERGE_DIR || path.join(ROOT, "remote-shards");
const QUEUE_LIMIT = Math.max(1, Number(process.env.REMOTE_QUEUE_LIMIT || 4000));

const log = (...args) => console.log("[merge]", ...args);
const nowISO = () => new Date().toISOString();
const keyOf = (c) => `${String(c.host || "").toLowerCase()}:${c.port}:${c.proto}`;

if (!fs.existsSync(MERGE_DIR)) {
  log("merge dir not found, skip:", MERGE_DIR);
  process.exit(0);
}

const files = fs.readdirSync(MERGE_DIR).filter((f) => f.endsWith(".json")).sort();
if (!files.length) {
  log("no shard json files, skip");
  process.exit(0);
}

const shardStats = [];
const byKey = new Map();
let totalCandidates = 0;

for (const file of files) {
  try {
    const payload = JSON.parse(fs.readFileSync(path.join(MERGE_DIR, file), "utf8").replace(/^\uFEFF/, ""));
    const list = Array.isArray(payload.candidates) ? payload.candidates : [];
    totalCandidates += list.length;
    shardStats.push({
      file,
      shard: payload.shard ?? null,
      totalShards: payload.totalShards ?? null,
      updatedAt: payload.updatedAt || null,
      stats: payload.stats || {},
      candidates: list.length
    });
    for (const c of list) {
      if (!c || !c.raw) continue;
      const k = keyOf(c);
      const prev = byKey.get(k);
      if (!prev || (Number(c.latencyMs) || 999999) < (Number(prev.latencyMs) || 999999)) {
        byKey.set(k, c);
      }
    }
  } catch (e) {
    log("bad artifact", file, String(e?.message || e));
  }
}

if (!byKey.size) {
  log(`0 candidates from ${files.length} shard files; keep existing queue unchanged`);
  process.exit(0);
}

const all = [...byKey.values()].sort((a, b) => {
  const al = Number(a.latencyMs) || 999999;
  const bl = Number(b.latencyMs) || 999999;
  if (al !== bl) return al - bl;
  return (b.trusted ? 1 : 0) - (a.trusted ? 1 : 0);
});
const queued = all.slice(0, QUEUE_LIMIT).map((c) => ({
  raw: c.raw,
  name: c.name || "",
  region: c.region || "",
  flag: c.flag || "",
  proto: c.proto || "",
  host: c.host || "",
  port: String(c.port || ""),
  source: c.source || "remote-candidates",
  trusted: !!c.trusted,
  repaired: !!c.repaired,
  insecure: false,
  latencyMs: c.latencyMs ?? null
}));

fs.mkdirSync(DATA_DIR, { recursive: true });
const queuePayload = {
  updatedAt: nowISO(),
  generatedBy: "merge_remote_candidates.mjs",
  stats: {
    shardFiles: files.length,
    candidatesTotal: totalCandidates,
    unique: byKey.size,
    queued: queued.length,
    queueLimit: QUEUE_LIMIT
  },
  candidates: queued
};
const statsPayload = {
  updatedAt: nowISO(),
  generatedBy: "merge_remote_candidates.mjs",
  queue: queuePayload.stats,
  shards: shardStats
};
fs.writeFileSync(path.join(DATA_DIR, "remote-candidates.json"), JSON.stringify(queuePayload, null, 2));
fs.writeFileSync(path.join(DATA_DIR, "remote-stats.json"), JSON.stringify(statsPayload, null, 2));
log(`merged ${files.length} shards: total=${totalCandidates}, unique=${byKey.size}, queued=${queued.length}`);
