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
 *   node scripts/check_nodes.mjs --limit 10
 *   node scripts/check_nodes.mjs --limit 10 --no-speed
 *
 * 环境变量（可选）：
 *   INPUT_DIR              输出目录（默认 ./data）
 *   MAX_CANDIDATES         最大候选数（默认 800）
 *   TRUSTED_SHARE          精选源候选占比（默认 0.35）
 *   UDP_SHARE              UDP 协议候选占比上限（默认 0.1）
 *   TCP_CONCURRENCY        TCP 探测并发（默认 64）
 *   TCP_TIMEOUT_MS         TCP 超时（默认 2000）
 *   PROXY_TEST_CONCURRENCY 代理测试并发（默认 16）
 *   PROXY_TEST_TIMEOUT_MS  代理测试超时（默认 5000）
 *   SLOWEST_ALLOWED_MS     超过此延迟视为不可用（默认 4500）
 *   SKIP_SING_BOX=1        跳过代理测试，只做 TCP 探测
 *   SPEED_BYTES            测速字节数（默认 512KB，仅在 --speed 时生效）
 *   SPEED_CONCURRENCY      测速并发（默认 4）
 *   ENABLE_SPEED=1         开启代理内下载测速（默认开启，仅对前 10 个通的做）
 *
 * 输出：
 *   data/nodes.json  （供前端读取）
 *   data/sub.txt     （纯节点链接，换行分隔）
 */

import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { clashYamlToLinks } from "./clash_yaml.mjs";

const ROOT = process.cwd();
const DATA_DIR = process.env.INPUT_DIR || path.join(ROOT, "data");

const LIMIT = Number(getFlag("--limit", 20));
const NO_SPEED = process.argv.includes("--no-speed");
const ENABLE_SPEED = process.env.ENABLE_SPEED === "1" || !NO_SPEED;
const SKIP_SING_BOX = process.env.SKIP_SING_BOX === "1";

