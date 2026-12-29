#!/usr/bin/env node
/**
 * check_nodes.mjs
 *
 * 聚合 GitHub 免费节点源 → 解析/清洗 → 近大陆优先 → TCP 探测 → sing-box 真实代理测试 → 排序 → 输出 Top 10。
 *
 * 依赖：
 *   - Node 18+（内置 fetch / AbortController）
 *   - sing-box 可执行文件（环境变量 SING_BOX 指定，或 PATH 中）
 *
 * 用法：
 *   node scripts/check_nodes.mjs --limit 20              # 本机模式：验证并写正式订阅
 *   MODE=remote SHARD=0/8 node scripts/...               # GitHub 分片候选预筛（不写订阅）
 *   node scripts/check_nodes.mjs --limit 10 --no-speed
 *
 * 环境变量（可选）：
 *   MODE=local|remote       local 写正式订阅；remote 只输出分片候选文件
 *   SHARD=i/n               remote 分片序号/总分片数
 *   INPUT_DIR               输出目录（默认 ./data）
 *   CACHE_DIR               本机缓存目录（默认 ./cache）
 *   REMOTE_OUT_DIR          remote 分片输出目录（默认 ./remote-tmp）
 *   MAX_CANDIDATES          每轮轮选候选数（默认 4000）
 *   MAX_LINKS_PER_SOURCE    单个源最大保留链接数（默认 5000）
 *   TCP_CONCURRENCY         TCP 探测并发（默认 128）
 *   TCP_TIMEOUT_MS          TCP 超时（默认 1500）
 *   PROXY_TEST_CONCURRENCY  Clash API 并发（默认 48）
 *   PROXY_TEST_TIMEOUT_MS   代理测试超时（默认 5000）
 *   SLOWEST_ALLOWED_MS      超过此延迟视为不可用（默认 6000）
 *   STABILITY_PASSES        稳定性复测总轮数（默认 3）
 *   STABILITY_MIN_PASSES    至少通过轮数（默认 2）
 *   TIME_BUDGET_SECONDS     单轮扫描时间预算（默认 600）
 *   RECHECK_HOURS           已测失败节点冷却时间（默认 12）
 *   SKIP_SING_BOX=1         跳过代理测试，只做 TCP 探测
 *   ENABLE_SPEED=0          关闭测速
 *
 * 输出（local）：
 *   data/nodes.json / nodes.js / sub.txt / sub-base64.txt / source-stats.json / heartbeat.json
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { clashYamlToLinks } from "./clash_yaml.mjs";

const ROOT = process.cwd();
const DATA_DIR = process.env.INPUT_DIR || path.join(ROOT, "data");

const LIMIT = Number(getFlag("--limit", 20));
const NO_SPEED = process.argv.includes("--no-speed");
const ENABLE_SPEED = process.env.ENABLE_SPEED === "1" || !NO_SPEED;
const SKIP_SING_BOX = process.env.SKIP_SING_BOX === "1";

const MODE = String(process.env.MODE || getFlag("--mode", "local")).toLowerCase();
const IS_REMOTE = MODE === "remote";
const SHARD_RAW = String(process.env.SHARD || getFlag("--shard", "0/1"));
const [SHARD_INDEX, SHARD_TOTAL] = (() => {
  const parts = SHARD_RAW.split("/");
  const i = Number(parts[0] ?? 0);
  const t = Number(parts[1] ?? 1);
  if (!Number.isInteger(i) || !Number.isInteger(t) || t < 1 || i < 0 || i >= t) return [0, 1];
  return [i, t];
})();

const MAX_CANDIDATES = Number(process.env.MAX_CANDIDATES || 4000);
const MAX_LINKS_PER_SOURCE = Math.max(100, Number(process.env.MAX_LINKS_PER_SOURCE || 5000));
const TRUSTED_SHARE = Number(process.env.TRUSTED_SHARE || 0.35);
const UDP_SHARE = Number(process.env.UDP_SHARE || 0.1);
const FETCH_CONCURRENCY = Number(process.env.FETCH_CONCURRENCY || 6);
const TCP_CONCURRENCY = Number(process.env.TCP_CONCURRENCY || 128);
const TCP_TIMEOUT_MS = Number(process.env.TCP_TIMEOUT_MS || 1500);
const PROXY_TEST_CONCURRENCY = Number(process.env.PROXY_TEST_CONCURRENCY || 48);
const PROXY_TEST_TIMEOUT_MS = Number(process.env.PROXY_TEST_TIMEOUT_MS || 5000);
const SLOWEST_ALLOWED_MS = Number(process.env.SLOWEST_ALLOWED_MS || 6000);
const STABILITY_PASSES = Math.max(1, Number(process.env.STABILITY_PASSES || 3));
const STABILITY_MIN_PASSES = Math.min(
  STABILITY_PASSES,
  Math.max(1, Number(process.env.STABILITY_MIN_PASSES || 2))
);
const TIME_BUDGET_SECONDS = Math.max(60, Number(process.env.TIME_BUDGET_SECONDS || 600));
const RECHECK_HOURS = Math.max(1, Number(process.env.RECHECK_HOURS || 12));
const BATCH_SIZE = Math.max(20, Number(process.env.BATCH_SIZE || 400));
const REMOTE_TOP_PER_SHARD = Math.max(1, Number(process.env.REMOTE_TOP_PER_SHARD || 1000));
const SPEED_CONCURRENCY = Number(process.env.SPEED_CONCURRENCY || 4);
const SPEED_BYTES = Number(process.env.SPEED_BYTES || 512 * 1024);
const SPEED_TARGETS = Number(process.env.SPEED_TARGETS || 10);
const CACHE_DIR = process.env.CACHE_DIR || path.join(ROOT, "cache");
const REMOTE_OUT_DIR = process.env.REMOTE_OUT_DIR || path.join(ROOT, "remote-tmp");
const REMOTE_QUEUE_FILE = path.join(DATA_DIR, "remote-candidates.json");
const REMOTE_PROBE_URL = process.env.REMOTE_PROBE_URL || "http://cp.cloudflare.com/generate_204";

// 大陆可用的 GitHub 镜像（2026-12 实测；按优先级尝试）
const PREFIX_MIRRORS = [
  "https://gh-proxy.com/",
  "https://ghproxy.net/"
];
// raw.githubusercontent.com 专用：转 jsDelivr CDN（监控分支有缓存，放后面兜底）
const JSDELIVR_HOSTS = ["testingcf.jsdelivr.net", "gcore.jsdelivr.net", "cdn.jsdelivr.net"];

const SOURCES = [
  // ★ 精选/已验证源（优先进入候选池）
  { name: "Barabama/FreeNodes merged", url: "https://raw.githubusercontent.com/Barabama/FreeNodes/main/nodes/merged.txt", trusted: true },
  { name: "0xRadikal/verified", url: "https://raw.githubusercontent.com/0xRadikal/Free-v2ray-Configs/main/verified/configs.txt", trusted: true },
  { name: "0xRadikal/fast", url: "https://raw.githubusercontent.com/0xRadikal/Free-v2ray-Configs/main/fast/configs.txt", trusted: true },
  { name: "0xRadikal/top100", url: "https://raw.githubusercontent.com/0xRadikal/Free-v2ray-Configs/main/top100.txt", trusted: true },
  { name: "snakem982/proxypool", url: "https://raw.githubusercontent.com/snakem982/proxypool/main/source/v2ray-2.txt", trusted: true },
  { name: "morpheusadam/verified", url: "https://raw.githubusercontent.com/morpheusadam/v2ray-config/main/subs/bundles/verified.txt", trusted: true },
  { name: "morpheusadam/top", url: "https://raw.githubusercontent.com/morpheusadam/v2ray-config/main/subs/bundles/top.txt", trusted: true },
  { name: "LeilaoMi/verified-singbox", url: "https://raw.githubusercontent.com/LeilaoMi/AutoMergePublicNodes-Optimized/main/output/global.txt", trusted: true },
  { name: "Leechuihui/FreeHarbor", url: "https://raw.githubusercontent.com/Leechuihui/FreeHarbor/main/sub/verified.txt", trusted: true },
  { name: "such757/freeip", url: "https://raw.githubusercontent.com/such757/freeip/main/output/v2ray.txt", trusted: true },

  // GitHub（大陆/中文社区日更源）
  { name: "wzmwayne/proxy-node aio-all", url: "https://raw.githubusercontent.com/wzmwayne/proxy-node/main/output/aio-all/clash.yaml", format: "clash", trusted: true },
  { name: "share-daily/node", url: "https://raw.githubusercontent.com/share-daily/node/main/clash.yaml", format: "clash", trusted: true },
  { name: "lanzm/MetaFetch", url: "https://raw.githubusercontent.com/lanzm/MetaFetch/master/list.txt" },
  { name: "freenodess/freenodess", url: "https://raw.githubusercontent.com/freenodess/freenodess/main/nodes/v2ray-base64.txt" },
  { name: "chenzhihan/node-sub-zixf", url: "https://raw.githubusercontent.com/chenzhihan1751-cyber/node-sub-zixf/main/sub/v2ray.txt" },
  { name: "nodesradar/v2ray", url: "https://radarhub.top/v2ray.txt" },
  { name: "youfoundamin/V2rayCollector", url: "https://raw.githubusercontent.com/youfoundamin/V2rayCollector/main/mixed_iran.txt" },
  { name: "awesome-vpn", url: "https://raw.githubusercontent.com/awesome-vpn/awesome-vpn/master/all" },
  { name: "Pawdroid/Free-servers", url: "https://raw.githubusercontent.com/Pawdroid/Free-servers/main/sub" },
  { name: "aiboboxx/v2rayfree", url: "https://raw.githubusercontent.com/aiboboxx/v2rayfree/main/v2" },
  { name: "Au1rxx/free-vpn-subscriptions", url: "https://raw.githubusercontent.com/Au1rxx/free-vpn-subscriptions/main/output/v2ray-base64.txt" },
  { name: "nyeinkokoaung404/V2ray-Configs", url: "https://raw.githubusercontent.com/nyeinkokoaung404/V2ray-Configs/main/All_Configs_Sub.txt" },
  { name: "roosterkid/openproxylist", url: "https://raw.githubusercontent.com/roosterkid/openproxylist/main/V2RAY_RAW.txt" },
  { name: "mfuu/v2ray", url: "https://raw.githubusercontent.com/mfuu/v2ray/master/v2ray" },
  { name: "Epodonios/v2ray-configs", url: "https://raw.githubusercontent.com/Epodonios/v2ray-configs/main/All_Configs_Sub.txt" },
  { name: "MatinGhanbari/v2ray-configs", url: "https://raw.githubusercontent.com/MatinGhanbari/v2ray-configs/main/subscriptions/v2ray/all_sub.txt" },
  { name: "ermaozi/get_subscribe", url: "https://raw.githubusercontent.com/ermaozi/get_subscribe/main/subscribe/v2ray.txt" },
  { name: "peasoft/NoMoreWalls", url: "https://raw.githubusercontent.com/peasoft/NoMoreWalls/master/list.txt" },
  { name: "ripaojiedian/freenode", url: "https://raw.githubusercontent.com/ripaojiedian/freenode/main/sub" },
  { name: "free-nodes/v2rayfree", url: "https://raw.githubusercontent.com/free-nodes/v2rayfree/main/sub" },
  { name: "barry-far/V2ray-Config", url: "https://raw.githubusercontent.com/barry-far/V2ray-Config/main/All_Configs_Sub.txt" },

  // GitLab / 其他镜像（非 GitHub）- avencores/goida-vpn-configs（26 个订阅）
  { name: "gitlab/avencores-1", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/1.txt" },
  { name: "gitlab/avencores-2", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/2.txt" },
  { name: "gitlab/avencores-3", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/3.txt" },
  { name: "gitlab/avencores-4", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/4.txt" },
  { name: "gitlab/avencores-5", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/5.txt" },
  { name: "gitlab/avencores-6", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/6.txt" },
  { name: "gitlab/avencores-7", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/7.txt" },
  { name: "gitlab/avencores-8", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/8.txt" },
  { name: "gitlab/avencores-9", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/9.txt" },
  { name: "gitlab/avencores-10", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/10.txt" },
  { name: "gitlab/avencores-11", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/11.txt" },
  { name: "gitlab/avencores-12", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/12.txt" },
  { name: "gitlab/avencores-13", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/13.txt" },
  { name: "gitlab/avencores-14", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/14.txt" },
  { name: "gitlab/avencores-15", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/15.txt" },
  { name: "gitlab/avencores-16", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/16.txt" },
  { name: "gitlab/avencores-17", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/17.txt" },
  { name: "gitlab/avencores-18", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/18.txt" },
  { name: "gitlab/avencores-19", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/19.txt" },
  { name: "gitlab/avencores-20", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/20.txt" },
  { name: "gitlab/avencores-21", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/21.txt" },
  { name: "gitlab/avencores-22", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/22.txt" },
  { name: "gitlab/avencores-23", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/23.txt" },
  { name: "gitlab/avencores-24", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/24.txt" },
  { name: "gitlab/avencores-25", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/25.txt" },
  { name: "gitlab/avencores-26", url: "https://gitlab.com/avencores/goida-vpn-configs/-/raw/main/githubmirror/26.txt" },

  // GetFreeProxy (gfpcom) 协议分列表
  { name: "gfpcom/vless", url: "https://raw.githubusercontent.com/wiki/gfpcom/free-proxy-list/lists/vless.txt" },
  { name: "gfpcom/vmess", url: "https://raw.githubusercontent.com/wiki/gfpcom/free-proxy-list/lists/vmess.txt" },
  { name: "gfpcom/trojan", url: "https://raw.githubusercontent.com/wiki/gfpcom/free-proxy-list/lists/trojan.txt" },
  { name: "gfpcom/ss", url: "https://raw.githubusercontent.com/wiki/gfpcom/free-proxy-list/lists/ss.txt" },
  { name: "gfpcom/ssr", url: "https://raw.githubusercontent.com/wiki/gfpcom/free-proxy-list/lists/ssr.txt" },
  { name: "gfpcom/hy2", url: "https://raw.githubusercontent.com/wiki/gfpcom/free-proxy-list/lists/hy2.txt" },

  // 新增活跃源（2026-12 验证可用）
  { name: "barry-far/vless", url: "https://raw.githubusercontent.com/barry-far/V2ray-Config/main/Splitted-By-Protocol/vless.txt" },
  { name: "ALIILAPRO/v2rayNG-Config", url: "https://raw.githubusercontent.com/ALIILAPRO/v2rayNG-Config/main/sub.txt" },
  { name: "mahdibland/Eternity", url: "https://raw.githubusercontent.com/mahdibland/V2RayAggregator/master/Eternity.txt" },
  { name: "mahdibland/EternityAir", url: "https://raw.githubusercontent.com/mahdibland/V2RayAggregator/master/EternityAir.txt" },
  { name: "mahdibland/sub_merge", url: "https://raw.githubusercontent.com/mahdibland/V2RayAggregator/master/sub/sub_merge.txt" },
  { name: "MhdiTaheri/V2rayCollector", url: "https://raw.githubusercontent.com/MhdiTaheri/V2rayCollector/main/sub/mix" },
  { name: "Leon406/SubCrawler/v2", url: "https://raw.githubusercontent.com/Leon406/SubCrawler/master/sub/share/v2" },
  { name: "Leon406/SubCrawler/ss", url: "https://raw.githubusercontent.com/Leon406/SubCrawler/master/sub/share/ss" },
  { name: "sakha1370/OpenRay", url: "https://raw.githubusercontent.com/sakha1370/OpenRay/main/output/all_valid_proxies.txt" },
  { name: "Alirewa/V2ray-Configs", url: "https://raw.githubusercontent.com/Alirewa/V2ray-Configs/main/config.txt" },
  { name: "SoliSpirit/SolVPN", url: "https://raw.githubusercontent.com/SoliSpirit/SolVPN/main/all_configs.txt" },
  { name: "igareck/BLACK_SS", url: "https://raw.githubusercontent.com/igareck/vpn-configs-for-russia/main/BLACK_SS+All_RUS.txt", trusted: true },
  { name: "igareck/WHITE", url: "https://raw.githubusercontent.com/igareck/vpn-configs-for-russia/main/WHITE-CIDR-RU-all.txt" },
  { name: "wuqb2i4f/xray-config-toolkit", url: "https://raw.githubusercontent.com/wuqb2i4f/xray-config-toolkit/main/output/base64/mix-uri" },
  { name: "acymz/AutoVPN", url: "https://raw.githubusercontent.com/acymz/AutoVPN/main/data/V2.txt" },
  { name: "miladtahanian/V2RayCFGDumper", url: "https://raw.githubusercontent.com/miladtahanian/V2RayCFGDumper/main/sub.txt" },
  { name: "CidVpn/cid-vpn-config", url: "https://raw.githubusercontent.com/CidVpn/cid-vpn-config/main/general.txt" },

  // 第二批新增源（2026-12 实测通过镜像可抓取）
  { name: "freefq/free", url: "https://raw.githubusercontent.com/freefq/free/master/v2" },
  { name: "ermaozi/clash", url: "https://raw.githubusercontent.com/ermaozi/get_subscribe/main/subscribe/clash.yml", format: "clash", trusted: true },
  { name: "ripaojiedian/clash", url: "https://raw.githubusercontent.com/ripaojiedian/freenode/main/clash", format: "clash" },
  { name: "anaer/Sub clash", url: "https://raw.githubusercontent.com/anaer/Sub/main/clash.yaml", format: "clash", trusted: true },
  { name: "zhangkaiitugithub/speednodes", url: "https://raw.githubusercontent.com/zhangkaiitugithub/passcro/main/speednodes.yaml", format: "clash" },
  { name: "ts-sf/fly clash", url: "https://raw.githubusercontent.com/ts-sf/fly/main/clash", format: "clash" },
  { name: "barry-far/vmess", url: "https://raw.githubusercontent.com/barry-far/V2ray-Config/main/Splitted-By-Protocol/vmess.txt" },
  { name: "barry-far/trojan", url: "https://raw.githubusercontent.com/barry-far/V2ray-Config/main/Splitted-By-Protocol/trojan.txt" },
  { name: "ALIILAPRO/server", url: "https://raw.githubusercontent.com/ALIILAPRO/v2rayNG-Config/main/server.txt" },
  { name: "peasoft/NoMoreWalls clash", url: "https://raw.githubusercontent.com/peasoft/NoMoreWalls/master/list.yml", format: "clash" },
  { name: "mahdibland/Eternity clash", url: "https://raw.githubusercontent.com/mahdibland/V2RayAggregator/master/Eternity.yml", format: "clash" },
  { name: "w1770946466/Auto_proxy", url: "https://raw.githubusercontent.com/w1770946466/Auto_proxy/main/Long_term_subscription_num" },

  // NodeToolbox（页面每天更新，订阅链接按日期变化；这里保留首页入口供手动补充）
  // VLESS.app（页面聚合订阅，暂无固定 raw 订阅 URL；保留手动导入）
];

const PROTOCOLS = ["vmess", "vless", "trojan", "ss", "ssr", "hysteria2", "hy2", "tuic", "wireguard", "anytls"];

const REGION_PRIORITY = {
  CN: 0, MO: 1, HK: 2, TW: 3,
  JP: 4, KR: 5, SG: 6, MY: 7, TH: 8, VN: 9, ID: 10, PH: 11, BN: 12, KH: 13, LA: 14, MM: 15,
  AU: 20, NZ: 21,
  US: 30, CA: 31,
  GB: 40, DE: 41, FR: 42, NL: 43, SE: 44, RU: 45, TR: 46, IN: 47
};

const PREFERRED_REGIONS = new Set(["HK", "MO", "TW", "JP", "KR", "SG", "MY", "TH", "VN", "ID", "PH", "CN"]);

const FLAG_TRY = {
  HK: "🇭🇰", MO: "🇲🇴", TW: "🇹🇼", JP: "🇯🇵", KR: "🇰🇷", SG: "🇸🇬", MY: "🇲🇾",
  TH: "🇹🇭", VN: "🇻🇳", ID: "🇮🇩", PH: "🇵🇭", CN: "🇨🇳", US: "🇺🇸", CA: "🇨🇦",
  GB: "🇬🇧", DE: "🇩🇪", FR: "🇫🇷", NL: "🇳🇱", SE: "🇸🇪", RU: "🇷🇺", TR: "🇹🇷",
  IN: "🇮🇳", AU: "🇦🇺", NZ: "🇳🇿"
};

/* ---------------- 基础工具 ---------------- */

