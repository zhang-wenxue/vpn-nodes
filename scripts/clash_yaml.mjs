// 无依赖的 Clash/Mihomo YAML 代理列表提取器。
// 只解析顶层 proxies: 列表，并把常见协议转成标准 URI，供 check_nodes.mjs 复用。

function parseScalar(v) {
  let s = String(v ?? "").trim();
  if (!s) return "";
  if (s.length >= 2) {
    if (s[0] === '"' && s[s.length - 1] === '"') {
      try { return JSON.parse(s); } catch { return s.slice(1, -1); }
    }
    if (s[0] === "'" && s[s.length - 1] === "'") {
      return s.slice(1, -1).replace(/''/g, "'");
    }
  }
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null" || s === "~") return null;
  return s;
}

function splitTopLevel(str, sep) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let quote = "";
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === "\\" && quote === '"') { i++; continue; }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "{" || ch === "[" || ch === "(") { depth++; continue; }
    if (ch === "}" || ch === "]" || ch === ")") { depth--; continue; }
    if (ch === sep && depth === 0) {
      parts.push(str.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(str.slice(start));
  return parts;
}

function splitKeyValue(str) {
  let depth = 0;
  let quote = "";
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === "\\" && quote === '"') { i++; continue; }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "{" || ch === "[" || ch === "(") { depth++; continue; }
    if (ch === "}" || ch === "]" || ch === ")") { depth--; continue; }
    if (ch === ":" && depth === 0) return [str.slice(0, i), str.slice(i + 1)];
  }
  return null;
}

function parseFlow(str) {
  const s = String(str ?? "").trim();
  if (s.startsWith("{") && s.endsWith("}")) {
    const obj = {};
    const inner = s.slice(1, -1).trim();
    if (!inner) return obj;
    for (const part of splitTopLevel(inner, ",")) {
      const kv = splitKeyValue(part);
      if (!kv) continue;
      let k = kv[0].trim();
      if ((k.startsWith('"') && k.endsWith('"')) || (k.startsWith("'") && k.endsWith("'"))) k = k.slice(1, -1);
      obj[k.toLowerCase()] = parseFlow(kv[1]);
    }
    return obj;
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ",").map((x) => parseFlow(x));
  }
  return parseScalar(s);
}