const MAX_CANDIDATES = Number(process.env.MAX_CANDIDATES || 800);
const TRUSTED_SHARE = Number(process.env.TRUSTED_SHARE || 0.35);
const UDP_SHARE = Number(process.env.UDP_SHARE || 0.1);
const FETCH_CONCURRENCY = Number(process.env.FETCH_CONCURRENCY || 6);
const TCP_CONCURRENCY = Number(process.env.TCP_CONCURRENCY || 64);
const TCP_TIMEOUT_MS = Number(process.env.TCP_TIMEOUT_MS || 2000);
const PROXY_TEST_CONCURRENCY = Number(process.env.PROXY_TEST_CONCURRENCY || 16);
const PROXY_TEST_TIMEOUT_MS = Number(process.env.PROXY_TEST_TIMEOUT_MS || 5000);
const SLOWEST_ALLOWED_MS = Number(process.env.SLOWEST_ALLOWED_MS || 4500);
const SPEED_CONCURRENCY = Number(process.env.SPEED_CONCURRENCY || 4);
const SPEED_BYTES = Number(process.env.SPEED_BYTES || 512 * 1024);
const SPEED_TARGETS = Number(process.env.SPEED_TARGETS || 10);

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

  if (/[?&](allowInsecure|insecure|skip[-_]?cert[-_]?verify|allow_insecure)=1/i.test("?" + query)) insecure = true;
  if (/allowInsecure"?\s*[:=]\s*"?1"?/i.test(original)) insecure = true;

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

function securityFilter(nodes) {
  return nodes.filter((n) => {
    if (!n.host || !n.port || !n.raw) return false;
    if (isPrivateHost(n.host)) return false;
    const p = parseInt(n.port, 10);
    if (!p || p < 1 || p > 65535) return false;
    if (!/^[a-zA-Z0-9.\-_:]+$/.test(n.host)) return false;
    if (/^(example\.com|test\.com)$/i.test(n.host)) return false;
    return true;
  });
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
      { encoding: "utf8" });
    if (r.status === 0 && r.stdout) {
      const found = r.stdout.trim().split(/\r?\n/)[0].trim();
      if (found && fs.existsSync(found)) return found;
    }
  } catch {}

  // last resort: "sing-box" as command name
  try {
    const r = spawnSync(process.platform === "win32" ? "where" : "which", ["sing-box"], { encoding: "utf8" });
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
    const r = spawnSync(singBoxPath, ["version"], { stdio: "ignore" });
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
      out.tls = { enabled: true, server_name: cfg.sni || cfg.host, insecure: !!cfg.insecure };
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
        insecure: !!cfg.insecure,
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
      out.tls = { enabled: true, server_name: cfg.sni || cfg.host, insecure: !!cfg.insecure };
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
      tls: { enabled: true, server_name: cfg.sni || cfg.host, insecure: !!cfg.insecure }
    };
  }

  if (cfg.proto === "tuic") {
    return {
      ...common,
      type: "tuic",
      uuid: cfg.user || "",
      password: cfg.password || "",
      tls: { enabled: true, server_name: cfg.sni || cfg.host, insecure: !!cfg.insecure }
    };
  }

  if (cfg.proto === "anytls") {
    return {
      ...common,
      type: "anytls",
      password: cfg.password || cfg.user || "",
      tls: { enabled: true, server_name: cfg.sni || cfg.host, insecure: !!cfg.insecure }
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
      child = spawn("curl", args, { stdio: ["ignore", outFd, errFd] });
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
    proc = spawn(singBoxPath, ["run", "-c", cfgFile], { stdio: ["ignore", "ignore", errFd] });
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

/* ---------------- 主流程 ---------------- */

async function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const startedAt = Date.now();

  log(`抓取 ${SOURCES.length} 个源...`);
  const tFetch = Date.now();
  const fetched = await mapConcurrent(SOURCES, FETCH_CONCURRENCY, async (src) => {
    const r = await fetchSource(src);
    if (!r.ok) return { name: src.name, ok: false, links: 0, error: r.error || "fetch-failed", trusted: !!src.trusted };
    const links = src.format === "clash" ? clashYamlToLinks(r.text) : extractLinks(r.text);
    return { name: src.name, ok: true, links: links.length, url: r.url, _links: links, trusted: !!src.trusted };
  });

  const okSources = fetched.filter((s) => s.ok && s.links > 0);
  const totalLinks = fetched.reduce((a, s) => a + (s.links || 0), 0);
  log(`源成功 ${okSources.length}/${SOURCES.length}，提取 ${totalLinks} 条链接（耗时 ${((Date.now() - tFetch) / 1000).toFixed(1)}s）`);
  const failedSources = fetched.filter((s) => !s.ok || s.links === 0);
  if (failedSources.length) {
    log(`失败/空源 ${failedSources.length} 个: ` + failedSources.map((s) => `${s.name}(${s.ok ? "0 links" : String(s.error || "error").slice(0, 60)})`).join(" | "));
  }

  if (okSources.length === 0) {
    const payload = { ok: false, error: "all sources failed", updatedAt: nowISO(), nodes: [], stats: { sources: SOURCES.length, okSources: 0, links: 0, parsed: 0, deduped: 0, tcpReachable: 0, usable: 0, out: 0 } };
    fs.writeFileSync(path.join(DATA_DIR, "nodes.json"), JSON.stringify(payload, null, 2));
    fs.writeFileSync(path.join(DATA_DIR, "sub.txt"), "");
    fs.writeFileSync(path.join(DATA_DIR, "sub-base64.txt"), "");
    fs.writeFileSync(path.join(DATA_DIR, "nodes.js"), "window.__NODES_DATA__ = " + JSON.stringify(payload) + ";\n");
    log("全部源不可用，已写入空结果");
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

  const safe = securityFilter(parsed);
  const deduped = dedupe(safe);

  // 置顶节点：来源已删除但本地仍可用的节点，始终进入候选池并优先保留
  const pinnedPath = path.join(DATA_DIR, "pinned.txt");
  if (fs.existsSync(pinnedPath)) {
    const pinnedLinks = extractLinks(fs.readFileSync(pinnedPath, "utf8"));
    const byKey = new Map(deduped.map((n) => [`${n.host.toLowerCase()}:${n.port}:${n.proto}`, n]));
    let addedPinned = 0;
    let mergedPinned = 0;
    for (const link of pinnedLinks) {
      const pn = parseNode(link, "pinned");
      if (!pn || !securityFilter([pn]).length) continue;
      const k = `${pn.host.toLowerCase()}:${pn.port}:${pn.proto}`;
      if (byKey.has(k)) {
        const ex = byKey.get(k);
        if (!ex.pinned) { ex.pinned = true; ex.trusted = true; mergedPinned++; }
      } else {
        pn.pinned = true;
        pn.trusted = true;
        byKey.set(k, pn);
        deduped.push(pn);
        addedPinned++;
      }
    }
    log(`置顶节点 ${pinnedLinks.length} 条（新增 ${addedPinned}，复用 ${mergedPinned}）`);
  }
  log(`安全清洗+去重后 ${deduped.length} 条`);

  // 近大陆优先：先按地区优先级排序，再取候选池；置顶节点单独保底
  const pinnedNodes = deduped.filter((n) => n.pinned);
  const preferred = deduped
    .filter((n) => !n.pinned && PREFERRED_REGIONS.has(n.region))
    .sort((a, b) => (a.pri ?? 99) - (b.pri ?? 99) || a.proto.localeCompare(b.proto));
  const others = deduped
    .filter((n) => !n.pinned && !PREFERRED_REGIONS.has(n.region))
    .sort((a, b) => (a.pri ?? 99) - (b.pri ?? 99));

  // 按 (地区, 协议) 分桶轮询抽样，避免候选全挤在同一地区/协议
  function pickCandidates(list, limit) {
    const buckets = new Map();
    const hash = (s) => {
      let h = 2166136261;
      for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
      return h >>> 0;
    };
    for (const n of list) {
      const key = `${n.region || "??"}|${n.proto}`;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(n);
    }
    // 每个桶内按 host 哈希排序打散，避免每次只测到最前面同一批死节点
    for (const arr of buckets.values()) arr.sort((a, b) => hash(a.host + ":" + a.port) - hash(b.host + ":" + b.port));
    const keys = [...buckets.keys()].sort((a, b) => {
      const pa = REGION_PRIORITY[a.split("|")[0]] ?? 99;
      const pb = REGION_PRIORITY[b.split("|")[0]] ?? 99;
      return pa - pb || a.localeCompare(b);
    });
    const queues = keys.map((k) => buckets.get(k));
    const out = [];
    while (out.length < limit) {
      let added = false;
      for (const q of queues) {
        if (!q.length) continue;
        out.push(q.shift());
        added = true;
        if (out.length >= limit) return out;
      }
      if (!added) break;
    }
    return out;
  }

  const nodeKey = (n) => `${n.host}:${n.port}:${n.proto}`;
  // hysteria2/tuic/wireguard 走 UDP：TCP 探测会误杀，直接放行给代理测试；
  // 但免费 UDP 节点失败率极高，候选池里限制其占比，把名额留给 TCP 可验证节点。
  const UDP_PROTOS = new Set(["hysteria2", "hy2", "tuic", "wireguard"]);
  const pickWithTrusted = (list, limit) => {
    if (limit <= 0 || !list.length) return [];
    const trusted = list.filter((n) => n.trusted);
    const tQuota = Math.min(trusted.length, Math.floor(limit * TRUSTED_SHARE));
    const picked = tQuota > 0 ? pickCandidates(trusted, tQuota) : [];
    const pickedKeys = new Set(picked.map(nodeKey));
    const rest = list.filter((n) => !pickedKeys.has(nodeKey(n)));
    return picked.concat(pickCandidates(rest, limit - picked.length));
  };

  const trustedPreferred = preferred.filter((n) => n.trusted);
  const preferredNonUdp = preferred.filter((n) => !UDP_PROTOS.has(n.proto));
  const preferredUdp = preferred.filter((n) => UDP_PROTOS.has(n.proto));
  let candidates = pinnedNodes.slice(0, MAX_CANDIDATES);
  const pinnedCount = candidates.length;
  const budget = MAX_CANDIDATES - pinnedCount;
  const udpQuota = Math.min(preferredUdp.length, Math.floor(budget * UDP_SHARE));
  let picked = pickWithTrusted(preferredNonUdp, budget - udpQuota);
  if (picked.length < budget && preferredUdp.length) {
    picked = picked.concat(pickWithTrusted(preferredUdp, budget - picked.length));
  }
  if (preferred.length < LIMIT && picked.length < budget) {
    const pickedKeys = new Set(picked.map(nodeKey));
    const restOthers = others.filter((n) => !pickedKeys.has(nodeKey(n)));
    picked = picked.concat(pickWithTrusted(restOthers, budget - picked.length));
  }
  candidates = candidates.concat(picked);
  const udpCount = candidates.filter((n) => UDP_PROTOS.has(n.proto)).length;
  const trustedCount = candidates.filter((n) => n.trusted).length;
  log(`候选 ${candidates.length} 条（置顶 ${pinnedCount}，近大陆 ${preferred.length} / 其他 ${others.length}，其中精选 ${trustedPreferred.length} 入池 ${trustedCount}，UDP ${udpCount} 条）`);

  log(`TCP 探测（并发 ${TCP_CONCURRENCY}, 超时 ${TCP_TIMEOUT_MS}ms）...`);
  const tcp = await mapConcurrent(candidates, TCP_CONCURRENCY, async (n) => ({
    n,
    ok: UDP_PROTOS.has(n.proto) ? true : await tcpProbe(n.host, n.port, TCP_TIMEOUT_MS)
  }));
  const tcpOk = tcp.filter((x) => x.ok).map((x) => x.n);
  log(`TCP 可达/UDP 候选 ${tcpOk.length} 条（其中 UDP 类 ${tcpOk.filter((n) => UDP_PROTOS.has(n.proto)).length} 条，耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s）`);

  const hasSB = hasSingBox();
  if (SKIP_SING_BOX) {
    log("SKIP_SING_BOX=1：仅 TCP 探测，结果将标记未验证");
  } else if (!hasSB) {
    log("未找到 sing-box：将使用 TCP 可达结果（未做代理级验证）。可把 sing-box.exe 放到 vpn-nodes-app/ 或 bin/ 目录，或设置 SING_BOX 环境变量。");
  } else {
    log(`使用 sing-box: ${singBoxPath}`);
  }

  let usable = [];
  if (!SKIP_SING_BOX && hasSB) {
    log(`代理测试（并发 ${PROXY_TEST_CONCURRENCY}, 超时 ${PROXY_TEST_TIMEOUT_MS}ms）...`);
    const tests = await mapConcurrent(tcpOk, PROXY_TEST_CONCURRENCY, async (n) => ({ n, r: await singBoxRoundTrip(n, PROXY_TEST_TIMEOUT_MS) }));
    const errCounts = new Map();
    for (const x of tests) {
      if (x.r.ok) continue;
      const k = `${x.n.proto}: ${x.r.error || "unknown"}`;
      errCounts.set(k, (errCounts.get(k) || 0) + 1);
    }
    if (errCounts.size) {
      const top = [...errCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
      log("代理测试失败原因 Top:", top.map(([k, v]) => `${v}x ${k}`));
    }
    usable = tests
      .filter((x) => x.r.ok)
      .map((x) => ({ node: x.n, ms: x.r.ms, verified: true }))
      .filter((x) => !x.ms || x.ms <= SLOWEST_ALLOWED_MS);
    log(`代理可用 ${usable.length} 条（超时阈值 ${SLOWEST_ALLOWED_MS}ms，耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s）`);
  } else {
    usable = tcpOk.map((n) => ({ node: n, ms: 0, verified: false }));
    log(`仅 TCP 可达 ${usable.length} 条（未验证代理可用性）`);
  }

  if (usable.length === 0) {
    const payload = {
      ok: false,
      error: "no usable",
      updatedAt: nowISO(),
      nodes: [],
      stats: {
        sources: SOURCES.length,
        okSources: okSources.length,
        links: parsed.length,
        parsed: parsed.length,
        deduped: deduped.length,
        tcpReachable: tcpOk.length,
        usable: 0,
        out: 0
      }
    };
    fs.writeFileSync(path.join(DATA_DIR, "nodes.json"), JSON.stringify(payload, null, 2));
    fs.writeFileSync(path.join(DATA_DIR, "sub.txt"), "");
    fs.writeFileSync(path.join(DATA_DIR, "sub-base64.txt"), "");
    fs.writeFileSync(path.join(DATA_DIR, "nodes.js"), "window.__NODES_DATA__ = " + JSON.stringify(payload) + ";\n");
    log("没有可用节点（本次检测未发现可连通节点），已写入空结果");
    return;
  }

  // 排序：已验证优先，其次置顶节点，最后延迟/地区
  usable.sort((a, b) => {
    if (a.verified !== b.verified) return a.verified ? -1 : 1;
    if (!!a.node.pinned !== !!b.node.pinned) return a.node.pinned ? -1 : 1;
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
      const tmpDir = fs.mkdtempSync(path.join(process.env.TMP || "/tmp", "sb-"));
      const cfgFile = path.join(tmpDir, "config.json");
      fs.writeFileSync(cfgFile, JSON.stringify(config));
      let proc = null;
      try {
        proc = spawn(singBoxPath, ["run", "-c", cfgFile], { stdio: "ignore" });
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
      const am = a.ms || 999999;
      const bm = b.ms || 999999;
      if (am !== bm) return am - bm;
      return (a.node.pri ?? 99) - (b.node.pri ?? 99);
    });
  }

  const outNodes = usable.slice(0, LIMIT).map(({ node, ms, verified, mbps }) => ({
    proto: node.proto,
    host: node.host,
    port: node.port,
    name: node.name,
    region: node.region,
    flag: node.flag,
    source: node.source,
    pinned: !!node.pinned,
    insecure: !!node.insecure,
    verified: !!verified,
    latencyMs: typeof ms === "number" && ms > 0 ? ms : null,
    mbps: typeof mbps === "number" && mbps > 0 ? mbps : null,
    testedAt: nowISO(),
    raw: node.raw
  }));

  const payload = {
    ok: true,
    updatedAt: nowISO(),
    generatedBy: "check_nodes.mjs",
    limits: { limit: LIMIT, tcpTimeoutMs: TCP_TIMEOUT_MS, proxyTestTimeoutMs: PROXY_TEST_TIMEOUT_MS, slowestAllowedMs: SLOWEST_ALLOWED_MS },
    stats: {
      sources: fetched.length,
      okSources: okSources.length,
      links: totalLinks,
      parsed: parsed.length,
      deduped: deduped.length,
      tcpReachable: tcpOk.length,
      usable: usable.length,
      out: outNodes.length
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

  log(`完成：输出 ${outNodes.length} 条，耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  log(JSON.stringify(outNodes.map((n) => ({ name: n.name, region: n.region, proto: n.proto, latencyMs: n.latencyMs, mbps: n.mbps })), null, 2));
}

import { pathToFileURL } from "node:url";
const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  main().catch((e) => {
    console.error("[check] fatal:", e);
    process.exitCode = 1;
  });
}

export { parseNode, securityFilter, dedupe, tcpProbe, nodeToSingBox, buildOutbound, extractLinks, resolveSingBoxPath, hasSingBox, singBoxRoundTrip };