function getFlag(name, def) {
  const i = process.argv.indexOf(name);
  if (i === -1) return def;
  const v = process.argv[i + 1];
  return v === undefined ? def : v;
}

function log(...args) {
  console.log(`[check] ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}`);
}

const nowISO = () => new Date().toISOString();

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return fallback;
  }
}

function writeJsonFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

const endpointKey = (n) => `${String(n.host).toLowerCase()}:${n.port}`;
const nodeKey = (n) => `${String(n.host).toLowerCase()}:${n.port}:${n.proto}`;

function medianMs(values) {
  const arr = values.filter((v) => typeof v === "number" && v > 0).sort((a, b) => a - b);
  if (!arr.length) return 0;
  return Math.round(arr[Math.floor(arr.length / 2)]);
}

const safeDecode = (s) => {
  try { return decodeURIComponent(s); } catch { return s; }
};

const decodeFragment = (s) => safeDecode(s);

function cleanName(raw) {
  if (!raw) return "";
  let s = decodeFragment(raw);
  s = s.replace(/[|｜]\s*[^|｜]*$/, "");
  s = s.replace(/\s+/g, " ").trim();
  s = s.replace(/^[\s\-—–:：]+/, "").replace(/[\s\-—–]+$/, "");
  return s;
}

function flagFor(code) {
  if (!code || code.length !== 2) return "🌍";
  return Array.from(code).map((c) => String.fromCodePoint(0x1F1E6 + (c.charCodeAt(0) - 65))).join("");
}

const NAME_TO_REGION = {
  "中国香港": "HK", "香港": "HK", "中国澳门": "MO", "澳门": "MO", "中国台湾": "TW", "台湾": "TW",
  "日本": "JP", "韩国": "KR", "新加坡": "SG", "马来西亚": "MY", "泰国": "TH", "越南": "VN",
  "印度尼西亚": "ID", "菲律宾": "PH", "美国": "US", "加拿大": "CA", "英国": "GB", "德国": "DE",
  "法国": "FR", "荷兰": "NL", "瑞典": "SE", "俄罗斯": "RU", "土耳其": "TR", "印度": "IN",
  "澳大利亚": "AU", "新西兰": "NZ"
};

function parseRegion(name) {
  let code = "";

  const ris = name.match(/[\u{1F1E6}-\u{1F1FF}]{2}/u);
  if (ris) {
    const chars = Array.from(ris[0]);
    if (chars.length === 2) {
      code = chars.map((c) => String.fromCharCode(c.codePointAt(0) - 0x1F1E6 + 65)).join("");
    }
  }
  if (!code) {
    const br = name.match(/\[([A-Z]{2,3})\]/);
    if (br) code = br[1];
  }
  if (!code) {
    for (const [k, v] of Object.entries(NAME_TO_REGION)) {
      if (name.includes(k)) { code = v; break; }
    }
  }
  if (!code) {
    const m = name.match(/\b(HK|MO|TW|JP|KR|SG|MY|TH|VN|ID|PH|US|CA|GB|DE|FR|NL|SE|RU|TR|IN|AU|NZ)\b/i);
    if (m) code = m[1].toUpperCase();
  }
  if (code === "UK") code = "GB";
  if (!/^[A-Z]{2,3}$/.test(code)) code = "";
  const pri = code ? (REGION_PRIORITY[code] ?? 99) : 99;
  return { code, pri, flag: FLAG_TRY[code] || flagFor(code) || "🌍" };
}