function flattenInto(obj, prefix, out) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k.toLowerCase()}` : k.toLowerCase();
    if (v && typeof v === "object" && !Array.isArray(v)) flattenInto(v, key, out);
    else out[key] = v;
  }
}

function parseBlockItem(item, itemIndent) {
  const flat = {};
  const first = String(item.firstRest || "").trim();
  if (first.startsWith("{")) {
    flattenInto(parseFlow(first), "", flat);
    return flat;
  }

  const entries = [];
  if (first) entries.push({ indent: itemIndent + 2, text: first });
  for (const line of item.lines) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    entries.push({ indent: line.length - line.trimStart().length, text: t });
  }

  const stack = [{ indent: -1, path: [] }];
  for (const e of entries) {
    if (e.text.startsWith("- ")) {
      while (stack.length > 1 && e.indent < stack[stack.length - 1].indent) stack.pop();
      const top = stack[stack.length - 1];
      const key = top.path.join(".");
      if (!Array.isArray(flat[key])) flat[key] = [];
      flat[key].push(parseFlow(e.text.slice(2).trim()));
      continue;
    }
    const ci = e.text.indexOf(":");
    if (ci === -1) continue;
    let k = e.text.slice(0, ci).trim();
    if ((k.startsWith('"') && k.endsWith('"')) || (k.startsWith("'") && k.endsWith("'"))) k = k.slice(1, -1);
    const v = e.text.slice(ci + 1).trim();
    while (stack.length > 1 && e.indent <= stack[stack.length - 1].indent) stack.pop();
    const parent = stack[stack.length - 1];
    const path = [...parent.path, k.toLowerCase()];
    if (!v) {
      stack.push({ indent: e.indent, path });
      continue;
    }
    const val = v.startsWith("{") || v.startsWith("[") ? parseFlow(v) : parseScalar(v);
    if (val && typeof val === "object" && !Array.isArray(val)) flattenInto(val, path.join("."), flat);
    else flat[path.join(".")] = val;
  }
  return flat;
}

export function parseClashProxies(text) {
  const lines = String(text || "").replace(/^\uFEFF/, "").replace(/\r/g, "").split("\n");
  const start = lines.findIndex((l) => /^proxies\s*:/.test(l));
  if (start === -1) return [];
  const after = lines[start].replace(/^proxies\s*:/, "").trim();
  if (after && !after.startsWith("#")) {
    // 行内 flow 格式：proxies: [{...}, ...]
    const val = parseFlow(after);
    if (Array.isArray(val)) return val.filter((x) => x && typeof x === "object");
    return [];
  }

  const block = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^[A-Za-z0-9_.-]+\s*:/.test(line)) break;
    block.push(line);
  }

  const items = [];
  let cur = null;
  let itemIndent = null;
  for (const line of block) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const m = line.match(/^(\s*)-\s*(.*)$/);
    if (m && (itemIndent === null || m[1].length === itemIndent)) {
      if (cur) items.push(cur);
      itemIndent = m[1].length;
      cur = { firstRest: m[2], lines: [] };
    } else if (cur) {
      cur.lines.push(line);
    }
  }
  if (cur) items.push(cur);

  return items.map((it) => parseBlockItem(it, itemIndent || 0));
}

function str(v) { return v === undefined || v === null ? "" : String(v).trim(); }
function truthy(v) { return v === true || v === 1 || ["1", "true", "yes", "on"].includes(String(v ?? "").toLowerCase()); }
function hostForUri(h) { return h.includes(":") && !h.startsWith("[") ? `[${h}]` : h; }
function enc(v) { return encodeURIComponent(String(v ?? "")); }
function cleanName(s) { return String(s || "").replace(/[\r\n#]+/g, " ").trim(); }

function query(obj) {
  const parts = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null || v === "") continue;
    parts.push(`${encodeURIComponent(k)}=${enc(v)}`);
  }
  return parts.length ? `?${parts.join("&")}` : "";
}

function readWs(p) {
  const path = str(p["ws-opts.path"] || p["ws-path"] || "/") || "/";
  const host = str(
    p["ws-opts.headers.host"] || p["ws-opts.headers.Host"] ||
    p["ws-headers.host"] || p["ws-headers.Host"] || ""
  );
  return { path, host };
}
function readGrpc(p) {
  return str(
    p["grpc-opts.grpc-service-name"] || p["grpc-opts.service-name"] ||
    p["grpc-opts.grpc-service-name"] || ""
  );
}
function readSni(p, fallbackHost) {
  return str(p.sni || p.servername || p["tls-server-name"] || p.peer || fallbackHost || "");
}
function readNet(p) {
  const net = str(p.network || "tcp").toLowerCase();
  // sing-box outbound 当前仅实现这些传输；其余（h2/xhttp/splithttp/kcp）直接跳过，避免必然失败
  if (!net || net === "tcp" || net === "ws" || net === "grpc" || net === "httpupgrade") return net || "tcp";
  return "";
}

function toUri(p) {
  const type = str(p.type).toLowerCase();
  const server = str(p.server);
  const port = str(p.port);
  if (!server || !port || !/^\d{1,5}$/.test(port)) return null;
  const hostPort = `${hostForUri(server)}:${port}`;
  const name = encodeURIComponent(cleanName(p.name || `${type} ${server}:${port}`));
  const skip = truthy(p["skip-cert-verify"]) || truthy(p.insecure) || truthy(p["allow-insecure"]);
  const sni = readSni(p, server);
  const net = readNet(p);
  const ws = readWs(p);
  const grpcName = readGrpc(p);
  const fp = str(p["client-fingerprint"] || p.fingerprint || "");
  const path = net === "ws" || net === "httpupgrade" ? ws.path : (net === "grpc" ? grpcName : str(p.path || ""));
  const hostHeader = net === "ws" || net === "httpupgrade" ? ws.host : str(p.host || p["http-opts.headers.host"] || "");

  if (type === "vmess") {
    if (!net) return null;
    const uuid = str(p.uuid);
    if (!uuid) return null;
    const tls = truthy(p.tls);
    const obj = {
      v: "2",
      ps: cleanName(p.name || `${server}:${port}`),
      add: server,
      port: Number(port),
      id: uuid,
      aid: str(p.alterid || p.alterId || 0) || "0",
      scy: str(p.cipher || "auto") || "auto",
      net: net === "httpupgrade" ? "ws" : net,
      type: "none",
      host: hostHeader,
      path,
      tls: tls ? "tls" : "",
      sni: tls ? sni : ""
    };
    return "vmess://" + Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
  }

  if (type === "vless") {
    if (!net) return null;
    const uuid = str(p.uuid);
    if (!uuid) return null;
    const pbk = str(p["reality-opts.public-key"] || p["reality-opts.publicKey"] || "");
    const sid = str(p["reality-opts.short-id"] || p["reality-opts.shortId"] || "");
    const security = pbk ? "reality" : (truthy(p.tls) ? "tls" : "none");
    const flow = str(p.flow || "");
    const q = query({
      encryption: "none",
      security,
      sni: security === "none" ? "" : sni,
      fp: security === "none" ? "" : (fp || (security === "reality" ? "chrome" : "")),
      pbk,
      sid,
      flow,
      type: net,
      path,
      host: hostHeader,
      serviceName: net === "grpc" ? grpcName : "",
      allowInsecure: skip ? "1" : ""
    });
    return `vless://${enc(uuid)}@${hostPort}${q}#${name}`;
  }

  if (type === "trojan") {
    if (!net) return null;
    const password = str(p.password);
    if (!password) return null;
    const q = query({
      security: "tls",
      sni,
      fp,
      type: net,
      path,
      host: hostHeader,
      serviceName: net === "grpc" ? grpcName : "",
      allowInsecure: skip ? "1" : ""
    });
    return `trojan://${enc(password)}@${hostPort}${q}#${name}`;
  }

  if (type === "ss" || type === "shadowsocks") {
    const method = str(p.cipher || p.method);
    const password = str(p.password);
    if (!method || !password) return null;
    // 带插件的 ss 当前 sing-box 配置生成未支持，跳过
    if (str(p.plugin)) return null;
    const b64 = Buffer.from(`${method}:${password}`, "utf8").toString("base64");
    return `ss://${b64}@${hostPort}#${name}`;
  }

  if (type === "hysteria2" || type === "hy2") {
    const password = str(p.password || p.auth);
    if (!password) return null;
    const q = query({ sni, insecure: skip ? "1" : "" });
    return `hysteria2://${enc(password)}@${hostPort}${q}#${name}`;
  }

  if (type === "tuic") {
    const uuid = str(p.uuid);
    const password = str(p.password);
    if (!uuid) return null;
    const q = query({ sni, insecure: skip ? "1" : "", alpn: "h3" });
    return `tuic://${enc(uuid)}${password ? ":" + enc(password) : ""}@${hostPort}${q}#${name}`;
  }

  if (type === "anytls") {
    const password = str(p.password);
    if (!password) return null;
    const q = query({ sni, insecure: skip ? "1" : "", fp });
    return `anytls://${enc(password)}@${hostPort}${q}#${name}`;
  }

  return null;
}

export function clashYamlToLinks(text) {
  const out = [];
  const seen = new Set();
  try {
    for (const p of parseClashProxies(text)) {
      const uri = toUri(p);
      if (!uri) continue;
      const key = uri.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(uri);
      if (out.length >= 20000) break;
    }
  } catch {
    // 畸形 YAML 直接忽略
  }
  return out;
}