function splitHostPort(s) {
  s = String(s || "").trim();
  if (!s) return null;
  if (s.startsWith("[")) {
    const end = s.indexOf("]");
    if (end === -1) return null;
    const host = s.slice(1, end);
    const rest = s.slice(end + 1);
    if (!rest.startsWith(":")) return null;
    return { host, port: rest.slice(1) };
  }
  const idx = s.lastIndexOf(":");
  if (idx === -1) return null;
  const host = s.slice(0, idx);
  const port = s.slice(idx + 1);
  if (!host || !/^\d{1,5}$/.test(port)) return null;
  const n = parseInt(port, 10);
  if (n < 1 || n > 65535) return null;
  return { host, port: String(n) };
}

function tryDecodeBase64Text(s) {
  if (!s) return "";
  let t = String(s).replace(/\s+/g, "").replace(/^data:[^,]*,/, "");
  t = t.replace(/-/g, "+").replace(/_/g, "/");
  const mod = t.length % 4;
  if (mod === 2) t += "==";
  else if (mod === 3) t += "=";
  else if (mod === 1) return "";
  if (!/^[A-Za-z0-9+/=]+$/.test(t)) return "";
  try {
    return Buffer.from(t, "base64").toString("utf8");
  } catch {
    return "";
  }
}

function isSupported(line) {
  return PROTOCOLS.some((p) => line.startsWith(p + "://"));
}

/* ---------------- 抓取 ---------------- */

async function fetchWithTimeout(url, ms) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    const res = await fetch(url, { signal: ac.signal, credentials: "omit", cache: "no-store", redirect: "follow" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

function buildMirrorUrls(rawUrl) {
  const urls = [];
  for (const prefix of PREFIX_MIRRORS) urls.push(prefix + rawUrl.replace(/^https?:\/\//, ""));
  const m = rawUrl.match(/^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/(?!wiki\/)([^/]+)\/(.+)$/);
  if (m) {
    for (const host of JSDELIVR_HOSTS) urls.push(`https://${host}/gh/${m[1]}/${m[2]}@${m[3]}/${m[4]}`);
  }
  urls.push(rawUrl);
  return urls;
}

async function fetchSource(src) {
  let lastErr = "unknown";
  for (const url of buildMirrorUrls(src.url)) {
    try {
      const text = await fetchWithTimeout(url, 12000);
      return { ok: true, text, url };
    } catch (e) {
      lastErr = e.message || String(e);
    }
  }
  return { ok: false, error: lastErr };
}

function extractLinks(text) {
  const out = [];
  const seen = new Set();
  const push = (s) => {
    const re = /((?:vmess|vless|trojan|ssr|ss|hysteria2|hy2|tuic|wireguard|anytls):\/\/[^\s"'<>`)\]\}]+)/g;
    let m;
    while ((m = re.exec(s)) !== null) {
      const link = m[1].replace(/[;,。，]+$/, "").trim();
      if (!isSupported(link)) continue;
      const key = link.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(link);
    }
  };

  push(text);

  if (out.length === 0) {
    const whole = tryDecodeBase64Text(text);
    if (whole && whole !== text) push(whole);
  }
  if (out.length === 0) {
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.length < 16) continue;
      if (isSupported(t)) { push(t); continue; }
      const dec = tryDecodeBase64Text(t);
      if (dec && dec.includes("://")) push(dec);
    }
  }
  return out;
}

/* ---------------- 解析 ---------------- */

function decodeVmess(b64) {
  try {
    const json = Buffer.from(b64, "base64").toString("utf8");
    const obj = JSON.parse(json);
    if (!obj || typeof obj !== "object") return null;
    if (!obj.add && !obj.address) return null;
    if (!obj.port && !obj.p) return null;
    return obj;
  } catch {
    return null;
  }
}

function parseQuery(query) {
  const out = {};
  if (!query) return out;
  for (const part of query.split("&")) {
    if (!part) continue;
    const i = part.indexOf("=");
    const k = i === -1 ? part : part.slice(0, i);
    const v = i === -1 ? "" : part.slice(i + 1);
    out[k] = safeDecode(v);
  }
  return out;
}

function makeNode(proto, host, port, raw, name, insecure, sourceName) {
  const label = name || `${host}:${port}`;
  const region = parseRegion(label);
  return {
    proto,
    host,
    port: String(port),
    raw,
    name: label || `${proto} ${host}:${port}`,
    insecure: !!insecure,
    source: sourceName,
    region: region.code,
    pri: region.pri,
    flag: region.flag
  };
}

function parseNode(raw, sourceName) {
  if (typeof raw !== "string") return null;
  const original = raw.trim();
  if (original.length > 8000) return null;

  const scheme = original.split("://")[0].toLowerCase();
  if (!PROTOCOLS.includes(scheme)) return null;

  let host = "", port = "", user = "", name = "", insecure = false;
  let rest = original;

  const hashIdx = rest.indexOf("#");
  if (hashIdx !== -1) {
    name = cleanName(rest.slice(hashIdx + 1));
    rest = rest.slice(0, hashIdx);
  }

  const qIdx = rest.indexOf("?");
  const query = qIdx !== -1 ? rest.slice(qIdx + 1) : "";
  const body = qIdx !== -1 ? rest.slice(0, qIdx) : rest;

  if (/[?&](allowInsecure|insecure|skip[-_]?cert[-_]?verify|allow_insecure|verify_cert)=(1|true)/i.test("?" + query)) insecure = true;
  if (/["']?(?:allowInsecure|insecure|skip[-_]?cert[-_]?verify|allow_insecure)["']?\s*[:=]\s*["']?(?:1|true)["']?/i.test(original)) insecure = true;

  if (scheme === "vmess") {
    const b64 = body.replace(/^vmess:\/\//, "").replace(/\s+/g, "");
    const d = decodeVmess(b64);
    if (!d) return null;
    host = String(d.add || d.address || "").trim();
    port = String(d.port || d.p || "").trim();
    user = String(d.id || "");
    name = name || cleanName(d.ps || d.remarks || "");
    if (d.allowInsecure === 1 || d.allowInsecure === "1" || d.skip_cert_verify === true) insecure = true;
    if (!host || !port || !/^\d{1,5}$/.test(port)) return null;
    return makeNode("vmess", host, port, original, name, insecure, sourceName);
  }

  if (scheme === "ss" || scheme === "ssr") {
    const at = body.lastIndexOf("@");
    if (at === -1) {
      const dec = tryDecodeBase64Text(body.replace(/^ssr?:\/\//, ""));
      if (dec && dec.includes("@")) {
        const atb = dec.lastIndexOf("@");
        const hp = splitHostPort(dec.slice(atb + 1).split(/[?#]/)[0]);
        if (!hp) return null;
        return makeNode(scheme, hp.host, hp.port, original, name, insecure, sourceName);
      }
      return null;
    }
    user = body.slice(body.indexOf("://") + 3, at);
    const hp = splitHostPort(body.slice(at + 1));
    if (!hp) return null;
    if (!user) return null;
    return makeNode(scheme, hp.host, hp.port, original, name, insecure, sourceName);
  }

  const at2 = body.lastIndexOf("@");
  if (at2 === -1) return null;
  user = body.slice(body.indexOf("://") + 3, at2);
  const hp2 = splitHostPort(body.slice(at2 + 1));
  if (!hp2) return null;
  host = hp2.host;
  port = hp2.port;
  if (!user || user.length > 2000) return null;
  if (!/^[a-zA-Z0-9.\-_:]+$/.test(host)) return null;
  return makeNode(scheme, host, port, original, name, insecure, sourceName);
}

/* ---------------- 清洗 ---------------- */

function isPrivateHost(host) {
  const h = String(host || "").toLowerCase();
  if (h === "localhost" || h === "::1" || h.startsWith("[::1]") || h.startsWith("[fc") || h.startsWith("[fd")) return true;
  if (/^127\./.test(h)) return true;
  if (/^10\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(h)) return true;
  if (/^0\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)) return true;
  return false;
}

const UNSAFE_SS_METHODS = new Set([
  "none", "plain", "dummy", "rc4", "rc4-md5", "table",
  "des-cfb", "bf-cfb", "aes-128-cfb", "aes-192-cfb", "aes-256-cfb",
  "chacha20", "salsa20"
]);

function isInsecureKey(key) {
  const k = String(key || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  return k.includes("insecure") || k.includes("skipcert") || k === "verifycert";
}

// 从 URI 查询串中移除 allowInsecure / skip-cert-verify 等关闭证书校验的参数
function stripInsecureFromUri(raw) {
  const hashIdx = raw.indexOf("#");
  const frag = hashIdx === -1 ? "" : raw.slice(hashIdx);
  const pre = hashIdx === -1 ? raw : raw.slice(0, hashIdx);
  const qIdx = pre.indexOf("?");
  if (qIdx === -1) return { raw, changed: false };
  const head = pre.slice(0, qIdx);
  const kept = [];
  let changed = false;
  for (const part of pre.slice(qIdx + 1).split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const key = eq === -1 ? part : part.slice(0, eq);
    if (isInsecureKey(safeDecode(key))) {
      changed = true;
      continue;
    }
    kept.push(part);
  }
  if (!changed) return { raw, changed: false };
  return { raw: head + (kept.length ? "?" + kept.join("&") : "") + frag, changed: true };
}

// vmess:// 的负载是 base64 JSON，需要解码后移除不安全字段再重新编码，保留 # 名称
function stripInsecureFromVmess(raw) {
  const hashIdx = raw.indexOf("#");
  const suffix = hashIdx === -1 ? "" : raw.slice(hashIdx);
  const pre = hashIdx === -1 ? raw : raw.slice(0, hashIdx);
  const b64 = pre.replace(/^vmess:\/\//i, "").split("?")[0].replace(/\s+/g, "");
  const d = decodeVmess(b64);
  if (!d) return { raw, changed: false };
  let changed = false;
  for (const k of Object.keys(d)) {
    if (isInsecureKey(k)) {
      delete d[k];
      changed = true;
    }
  }
  if (!changed) return { raw, changed: false };
  return {
    raw: "vmess://" + Buffer.from(JSON.stringify(d), "utf8").toString("base64") + suffix,
    changed: true
  };
}

function isValidNodeShape(n) {
  if (!n.host || !n.port || !n.raw) return false;
  if (isPrivateHost(n.host)) return false;
  const p = parseInt(n.port, 10);
  if (!p || p < 1 || p > 65535) return false;
  if (!/^[a-zA-Z0-9.\-_:]+$/.test(n.host)) return false;
  if (/^(example\.com|test\.com)$/i.test(n.host)) return false;
  return true;
}

// 可修复的安全处理：
// 1) 移除 allowInsecure / skip-cert-verify 等关闭 TLS 校验的参数，强制开启证书校验
// 2) 对无法自动修复的弱加密/非法配置做隔离剔除，并记录原因
function repairNodeSecurity(n) {
  if (!n || typeof n.raw !== "string") return { node: null, reason: "invalid" };
  if (!isValidNodeShape(n)) return { node: null, reason: "invalid-address" };
  const scheme = String(n.raw).split("://")[0].toLowerCase();
  let raw = n.raw;
  const reasons = [];

  if (scheme === "vmess") {
    const r = stripInsecureFromVmess(raw);
    if (r.changed) {
      raw = r.raw;
      reasons.push("tls-verify-disabled");
    }
  } else if (raw.includes("?")) {
    const r = stripInsecureFromUri(raw);
    if (r.changed) {
      raw = r.raw;
      reasons.push("tls-verify-disabled");
    }
  }

  if (scheme === "ss") {
    const cfg = nodeToSingBox({ ...n, raw });
    const method = String(cfg?.method || "").toLowerCase();
    if (!method || UNSAFE_SS_METHODS.has(method)) {
      return { node: null, reason: "weak-shadowsocks-encryption" };
    }
  }

  const pn = parseNode(raw, n.source || "unknown");
  if (!pn) return { node: null, reason: "parse-failed" };
  if (pn.insecure) return { node: null, reason: "unrepairable-insecure" };
  if (!isValidNodeShape(pn)) return { node: null, reason: "invalid-address" };

  const repaired = reasons.length > 0 || !!n.insecure;
  const out = {
    ...n,
    ...pn,
    insecure: false,
    repaired,
    repairedReasons: reasons.length ? reasons : (n.insecure ? ["tls-verify-disabled"] : [])
  };
  return { node: out, reason: null };
}

function sanitizeNodes(nodes) {
  const stats = { checked: nodes.length, repaired: 0, dropped: 0, dropReasons: {} };
  const out = [];
  for (const n of nodes) {
    const r = repairNodeSecurity(n);
    if (!r.node) {
      stats.dropped++;
      const key = r.reason || "invalid";
      stats.dropReasons[key] = (stats.dropReasons[key] || 0) + 1;
      continue;
    }
    if (r.node.repaired) stats.repaired++;
    out.push(r.node);
  }
  return { nodes: out, stats };
}

function securityFilter(nodes) {
  return sanitizeNodes(nodes).nodes;
}

function dedupe(nodes) {
  const seen = new Set();
  const out = [];
  for (const n of nodes) {
    const key = `${n.host.toLowerCase()}:${n.port}:${n.proto}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(n);
  }
  return out;
}

/* ---------------- TCP 探测 ---------------- */

function tcpProbe(host, port, timeoutMs) {
  return new Promise((resolve) => {
    let net;
    try { net = require("net"); } catch { resolve(false); return; }
    const socket = net.createConnection({ host, port: Number(port), timeout: timeoutMs });
    let done = false;
    // 额外总超时，防止 DNS 解析卡住不走 socket timeout
    const timer = setTimeout(() => finish(false), timeoutMs);
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch {}
      resolve(ok);
    };
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

// ESM 下加载 net
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

async function mapConcurrent(items, limit, fn) {
  const out = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (true) {
      const i = idx++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  }
  const n = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: n }, worker));
  return out;
}

/* ---------------- sing-box ---------------- */

function resolveSingBoxPath() {
  const env = process.env.SING_BOX;
  if (env && fs.existsSync(env)) return env;

  const names = process.platform === "win32"
    ? ["sing-box.exe", "sing-box"]
    : ["sing-box", "sing-box.exe"];

  const dirs = [
    ROOT,
    path.join(ROOT, "bin"),
    path.join(ROOT, "scripts"),
    path.join(ROOT, "data")
  ];

  for (const dir of dirs) {
    for (const name of names) {
      const p = path.join(dir, name);
      if (fs.existsSync(p)) return p;
    }
  }

  // PATH fallback
  try {
    const r = spawnSync(process.platform === "win32" ? "where" : "which",
      [process.platform === "win32" ? "sing-box.exe" : "sing-box"],
      { encoding: "utf8", windowsHide: true });
    if (r.status === 0 && r.stdout) {
      const found = r.stdout.trim().split(/\r?\n/)[0].trim();
      if (found && fs.existsSync(found)) return found;
    }
  } catch {}

  // last resort: "sing-box" as command name
  try {
    const r = spawnSync(process.platform === "win32" ? "where" : "which", ["sing-box"], { encoding: "utf8", windowsHide: true });
    if (r.status === 0 && r.stdout) {
      const found = r.stdout.trim().split(/\r?\n/)[0].trim();
      if (found) return found;
    }
  } catch {}

  return "";
}

let singBoxPath = resolveSingBoxPath();

let singBoxOk = null;
function hasSingBox() {
  if (singBoxOk !== null) return singBoxOk;
  if (!singBoxPath) { singBoxOk = false; return false; }
  try {
    const r = spawnSync(singBoxPath, ["version"], { stdio: "ignore", windowsHide: true });
    singBoxOk = r.status === 0;
  } catch {
    singBoxOk = false;
  }
  return singBoxOk;
}

function buildOutbound(cfg) {
  const common = { type: cfg.proto, tag: "proxy", server: cfg.host, server_port: Number(cfg.port) };

  if (cfg.proto === "vmess") {
    const out = {
      ...common,
      uuid: cfg.user,
      alter_id: 0,
      security: "auto"
    };
    if (cfg.type === "ws") {
      out.transport = { type: "ws", path: cfg.path || "/", headers: { Host: cfg.hostHeader || cfg.sni || cfg.host } };
    } else if (cfg.type === "grpc") {
      out.transport = { type: "grpc", service_name: cfg.serviceName || "" };
    } else if (cfg.type === "httpupgrade") {
      out.transport = { type: "httpupgrade", host: cfg.hostHeader || cfg.sni || cfg.host, path: cfg.path || "/" };
    }
    if (cfg.security === "tls") {
      out.tls = { enabled: true, server_name: cfg.sni || cfg.host, insecure: false };
    }
    return out;
  }

  if (cfg.proto === "vless") {
    const out = {
      ...common,
      uuid: cfg.user
    };
    if (cfg.flow) out.flow = cfg.flow;
    if (cfg.security === "tls" || cfg.security === "reality") {
      out.tls = {
        enabled: true,
        server_name: cfg.sni || cfg.host,
        insecure: false,
        utls: { enabled: true, fingerprint: cfg.fp || "chrome" }
      };
      if (cfg.security === "reality") {
        out.tls.reality = { enabled: true, public_key: cfg.pbk || "", short_id: cfg.sid || "" };
      }
    }
    if (cfg.type === "ws") {
      out.transport = { type: "ws", path: cfg.path || "/", headers: { Host: cfg.hostHeader || cfg.sni || cfg.host } };
    } else if (cfg.type === "grpc") {
      out.transport = { type: "grpc", service_name: cfg.serviceName || "" };
    } else if (cfg.type === "httpupgrade") {
      out.transport = { type: "httpupgrade", host: cfg.hostHeader || cfg.sni || cfg.host, path: cfg.path || "/" };
    }
    // tcp etc: omit transport for plain tcp
    return out;
  }

  if (cfg.proto === "trojan") {
    const out = { ...common, password: cfg.user || cfg.password || "" };
    if (cfg.security === "tls" || cfg.security === "reality" || cfg.sni || cfg.type === "ws" || cfg.type === "grpc") {
      out.tls = { enabled: true, server_name: cfg.sni || cfg.host, insecure: false };
    }
    if (cfg.type === "ws") {
      out.transport = { type: "ws", path: cfg.path || "/", headers: { Host: cfg.hostHeader || cfg.sni || cfg.host } };
    } else if (cfg.type === "grpc") {
      out.transport = { type: "grpc", service_name: cfg.serviceName || "" };
    } else if (cfg.type === "httpupgrade") {
      out.transport = { type: "httpupgrade", host: cfg.hostHeader || cfg.sni || cfg.host, path: cfg.path || "/" };
    }
    return out;
  }

  if (cfg.proto === "ss") {
    return { ...common, type: "shadowsocks", method: cfg.method || "aes-256-gcm", password: cfg.password || cfg.user || "" };
  }

  if (cfg.proto === "ssr") {
    // sing-box 不原生支持 ssr；返回 null 让上层跳过
    return null;
  }

  if (cfg.proto === "hysteria2" || cfg.proto === "hy2") {
    return {
      ...common,
      type: "hysteria2",
      password: cfg.password || cfg.user || "",
      tls: { enabled: true, server_name: cfg.sni || cfg.host, insecure: false }
    };
  }

  if (cfg.proto === "tuic") {
    return {
      ...common,
      type: "tuic",
      uuid: cfg.user || "",
      password: cfg.password || "",
      tls: { enabled: true, server_name: cfg.sni || cfg.host, insecure: false }
    };
  }

  if (cfg.proto === "anytls") {
    return {
      ...common,
      type: "anytls",
      password: cfg.password || cfg.user || "",
      tls: { enabled: true, server_name: cfg.sni || cfg.host, insecure: false }
    };
  }

  return null;
}

function nodeToSingBox(node) {
  const scheme0 = String(node.raw || "").split("://")[0].toLowerCase();
  if (scheme0 === "ss" || scheme0 === "ssr") {
    // 手工解析，避免 base64 userinfo 里的 / + = 破坏 URL 解析
    let body = node.raw.slice(node.raw.indexOf("://") + 3).split("#")[0];
    let query = "";
    const qi = body.indexOf("?");
    if (qi !== -1) { query = body.slice(qi + 1); body = body.slice(0, qi); }
    const qq = parseQuery(query);
    const at = body.lastIndexOf("@");
    let userPart = "";
    let hp = null;
    if (at !== -1) {
      userPart = safeDecode(body.slice(0, at));
      hp = splitHostPort(body.slice(at + 1));
    } else {
      const dec = tryDecodeBase64Text(body);
      const at2 = dec.lastIndexOf("@");
      if (at2 === -1) return null;
      userPart = dec.slice(0, at2);
      hp = splitHostPort(dec.slice(at2 + 1).split(/[?#]/)[0]);
    }
    if (!hp) return null;
    let method = qq.method || "aes-256-gcm";
    let password = "";
    if (userPart.includes(":")) {
      const i = userPart.indexOf(":");
      method = userPart.slice(0, i) || method;
      password = userPart.slice(i + 1);
    } else if (userPart) {
      const decoded = tryDecodeBase64Text(userPart);
      if (decoded && decoded.includes(":")) {
        const i = decoded.indexOf(":");
        method = decoded.slice(0, i) || method;
        password = decoded.slice(i + 1);
      } else {
        password = userPart;
      }
    }
    return {
      proto: scheme0 === "ssr" ? "ssr" : "ss",
      host: hp.host,
      port: hp.port,
      user: userPart,
      type: "tcp",
      security: "none",
      sni: "",
      path: "",
      hostHeader: "",
      fp: "",
      flow: "",
      method,
      password,
      insecure: false,
      pbk: "",
      sid: ""
    };
  }

  let u;
  try { u = new URL(node.raw); } catch { return null; }

  const proto = u.protocol.replace(/:$/, "");
  const q = parseQuery(u.search.replace(/^\?/, ""));

  if (proto === "vmess") {
    const b64b = node.raw.split("://")[1].split("#")[0].split("?")[0].replace(/\s+/g, "");
    const d = decodeVmess(b64b);
    if (!d) return null;
    return {
      proto: "vmess",
      host: String(d.add || ""),
      port: String(d.port || ""),
      user: String(d.id || ""),
      type: d.net || "tcp",
      security: d.tls && d.tls !== "none" ? "tls" : "none",
      sni: d.sni || d.host || "",
      path: d.path || "",
      hostHeader: d.host || "",
      fp: d.fp || "",
      flow: d.flow || "",
      method: "",
      password: "",
      insecure: d.allowInsecure === 1 || d.allowInsecure === "1" || d.skip_cert_verify === true,
      pbk: "",
      sid: ""
    };
  }

  const truthy = (v) => v === "1" || String(v || "").toLowerCase() === "true";
  if (proto === "hysteria2" || proto === "hy2") {
    return {
      proto: "hysteria2",
      host: u.hostname,
      port: u.port || "443",
      user: safeDecode(u.username || ""),
      type: "udp",
      security: "tls",
      sni: q.sni || q.peer || u.hostname,
      path: "",
      hostHeader: "",
      fp: "",
      flow: "",
      method: "",
      password: safeDecode(u.username || "") || (q.password || q.auth || ""),
      insecure: truthy(q.insecure) || truthy(q.allowInsecure) || truthy(q["skip-cert-verify"]),
      pbk: "",
      sid: ""
    };
  }

  if (proto === "tuic") {
    return {
      proto: "tuic",
      host: u.hostname,
      port: u.port || "443",
      user: safeDecode(u.username || ""),
      type: "udp",
      security: q.security || "tls",
      sni: q.sni || u.hostname,
      path: "",
      hostHeader: "",
      fp: q.fp || "",
      flow: q.flow || "",
      method: "",
      password: q.password || safeDecode(u.password || ""),
      insecure: q.insecure === "1" || q.allowInsecure === "1",
      pbk: "",
      sid: ""
    };
  }

  const insecure = q.allowInsecure === "1" || q.insecure === "1" || q["skip-cert-verify"] === "1" || q.skip_cert_verify === "1";
  return {
    proto: proto === "vless" ? "vless" : (proto === "trojan" ? "trojan" : proto),
    host: u.hostname,
    port: u.port || "443",
    user: safeDecode(u.username || ""),
    type: q.type || "tcp",
    security: q.security || (q.tls === "1" ? "tls" : (q.tls || "none")),
    sni: q.sni || q.peer || "",
    path: q.path || q["serviceName"] || "",
    hostHeader: q.host || q.obfsParam || "",
    fp: q.fp || "",
    flow: q.flow || "",
    method: q.method || q.encryption || "",
    password: safeDecode(u.username || ""),
    insecure,
    pbk: q.pbk || q.publicKey || "",
    sid: q.sid || q.shortId || "",
    serviceName: q.serviceName || q["service-name"] || ""
  };
}

const PROBE_URLS = [
  "http://cp.cloudflare.com/generate_204",
  "http://www.gstatic.com/generate_204"
];

function nullDevice() {
  return process.platform === "win32" ? "NUL" : "/dev/null";
}

// 在部分受限 Windows 环境里，Node 子进程 pipe 捕获会触发 EPERM；
// 用文件描述符作为 stdio（而不是 pipe）最稳，跨平台也可用。
// 必须异步 spawn：spawnSync 会阻塞事件循环，导致并发测试退化成串行。
function runCurlCapture(args, timeoutMs) {
  return new Promise((resolve) => {
    const tmpDir = fs.mkdtempSync(path.join(process.env.TMP || osTmp(), "curl-"));
    const outFile = path.join(tmpDir, "out.txt");
    const errFile = path.join(tmpDir, "err.txt");
    let outFd = -1;
    let errFd = -1;
    let child = null;
    let timer = null;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try { if (outFd !== -1) fs.closeSync(outFd); } catch {}
      try { if (errFd !== -1) fs.closeSync(errFd); } catch {}
      let out = "";
      let err = "";
      try { out = fs.readFileSync(outFile, "utf8"); } catch {}
      try { err = fs.readFileSync(errFile, "utf8"); } catch {}
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      resolve({ out: out.trim(), err: err.trim() });
    };
    try {
      outFd = fs.openSync(outFile, "w");
      errFd = fs.openSync(errFile, "w");
      child = spawn("curl", args, { stdio: ["ignore", outFd, errFd], windowsHide: true });
      timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
        finish();
      }, timeoutMs + 2000);
      child.once("close", finish);
      child.once("error", finish);
    } catch {
      finish();
    }
  });
}

function osTmp() {
  return process.platform === "win32" ? (process.env.TEMP || process.env.TMP || "C:\\Windows\\Temp") : "/tmp";
}

async function curlProbe(proxyUrl, timeoutMs) {
  const maxTime = Math.max(1, Math.ceil(timeoutMs / 1000));
  for (const url of PROBE_URLS) {
    const { out } = await runCurlCapture([
      "-sS",
      "-L",
      "-o", nullDevice(),
      "-w", "%{http_code} %{time_total}",
      "--max-time", String(maxTime),
      "--proxy", proxyUrl,
      url
    ], timeoutMs + 1500);
    const parts = out.trim().split(/\s+/);
    const code = Number(parts[0]);
    const secs = Number(parts[1]);
    const ok = code === 204 || code === 200 || code === 301 || code === 302;
    if (ok && Number.isFinite(secs) && secs > 0) {
      return { ok: true, ms: Math.max(1, Math.round(secs * 1000)), status: code };
    }
  }
  return { ok: false, ms: timeoutMs, status: 0 };
}

async function probeViaProxy(proxyUrl, timeoutMs) {
  return curlProbe(proxyUrl, timeoutMs);
}

async function singBoxRoundTrip(node, timeoutMs) {
  const cfg = nodeToSingBox(node);
  if (!cfg) return { ok: false, ms: 0, error: "parse-failed" };
  if (!hasSingBox()) return { ok: false, ms: 0, error: "no-sing-box" };

  const socksPort = 10800 + Math.floor(Math.random() * 40000);
  const proxyUrl = `socks5h://127.0.0.1:${socksPort}`;

  const outbound = buildOutbound(cfg);
  if (!outbound) return { ok: false, ms: 0, error: "unsupported-outbound" };

  const config = {
    log: { level: "error" },
    inbounds: [{ type: "socks", listen: "127.0.0.1", listen_port: socksPort, sniff: false }],
    outbounds: [outbound]
  };

  const tmpDir = fs.mkdtempSync(path.join(process.env.TMP || osTmp(), "sb-"));
  const cfgFile = path.join(tmpDir, "config.json");
  const errFile = path.join(tmpDir, "sb.err");
  fs.writeFileSync(cfgFile, JSON.stringify(config));

  let proc = null;
  let errFd = -1;
  try {
    errFd = fs.openSync(errFile, "w");
    proc = spawn(singBoxPath, ["run", "-c", cfgFile], { stdio: ["ignore", "ignore", errFd], windowsHide: true });
    // 等待 socks 端口就绪（最多 2s），比固定 sleep 更快也更稳
    const readyStart = Date.now();
    while (Date.now() - readyStart < 2000) {
      if (proc.exitCode !== null) break;
      const ok = await tcpProbe("127.0.0.1", socksPort, 300);
      if (ok) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const r = await probeViaProxy(proxyUrl, timeoutMs);
    if (!r.ok) {
      try { fs.closeSync(errFd); errFd = -1; } catch {}
      let sbErr = "";
      try { sbErr = fs.readFileSync(errFile, "utf8").trim(); } catch {}
      r.error = sbErr ? sbErr.split(/\r?\n/).slice(-1)[0].slice(0, 200) : "probe-failed";
    }
    return r;
  } catch (e) {
    return { ok: false, ms: 0, error: String(e) };
  } finally {
    try { if (errFd !== -1) fs.closeSync(errFd); } catch {}
    try { proc?.kill("SIGKILL"); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

function clashDelayRequest(port, tag, probeUrl, timeoutMs, agent) {
  return new Promise((resolve) => {
    const reqPath = `/proxies/${encodeURIComponent(tag)}/delay?url=${encodeURIComponent(probeUrl)}&timeout=${timeoutMs}`;
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    const req = http.request({ host: "127.0.0.1", port, path: reqPath, method: "GET", agent }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { body += d; });
      res.on("end", () => {
        if (res.statusCode === 200) {
          try {
            const json = JSON.parse(body);
            const delay = Number(json.delay);
            if (Number.isFinite(delay) && delay > 0) {
              finish({ ok: true, ms: Math.round(delay) });
              return;
            }
          } catch {}
        }
        finish({
          ok: false,
          ms: 0,
          error: `http-${res.statusCode} ${String(body || "").slice(0, 120)}`.trim()
        });
      });
    });
    req.setTimeout(timeoutMs + 3000, () => {
      req.destroy(new Error("client-timeout"));
    });
    req.on("error", (e) => finish({ ok: false, ms: 0, error: String(e?.message || e) }));
    req.end();
  });
}

// 用单个 sing-box 进程 + Clash API 批量测试多个节点，避免每个节点启动一个进程。
// 返回 null 表示进程启动失败，上层会二分拆小重试。
async function runBatchClashTest(nodes, timeoutMs, concurrency, probeUrl) {
  const results = new Array(nodes.length);
  const prepared = [];
  for (let i = 0; i < nodes.length; i++) {
    const cfg = nodeToSingBox(nodes[i]);
    if (!cfg) {
      results[i] = { node: nodes[i], ok: false, ms: 0, error: "parse-failed" };
      continue;
    }
    const outbound = buildOutbound(cfg);
    if (!outbound) {
      results[i] = { node: nodes[i], ok: false, ms: 0, error: "unsupported-outbound" };
      continue;
    }
    const tag = `t${i}`;
    outbound.tag = tag;
    prepared.push({ index: i, tag, outbound });
  }
  if (!prepared.length) return results;

  const port = 19000 + Math.floor(Math.random() * 20000);
  const config = {
    log: { level: "error" },
    experimental: { clash_api: { external_controller: `127.0.0.1:${port}` } },
    outbounds: prepared.map((p) => p.outbound)
  };
  const tmpDir = fs.mkdtempSync(path.join(process.env.TMP || osTmp(), "sb-batch-"));
  const cfgFile = path.join(tmpDir, "config.json");
  const errFile = path.join(tmpDir, "sb.err");
  fs.writeFileSync(cfgFile, JSON.stringify(config));

  let proc = null;
  let errFd = -1;
  let ready = false;
  try {
    errFd = fs.openSync(errFile, "w");
    proc = spawn(singBoxPath, ["run", "-c", cfgFile], { stdio: ["ignore", "ignore", errFd], windowsHide: true });
    const readyStart = Date.now();
    while (Date.now() - readyStart < 4000) {
      if (proc.exitCode !== null) break;
      if (await tcpProbe("127.0.0.1", port, 250)) { ready = true; break; }
      await new Promise((r) => setTimeout(r, 80));
    }
    if (!ready) return null;
    // 端口监听后稍等 API 就绪
    await new Promise((r) => setTimeout(r, 100));

    // Node 内置 fetch 默认对同一 host 连接数有限，会拖慢批量延迟测试；
    // 这里用 http.Agent 显式放开连接数。
    const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency, maxFreeSockets: concurrency });
    let tested;
    try {
      tested = await mapConcurrent(prepared, concurrency, async (p) => {
        const r = await clashDelayRequest(port, p.tag, probeUrl, timeoutMs, agent);
        return { node: nodes[p.index], ...r };
      });
    } finally {
      agent.destroy();
    }
    for (let j = 0; j < prepared.length; j++) results[prepared[j].index] = tested[j];
    return results;
  } catch {
    return null;
  } finally {
    try { if (errFd !== -1) fs.closeSync(errFd); } catch {}
    try { proc?.kill("SIGKILL"); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

async function testNodesGroup(nodes, timeoutMs, concurrency, probeUrl) {
  if (!nodes.length) return [];
  if (nodes.length === 1) {
    const r = await singBoxRoundTrip(nodes[0], timeoutMs);
    return [{ node: nodes[0], ...r }];
  }
  const r = await runBatchClashTest(nodes, timeoutMs, concurrency, probeUrl);
  if (r) return r;
  const mid = Math.floor(nodes.length / 2);
  const left = await testNodesGroup(nodes.slice(0, mid), timeoutMs, concurrency, probeUrl);
  const right = await testNodesGroup(nodes.slice(mid), timeoutMs, concurrency, probeUrl);
  return left.concat(right);
}

async function testNodesWithBatch(nodes, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? PROXY_TEST_TIMEOUT_MS;
  const concurrency = opts.concurrency ?? PROXY_TEST_CONCURRENCY;
  const batchSize = opts.batchSize ?? BATCH_SIZE;
  const probeUrl = opts.probeUrl || REMOTE_PROBE_URL;
  const deadline = opts.deadline || 0;
  const results = [];
  for (let i = 0; i < nodes.length; i += batchSize) {
    if (deadline && i > 0 && Date.now() >= deadline) break;
    const chunk = nodes.slice(i, i + batchSize);
    const chunkResults = await testNodesGroup(chunk, timeoutMs, concurrency, probeUrl);
    results.push(...chunkResults);
  }
  return { results, testedCount: results.length };
}

async function speedDownloadViaProxy(proxyUrl, timeoutMs) {
  const maxTime = Math.max(1, Math.ceil(timeoutMs / 1000));
  // 用 http 优先避免部分 Windows 环境 schannel 证书问题；https 作为回退
  const urls = [
    `http://speed.cloudflare.com/__down?bytes=${SPEED_BYTES}`,
    `https://speed.cloudflare.com/__down?bytes=${SPEED_BYTES}`
  ];
  for (const url of urls) {
    try {
      const { out } = await runCurlCapture([
        "-sS",
        "-L",
        "-o", nullDevice(),
        "-w", "%{http_code} %{time_total} %{size_download}",
        "--max-time", String(maxTime),
        "--proxy", proxyUrl,
        url
      ], timeoutMs + 1500);
      const parts = out.trim().split(/\s+/);
      const code = Number(parts[0]);
      const secs = Number(parts[1]);
      const bytes = Number(parts[2] || 0);
      const ok = code === 200 && Number.isFinite(secs) && secs > 0 && bytes > 0;
      if (ok) {
        const mbps = (bytes * 8) / secs / (1024 * 1024);
        return { ok: true, ms: Math.max(1, Math.round(secs * 1000)), bytes, mbps: Number(mbps.toFixed(2)) };
      }
    } catch {
      // try next
    }
  }
  return { ok: false, ms: 0, bytes: 0, mbps: 0 };
}

/* ---------------- 远程分片（GitHub Actions，本机关机时运行） ---------------- */

async function runRemoteShard({ deduped, okSources, totalLinks, parsedCount, startedAt, securityStats }) {
  const UDP_PROTOS = new Set(["hysteria2", "hy2", "tuic", "wireguard"]);
  const seed = process.env.SHARD_SEED || String(Math.floor(Date.now() / (2 * 3600 * 1000)));
  const sorted = [...deduped].sort((a, b) => {
    const ha = hashStr(`${nodeKey(a)}|${seed}`);
    const hb = hashStr(`${nodeKey(b)}|${seed}`);
    return ha - hb || nodeKey(a).localeCompare(nodeKey(b));
  });
  const shardNodes = sorted.filter((_, i) => i % SHARD_TOTAL === SHARD_INDEX);
  log(`远程分片 ${SHARD_INDEX + 1}/${SHARD_TOTAL}：${shardNodes.length} / ${sorted.length} 条`);

  const endpoints = new Map();
  for (const n of shardNodes) {
    if (UDP_PROTOS.has(n.proto)) continue;
    const k = endpointKey(n);
    if (!endpoints.has(k)) endpoints.set(k, { host: n.host, port: n.port });
  }
  const epArr = [...endpoints.entries()].map(([key, e]) => ({ key, ...e }));
  log(`分片 TCP 探测 ${epArr.length} 个端点（并发 ${TCP_CONCURRENCY}，超时 ${TCP_TIMEOUT_MS}ms）...`);
  const tcpT0 = Date.now();
  const epRes = await mapConcurrent(epArr, TCP_CONCURRENCY, async (ep) => ({
    key: ep.key,
    ok: await tcpProbe(ep.host, ep.port, TCP_TIMEOUT_MS)
  }));
  const okEp = new Set(epRes.filter((x) => x.ok).map((x) => x.key));
  const tcpOk = shardNodes.filter((n) => UDP_PROTOS.has(n.proto) || okEp.has(endpointKey(n)));
  log(`分片 TCP 可达/UDP ${tcpOk.length}/${shardNodes.length}（耗时 ${((Date.now() - tcpT0) / 1000).toFixed(1)}s）`);

  let allResults = [];
  if (!SKIP_SING_BOX && hasSingBox()) {
    log(`分片批量代理测试（并发 ${PROXY_TEST_CONCURRENCY}，超时 ${PROXY_TEST_TIMEOUT_MS}ms，时间预算 ${TIME_BUDGET_SECONDS}s）...`);
    const t0 = Date.now();
    const r = await testNodesWithBatch(tcpOk, {
      timeoutMs: PROXY_TEST_TIMEOUT_MS,
      concurrency: PROXY_TEST_CONCURRENCY,
      batchSize: BATCH_SIZE,
      deadline: startedAt + TIME_BUDGET_SECONDS * 1000
    });
    allResults = r.results;
    log(`分片代理测试完成 ${allResults.length}/${tcpOk.length} 条，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  } else {
    log("远程模式需要 sing-box：未找到或 SKIP_SING_BOX=1，分片候选为空");
  }

  const xx = allResults.filter((x) => x.ok && (!x.ms || x.ms <= SLOWEST_ALLOWED_MS));
  xx.sort((a, b) => (a.ms || 999999) - (b.ms || 999999) || (b.node.trusted ? 1 : 0) - (a.node.trusted ? 1 : 0));
  const top = xx.slice(0, REMOTE_TOP_PER_SHARD).map((x) => ({
    raw: x.node.raw,
    name: x.node.name,
    region: x.node.region,
    flag: x.node.flag,
    proto: x.node.proto,
    host: x.node.host,
    port: x.node.port,
    source: x.node.source,
    trusted: !!x.node.trusted,
    repaired: !!x.node.repaired,
    insecure: false,
    latencyMs: x.ms || null
  }));

  fs.mkdirSync(REMOTE_OUT_DIR, { recursive: true });
  const outFile = path.join(REMOTE_OUT_DIR, `shard-${SHARD_INDEX}-of-${SHARD_TOTAL}.json`);
  const payload = {
    updatedAt: nowISO(),
    shard: SHARD_INDEX,
    totalShards: SHARD_TOTAL,
    stats: {
      sources: SOURCES.length,
      okSources: okSources.length,
      links: totalLinks,
      parsed: parsedCount,
      deduped: deduped.length,
      shardNodes: shardNodes.length,
      tcpProbeEndpoints: epArr.length,
      tcpOk: tcpOk.length,
      tested: allResults.length,
      found: xx.length,
      queued: top.length,
      security: securityStats
    },
    candidates: top
  };
  writeJsonFile(outFile, payload);
  log(`远程分片输出 ${outFile}（${top.length} 条候选，耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s）`);
}

/* ---------------- 主流程 ---------------- */

async function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const startedAt = Date.now();
  const deadline = startedAt + TIME_BUDGET_SECONDS * 1000;

  const sourceStatsPath = path.join(DATA_DIR, "source-stats.json");
  const prevStatsObj = IS_REMOTE ? { sources: {} } : readJsonFile(sourceStatsPath, { sources: {} });
  const sourceStats = (prevStatsObj && prevStatsObj.sources && typeof prevStatsObj.sources === "object")
    ? { ...prevStatsObj.sources }
    : {};
  const statFor = (name) => {
    if (!sourceStats[name] || typeof sourceStats[name] !== "object") {
      sourceStats[name] = { runs: 0, okRuns: 0, lastLinks: 0, totalUsable: 0, lastUsable: 0 };
    }
    return sourceStats[name];
  };
  const writeSourceStats = () => {
    if (IS_REMOTE) return;
    writeJsonFile(sourceStatsPath, { updatedAt: nowISO(), sources: sourceStats });
  };
  const writeHeartbeat = (result = "ok") => {
    if (IS_REMOTE) return;
    writeJsonFile(path.join(DATA_DIR, "heartbeat.json"), {
      updatedAt: nowISO(),
      mode: "local",
      host: os.hostname(),
      result
    });
  };

  log(`${IS_REMOTE ? `[remote shard ${SHARD_INDEX + 1}/${SHARD_TOTAL}] ` : ""}抓取 ${SOURCES.length} 个源...`);
  const tFetch = Date.now();
  const fetched = await mapConcurrent(SOURCES, FETCH_CONCURRENCY, async (src) => {
    const r = await fetchSource(src);
    if (!r.ok) return { name: src.name, ok: false, links: 0, rawLinks: 0, error: r.error || "fetch-failed", trusted: !!src.trusted };
    let links = src.format === "clash" ? clashYamlToLinks(r.text) : extractLinks(r.text);
    const rawLinks = links.length;
    if (links.length > MAX_LINKS_PER_SOURCE) {
      // 超大聚合源按均匀间隔抽样，避免单个源把候选池撑到几十万条
      const step = links.length / MAX_LINKS_PER_SOURCE;
      const sampled = [];
      for (let i = 0; i < MAX_LINKS_PER_SOURCE; i++) sampled.push(links[Math.floor(i * step)]);
      links = sampled;
    }
    return { name: src.name, ok: true, links: links.length, rawLinks, url: r.url, _links: links, trusted: !!src.trusted };
  });

  const okSources = fetched.filter((s) => s.ok && s.links > 0);
  const totalLinks = fetched.reduce((a, s) => a + (s.links || 0), 0);
  const rawTotalLinks = fetched.reduce((a, s) => a + (s.rawLinks || 0), 0);
  log(`源成功 ${okSources.length}/${SOURCES.length}，提取 ${totalLinks} 条链接${rawTotalLinks > totalLinks ? `（原始 ${rawTotalLinks}，单源上限 ${MAX_LINKS_PER_SOURCE}）` : ""}（耗时 ${((Date.now() - tFetch) / 1000).toFixed(1)}s）`);
  const topLinkSources = [...fetched].filter((s) => (s.rawLinks || 0) > 0).sort((a, b) => (b.rawLinks || 0) - (a.rawLinks || 0)).slice(0, 5);
  if (topLinkSources.length) {
    log("源链接数 Top:", topLinkSources.map((s) => `${s.name}=${s.rawLinks}${s.rawLinks > s.links ? `(采样${s.links})` : ""}`).join(" | "));
  }
  const failedSources = fetched.filter((s) => !s.ok || s.links === 0);
  if (failedSources.length) {
    log(`失败/空源 ${failedSources.length} 个: ` + failedSources.map((s) => `${s.name}(${s.ok ? "0 links" : String(s.error || "error").slice(0, 60)})`).join(" | "));
  }

  if (!IS_REMOTE) {
    const fetchedByName = new Map(fetched.map((s) => [s.name, s]));
    for (const src of SOURCES) {
      const st = statFor(src.name);
      st.runs = (st.runs || 0) + 1;
      st.lastUpdatedAt = nowISO();
      const r = fetchedByName.get(src.name);
      if (r && r.ok && r.links > 0) {
        st.okRuns = (st.okRuns || 0) + 1;
        st.lastLinks = r.links;
        st.lastRawLinks = r.rawLinks || r.links;
        st.lastOkAt = nowISO();
        st.lastError = null;
      } else {
        st.lastLinks = 0;
        st.lastError = !r ? "missing" : (r.ok ? "0 links" : String(r.error || "fetch-failed").slice(0, 120));
      }
    }
  }

  if (okSources.length === 0 && IS_REMOTE) {
    fs.mkdirSync(REMOTE_OUT_DIR, { recursive: true });
    const outFile = path.join(REMOTE_OUT_DIR, `shard-${SHARD_INDEX}-of-${SHARD_TOTAL}.json`);
    writeJsonFile(outFile, {
      updatedAt: nowISO(),
      shard: SHARD_INDEX,
      totalShards: SHARD_TOTAL,
      stats: { sources: SOURCES.length, okSources: 0, links: 0, parsed: 0, deduped: 0, found: 0, queued: 0 },
      candidates: []
    });
    log("远程分片：全部源不可用，已输出空分片");
    return;
  }

  // 精选源排在前面解析，dedupe 时节点会保留 trusted 标记
  const orderedOkSources = [...okSources].sort((a, b) => Number(!!b.trusted) - Number(!!a.trusted));
  const parsed = [];
  for (const s of orderedOkSources) {
    for (const link of s._links) {
      const n = parseNode(link, s.name);
      if (n) {
        n.trusted = !!s.trusted;
        parsed.push(n);
      }
    }
  }
  log(`解析出 ${parsed.length} 条节点`);

  // 本机模式：合并 GitHub 远程候选队列（仅作为候选，仍需本机实测）
  if (!IS_REMOTE && fs.existsSync(REMOTE_QUEUE_FILE)) {
    const rq = readJsonFile(REMOTE_QUEUE_FILE, null);
    const list = Array.isArray(rq?.candidates) ? rq.candidates : [];
    let addedRemote = 0;
    for (const c of list) {
      const raw = typeof c === "string" ? c : c?.raw;
      if (!raw) continue;
      const n = parseNode(raw, (c && c.source) || "remote-candidates");
      if (n) {
        n.trusted = true;
        n.remote = true;
        parsed.push(n);
        addedRemote++;
      }
    }
    if (list.length) log(`载入远程候选 ${addedRemote}/${list.length} 条（来源队列 ${path.basename(REMOTE_QUEUE_FILE)}）`);
  }

  const secResult = sanitizeNodes(parsed);
  const safe = secResult.nodes;
  const securityStats = secResult.stats;
  const deduped = dedupe(safe);
  const dropDetail = Object.entries(securityStats.dropReasons)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");
  log(`安全处理：检查 ${securityStats.checked}，修复为安全配置 ${securityStats.repaired}，剔除 ${securityStats.dropped}${dropDetail ? `（${dropDetail}）` : ""}`);
  log(`安全清洗+去重后 ${deduped.length} 条`);

  if (IS_REMOTE) {
    await runRemoteShard({ deduped, okSources, totalLinks, parsedCount: parsed.length, startedAt, securityStats });
    return;
  }

  // ---------- 本机模式：已验证据/置顶直通 + 跨轮次全量轮选 ----------
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const verifiedCachePath = path.join(CACHE_DIR, "verified.json");
  const scanStatePath = path.join(CACHE_DIR, "scan-state.json");
  const byKey = new Map(deduped.map((n) => [nodeKey(n), n]));

  const mergeLocalNode = (raw, sourceName, flags = {}) => {
    const parsedNode = parseNode(raw, sourceName);
    if (!parsedNode) return "invalid";
    securityStats.checked++;
    const rr = repairNodeSecurity(parsedNode);
    if (!rr.node) {
      securityStats.dropped++;
      const key = rr.reason || "invalid";
      securityStats.dropReasons[key] = (securityStats.dropReasons[key] || 0) + 1;
      return "invalid";
    }
    const pn = rr.node;
    if (pn.repaired) securityStats.repaired++;
    pn.trusted = true;
    const k = nodeKey(pn);
    const ex = byKey.get(k);
    if (ex) {
      if (flags.pinned) ex.pinned = true;
      if (flags.preVerified) ex.preVerified = true;
      if (flags.trusted) ex.trusted = true;
      return "merged";
    }
    pn.pinned = !!flags.pinned;
    pn.preVerified = !!flags.preVerified;
    pn.trusted = true;
    byKey.set(k, pn);
    deduped.push(pn);
    return "added";
  };

  // 1) 历史上已通过最终测试的节点：直接放行到最终测试，不参与候选筛选/轮选/TCP 筛选
  let cachedEntries = [];
  const cachedFile = readJsonFile(verifiedCachePath, null);
  if (cachedFile && Array.isArray(cachedFile.nodes)) {
    cachedEntries = cachedFile.nodes;
  } else {
    const prevData = readJsonFile(path.join(DATA_DIR, "nodes.json"), null);
    if (prevData && Array.isArray(prevData.nodes)) cachedEntries = prevData.nodes;
  }
  let vAdded = 0, vMerged = 0;
  for (const entry of cachedEntries) {
    const raw = typeof entry === "string" ? entry : entry?.raw;
    if (!raw) continue;
    const r = mergeLocalNode(raw, (entry && entry.source) || "cache", {
      preVerified: true,
      trusted: true,
      pinned: !!(entry && entry.pinned)
    });
    if (r === "added") vAdded++;
    else if (r === "merged") vMerged++;
  }

  // 2) 置顶节点（源站已删除但历史可用）：同样直通最终测试
  let pinnedLinks = [];
  const pinnedPath = path.join(DATA_DIR, "pinned.txt");
  if (fs.existsSync(pinnedPath)) {
    pinnedLinks = extractLinks(fs.readFileSync(pinnedPath, "utf8"));
    for (const link of pinnedLinks) {
      mergeLocalNode(link, "pinned", { preVerified: true, trusted: true, pinned: true });
    }
  }
  const pinnedAdded = deduped.filter((n) => n.pinned && n.source === "pinned").length;
  const directNodes = deduped.filter((n) => n.preVerified || n.pinned);
  log(`已验证据/置顶直通 ${directNodes.length} 条（缓存新增 ${vAdded}，复用 ${vMerged}；置顶链接 ${pinnedLinks.length}，其中新增 ${pinnedAdded}；不占轮选名额、不参加 TCP 筛选）`);

  // 3) 其余候选：跨轮次全量覆盖，优先从未测/最久未测中抽取
  const UDP_PROTOS = new Set(["hysteria2", "hy2", "tuic", "wireguard"]);
  const scanState = readJsonFile(scanStatePath, { tested: {} });
  if (!scanState.tested || typeof scanState.tested !== "object") scanState.tested = {};
  const nowSec = Math.floor(Date.now() / 1000);
  const cooldownSec = RECHECK_HOURS * 3600;
  const scanPool = deduped.filter((n) => !n.preVerified && !n.pinned);
  const scored = scanPool.map((n) => {
    const t = Number(scanState.tested[nodeKey(n)] || 0);
    return { n, t, cooling: t > 0 && (nowSec - t) < cooldownSec, hash: hashStr(nodeKey(n)) };
  });
  scored.sort((a, b) => {
    if (a.cooling !== b.cooling) return a.cooling ? 1 : -1;
    if (a.t !== b.t) return a.t - b.t;
    const ap = a.n.pri ?? 99;
    const bp = b.n.pri ?? 99;
    if (ap !== bp) return ap - bp;
    return a.hash - b.hash;
  });
  const selectedScan = scored.slice(0, MAX_CANDIDATES).map((x) => x.n);
  const testedKeys = Object.keys(scanState.tested).length;
  const remainingUntested = scored.filter((x) => !x.t).length;
  log(`候选轮选：池 ${scanPool.length} 条，历史已测 ${testedKeys}，未测 ${remainingUntested}，本轮抽取 ${selectedScan.length} 条（上限 ${MAX_CANDIDATES}，冷却 ${RECHECK_HOURS}h）`);

  // 4) TCP 探测（按 host:port 去重；UDP 协议跳过）
  const tcpEndpoints = new Map();
  for (const n of selectedScan) {
    if (UDP_PROTOS.has(n.proto)) continue;
    const k = endpointKey(n);
    if (!tcpEndpoints.has(k)) tcpEndpoints.set(k, { host: n.host, port: n.port });
  }
  const epArr = [...tcpEndpoints.entries()].map(([key, e]) => ({ key, ...e }));
  log(`TCP 探测 ${epArr.length} 个端点（候选 ${selectedScan.length} 条，并发 ${TCP_CONCURRENCY}，超时 ${TCP_TIMEOUT_MS}ms）...`);
  const tcpT0 = Date.now();
  const epRes = await mapConcurrent(epArr, TCP_CONCURRENCY, async (ep) => ({
    key: ep.key,
    ok: await tcpProbe(ep.host, ep.port, TCP_TIMEOUT_MS)
  }));
  const tcpOkSet = new Set(epRes.filter((x) => x.ok).map((x) => x.key));
  const tcpOkScan = selectedScan.filter((n) => UDP_PROTOS.has(n.proto) || tcpOkSet.has(endpointKey(n)));
  let tcpFailedCount = 0;
  for (const n of selectedScan) {
    if (UDP_PROTOS.has(n.proto) || tcpOkSet.has(endpointKey(n))) continue;
    scanState.tested[nodeKey(n)] = nowSec;
    tcpFailedCount++;
  }
  log(`TCP 可达/UDP 候选 ${tcpOkScan.length}/${selectedScan.length}（TCP 淘汰 ${tcpFailedCount}，耗时 ${((Date.now() - tcpT0) / 1000).toFixed(1)}s）`);

  // 5) 最终代理测试（sing-box 批量 Clash API）+ 稳定性复测
  const hasSB = hasSingBox();
  if (SKIP_SING_BOX) {
    log("SKIP_SING_BOX=1：仅 TCP/直通结果，标记未验证");
  } else if (!hasSB) {
    log("未找到 sing-box：仅使用 TCP/直通结果（未做代理级验证）。请把 sing-box.exe 放到项目根目录或 bin/，或设置 SING_BOX。");
  } else {
    log(`使用 sing-box 批量测试（Clash API 单进程，并发 ${PROXY_TEST_CONCURRENCY}，超时 ${PROXY_TEST_TIMEOUT_MS}ms）...`);
  }

  let usable = [];
  let verifiedRan = false;
  let firstPassOkCount = 0;
  let skippedScanCount = 0;
  if (!SKIP_SING_BOX && hasSB) {
    verifiedRan = true;

    let directRes = [];
    if (directNodes.length) {
      log(`最终测试：直通节点 ${directNodes.length} 条（不筛选、不轮选、不 TCP 淘汰）...`);
      const r = await testNodesWithBatch(directNodes, {
        timeoutMs: PROXY_TEST_TIMEOUT_MS,
        concurrency: PROXY_TEST_CONCURRENCY,
        batchSize: BATCH_SIZE
      });
      directRes = r.results;
    }

    let scanRes = [];
    if (tcpOkScan.length) {
      log(`最终测试：轮选候选 ${tcpOkScan.length} 条（单轮时间预算 ${TIME_BUDGET_SECONDS}s）...`);
      const r = await testNodesWithBatch(tcpOkScan, {
        timeoutMs: PROXY_TEST_TIMEOUT_MS,
        concurrency: PROXY_TEST_CONCURRENCY,
        batchSize: BATCH_SIZE,
        deadline
      });
      scanRes = r.results;
      skippedScanCount = tcpOkScan.length - scanRes.length;
      const testedScanNodes = tcpOkScan.slice(0, scanRes.length);
      const stamp = Math.floor(Date.now() / 1000);
      for (const n of testedScanNodes) scanState.tested[nodeKey(n)] = stamp;
    }

    const allFirst = [...directRes, ...scanRes];
    const errCounts = new Map();
    for (const x of allFirst) {
      if (x.ok) continue;
      const k = `${x.node.proto}: ${String(x.error || "unknown").slice(0, 80)}`;
      errCounts.set(k, (errCounts.get(k) || 0) + 1);
    }
    if (errCounts.size) {
      const top = [...errCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
      log("代理测试失败原因 Top:", top.map(([k, v]) => `${v}x ${k}`));
    }
    const pass1 = allFirst.filter((x) => x.ok && (!x.ms || x.ms <= SLOWEST_ALLOWED_MS));
    firstPassOkCount = pass1.length;
    const directPass = directRes.filter((x) => x.ok && (!x.ms || x.ms <= SLOWEST_ALLOWED_MS)).length;
    const scanPass = scanRes.filter((x) => x.ok && (!x.ms || x.ms <= SLOWEST_ALLOWED_MS)).length;
    log(`首轮代理可用 ${pass1.length}/${allFirst.length} 条（直通 ${directPass}/${directRes.length}，扫描 ${scanPass}/${scanRes.length}，时间预算跳过 ${skippedScanCount}）`);

    let survivors = pass1.map((x) => ({ node: x.node, attempts: [x.ms || 0], successes: 1 }));
    for (let pass = 2; pass <= STABILITY_PASSES; pass++) {
      if (!survivors.length) break;
      log(`稳定性复测 ${pass}/${STABILITY_PASSES}（${survivors.length} 条）...`);
      const r = await testNodesWithBatch(survivors.map((s) => s.node), {
        timeoutMs: PROXY_TEST_TIMEOUT_MS,
        concurrency: PROXY_TEST_CONCURRENCY,
        batchSize: BATCH_SIZE
      });
      for (let i = 0; i < survivors.length; i++) {
        const x = r.results[i];
        if (x && x.ok && (!x.ms || x.ms <= SLOWEST_ALLOWED_MS)) {
          survivors[i].successes++;
          if (x.ms) survivors[i].attempts.push(x.ms);
        }
      }
    }
    usable = survivors
      .filter((s) => s.successes >= STABILITY_MIN_PASSES)
      .map((s) => ({ node: s.node, ms: medianMs(s.attempts), verified: true, passes: s.successes, attempts: s.attempts.length }));
    log(`稳定可用 ${usable.length} 条（要求 ${STABILITY_MIN_PASSES}/${STABILITY_PASSES} 轮通过，总耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s）`);
  } else {
    usable = [...directNodes, ...tcpOkScan].map((n) => ({ node: n, ms: 0, verified: false, passes: 0 }));
    log(`仅 TCP/直通结果 ${usable.length} 条（未验证代理可用性）`);
  }

  // 源贡献统计（本机实测稳定可用 + 本轮输出）
  const usableBySource = new Map();
  for (const x of usable) {
    const s = x.node.source || "unknown";
    usableBySource.set(s, (usableBySource.get(s) || 0) + 1);
  }
  for (const src of SOURCES) {
    const st = statFor(src.name);
    const u = usableBySource.get(src.name) || 0;
    st.lastUsable = u;
    st.totalUsable = (st.totalUsable || 0) + u;
    if (u > 0) st.lastUsableAt = nowISO();
  }
  writeSourceStats();
  const currentTop = Object.entries(sourceStats)
    .filter(([, s]) => (s.lastUsable || 0) > 0)
    .sort((a, b) => (b[1].lastUsable || 0) - (a[1].lastUsable || 0) || (b[1].totalUsable || 0) - (a[1].totalUsable || 0))
    .slice(0, 10);
  if (currentTop.length) {
    log("本轮源贡献:", currentTop.map(([n, s]) => `${n}=${s.lastUsable}${s.totalUsable ? `(累计${s.totalUsable})` : ""}`).join(" | "));
  }
  const cumulativeTop = Object.entries(sourceStats)
    .filter(([, s]) => (s.totalUsable || 0) > 0)
    .sort((a, b) => (b[1].totalUsable || 0) - (a[1].totalUsable || 0))
    .slice(0, 10);
  if (cumulativeTop.length) {
    log("累计源贡献 Top:", cumulativeTop.map(([n, s]) => `${n}=${s.totalUsable}`).join(" | "));
  }

  const saveLocalState = () => {
    writeJsonFile(scanStatePath, { updatedAt: nowISO(), tested: scanState.tested });
  };

  if (usable.length === 0) {
    const payload = {
      ok: false,
      error: "no usable",
      updatedAt: nowISO(),
      nodes: [],
      stats: {
        sources: SOURCES.length,
        okSources: okSources.length,
        links: totalLinks,
        parsed: parsed.length,
        deduped: deduped.length,
        directVerified: directNodes.length,
        scanned: selectedScan.length,
        tcpReachable: tcpOkScan.length,
        firstPassOk: firstPassOkCount,
        skippedByBudget: skippedScanCount,
        usable: 0,
        out: 0,
        security: securityStats
      }
    };
    fs.writeFileSync(path.join(DATA_DIR, "nodes.json"), JSON.stringify(payload, null, 2));
    fs.writeFileSync(path.join(DATA_DIR, "sub.txt"), "");
    fs.writeFileSync(path.join(DATA_DIR, "sub-base64.txt"), "");
    fs.writeFileSync(path.join(DATA_DIR, "nodes.js"), "window.__NODES_DATA__ = " + JSON.stringify(payload) + ";\n");
    if (verifiedRan) {
      writeJsonFile(verifiedCachePath, { updatedAt: nowISO(), nodes: [] });
    }
    saveLocalState();
    writeHeartbeat("no-usable");
    log("没有可用节点（本次检测未发现可连通/稳定节点），已写入空结果");
    return;
  }

  // 排序：已验证优先，其次置顶节点，再稳定通过次数/延迟/地区
  usable.sort((a, b) => {
    if (a.verified !== b.verified) return a.verified ? -1 : 1;
    if (!!a.node.pinned !== !!b.node.pinned) return a.node.pinned ? -1 : 1;
    if ((b.passes || 0) !== (a.passes || 0)) return (b.passes || 0) - (a.passes || 0);
    const am = a.ms || 999999;
    const bm = b.ms || 999999;
    if (am !== bm) return am - bm;
    return (a.node.pri ?? 99) - (b.node.pri ?? 99);
  });

  // 测速（仅对代理可用 + sing-box 可用时）
  if (ENABLE_SPEED && !SKIP_SING_BOX && hasSB && usable.length) {
    const speedTargets = Math.max(SPEED_TARGETS, LIMIT);
    log(`测速（并发 ${SPEED_CONCURRENCY}, ${SPEED_BYTES} bytes, 最多 ${speedTargets} 条）...`);
    const targets = usable.slice(0, speedTargets);
    const speeds = await mapConcurrent(targets, SPEED_CONCURRENCY, async (item) => {
      const cfg = nodeToSingBox(item.node);
      if (!cfg) return { ...item, mbps: 0 };
      const socksPort = 10800 + Math.floor(Math.random() * 40000);
      const proxyUrl = `socks5h://127.0.0.1:${socksPort}`;
      const outbound = buildOutbound(cfg);
      if (!outbound) return { ...item, mbps: 0 };
      const config = {
        log: { level: "error" },
        inbounds: [{ type: "socks", listen: "127.0.0.1", listen_port: socksPort, sniff: false }],
        outbounds: [outbound]
      };
      const tmpDir = fs.mkdtempSync(path.join(process.env.TMP || osTmp(), "sb-"));
      const cfgFile = path.join(tmpDir, "config.json");
      fs.writeFileSync(cfgFile, JSON.stringify(config));
      let proc = null;
      try {
        proc = spawn(singBoxPath, ["run", "-c", cfgFile], { stdio: "ignore", windowsHide: true });
        const readyStart = Date.now();
        while (Date.now() - readyStart < 2000) {
          const ok = await tcpProbe("127.0.0.1", socksPort, 300);
          if (ok) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        const r = await speedDownloadViaProxy(proxyUrl, PROXY_TEST_TIMEOUT_MS);
        return { ...item, mbps: r.ok ? r.mbps : 0, ok: r.ok, ms: r.ms };
      } catch {
        return { ...item, mbps: 0, ok: false };
      } finally {
        try { proc?.kill("SIGKILL"); } catch {}
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      }
    });
    // 把测速结果回写（速度优先，其次延迟，最后地区）
    const mbpsMap = new Map(speeds.map((s) => [s.node.raw, s.mbps || 0]));
    for (const item of usable) {
      item.mbps = mbpsMap.get(item.node.raw) || 0;
    }
    usable.sort((a, b) => {
      if (a.verified !== b.verified) return a.verified ? -1 : 1;
      if (!!a.node.pinned !== !!b.node.pinned) return a.node.pinned ? -1 : 1;
      if ((b.passes || 0) !== (a.passes || 0)) return (b.passes || 0) - (a.passes || 0);
      if (a.mbps !== b.mbps) return b.mbps - a.mbps;
      const am = a.ms || 999999;
      const bm = b.ms || 999999;
      if (am !== bm) return am - bm;
      return (a.node.pri ?? 99) - (b.node.pri ?? 99);
    });
    log("测速完成");
  } else {
    // 未测速：按延迟/地区排序
    usable.sort((a, b) => {
      if (a.verified !== b.verified) return a.verified ? -1 : 1;
      if (!!a.node.pinned !== !!b.node.pinned) return a.node.pinned ? -1 : 1;
      if ((b.passes || 0) !== (a.passes || 0)) return (b.passes || 0) - (a.passes || 0);
      const am = a.ms || 999999;
      const bm = b.ms || 999999;
      if (am !== bm) return am - bm;
      return (a.node.pri ?? 99) - (b.node.pri ?? 99);
    });
  }

  // 保存已验证据（用于下轮直通最终测试；保留最多 100 条稳定可用）
  if (verifiedRan) {
    const cacheNodes = usable.slice(0, 100).map((x) => ({
      raw: x.node.raw,
      name: x.node.name,
      source: x.node.source,
      pinned: !!x.node.pinned,
      lastVerifiedAt: nowISO(),
      latencyMs: x.ms || null,
      mbps: x.mbps || null
    }));
    writeJsonFile(verifiedCachePath, { updatedAt: nowISO(), nodes: cacheNodes });
  }
  saveLocalState();

  const outNodes = usable.slice(0, LIMIT).map(({ node, ms, verified, mbps, passes }) => ({
    proto: node.proto,
    host: node.host,
    port: node.port,
    name: node.name,
    region: node.region,
    flag: node.flag,
    source: node.source,
    pinned: !!node.pinned,
    insecure: false,
    repaired: !!node.repaired,
    verified: !!verified,
    passes: passes ?? null,
    latencyMs: typeof ms === "number" && ms > 0 ? ms : null,
    mbps: typeof mbps === "number" && mbps > 0 ? mbps : null,
    testedAt: nowISO(),
    raw: node.raw
  }));

  const payload = {
    ok: true,
    updatedAt: nowISO(),
    generatedBy: "check_nodes.mjs",
    limits: {
      limit: LIMIT,
      tcpTimeoutMs: TCP_TIMEOUT_MS,
      proxyTestTimeoutMs: PROXY_TEST_TIMEOUT_MS,
      slowestAllowedMs: SLOWEST_ALLOWED_MS,
      stabilityPasses: STABILITY_PASSES,
      stabilityMinPasses: STABILITY_MIN_PASSES
    },
    stats: {
      sources: fetched.length,
      okSources: okSources.length,
      links: totalLinks,
      parsed: parsed.length,
      deduped: deduped.length,
      directVerified: directNodes.length,
      scanned: selectedScan.length,
      tcpReachable: tcpOkScan.length,
      firstPassOk: firstPassOkCount,
      skippedByBudget: skippedScanCount,
      usable: usable.length,
      out: outNodes.length,
      security: securityStats
    },
    nodes: outNodes
  };

  const subText = outNodes.map((n) => n.raw).join("\n") + (outNodes.length ? "\n" : "");
  fs.writeFileSync(path.join(DATA_DIR, "nodes.json"), JSON.stringify(payload, null, 2));
  fs.writeFileSync(path.join(DATA_DIR, "sub.txt"), subText);
  fs.writeFileSync(path.join(DATA_DIR, "sub-base64.txt"), Buffer.from(subText, "utf8").toString("base64") + (outNodes.length ? "\n" : ""));
  // 供手机本地 file:// 打开时使用（fetch 在 file:// 下会被拦截，script 标签不会）
  fs.writeFileSync(
    path.join(DATA_DIR, "nodes.js"),
    "window.__NODES_DATA__ = " + JSON.stringify(payload) + ";\n"
  );
  writeHeartbeat("ok");

  log(`完成：输出 ${outNodes.length} 条，耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  log(JSON.stringify(outNodes.map((n) => ({ name: n.name, region: n.region, proto: n.proto, passes: n.passes, latencyMs: n.latencyMs, mbps: n.mbps })), null, 2));
}


import { pathToFileURL } from "node:url";
const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  main().catch((e) => {
    console.error("[check] fatal:", e);
    process.exitCode = 1;
  });
}

export { parseNode, securityFilter, sanitizeNodes, repairNodeSecurity, dedupe, tcpProbe, nodeToSingBox, buildOutbound, extractLinks, resolveSingBoxPath, hasSingBox, singBoxRoundTrip };
