// Gemini API 本地代理（任务单 K9）。以系统用户 keyproxy 运行，只有它读得到真 key。
// agy 以另一个用户运行，拿假 key，请求发到 127.0.0.1，由这里换成真 key 转发到 Google。
// 不记录请求或回答正文；只统计请求数和 token 数。
//
// 费用硬上限（Codex X7）：转发前按「输入估算 + 输出上限 + 思考预留」预留额度，
// 已用 + 在途预留 + 本次预留 > 上限就拒绝；回答结束后按实际 usage 结算，取不到 usage 就按预留计。
// 单线程事件循环里预留是同步完成的，并发请求不会看到旧值。
//
// 用法：node gemini-proxy.mjs --key-file <0600 文件> [--canary-file <0600 文件>] --port 8787
//        --usage-file <json> [--max-requests 60] [--max-tokens 1500000]
//        [--max-output 16384] [--thinking-reserve 32768]
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { pathToFileURL } from "node:url";

export const UPSTREAM_HOST = "generativelanguage.googleapis.com";
const PATH_OK = /^\/(v1|v1beta|v1alpha)\/[A-Za-z0-9._:/-]*$/;
const MAX_BODY = 8 * 1024 * 1024;
const DROP = new Set([
  "host",
  "x-goog-api-key",
  "authorization",
  "connection",
  "content-length",
  "accept-encoding",
  "transfer-encoding",
]);

// 从一段 JSON 或 SSE 文本里找 usageMetadata，取最后一次出现的总数（流式回答里是累计值）。
export function lastUsage(text) {
  let total = null;
  const re = /"usageMetadata"\s*:\s*\{[^{}]*\}/g;
  for (const m of text.matchAll(re)) {
    try {
      const u = JSON.parse(m[0].slice(m[0].indexOf("{")));
      const t = Number.isSafeInteger(u.totalTokenCount)
        ? u.totalTokenCount
        : (u.promptTokenCount ?? 0) +
          (u.candidatesTokenCount ?? 0) +
          (u.thoughtsTokenCount ?? 0);
      if (Number.isSafeInteger(t) && t >= 0) total = t;
    } catch {}
  }
  return total;
}

// 输入 token 的保守上界：按 UTF-8 字节数的一半估（英文约 4 字节 / token，中文约 3 字节 / token）。
export const estimateInput = (bytes) => Math.ceil(bytes / 2);

// 把 generationConfig.maxOutputTokens 压到上限以内。
export function capOutput(json, maxOutput) {
  json.generationConfig ??= {};
  const g = json.generationConfig;
  const asked = Number.isSafeInteger(g.maxOutputTokens)
    ? g.maxOutputTokens
    : maxOutput;
  g.maxOutputTokens = Math.min(asked, maxOutput);
  return json;
}

export function createProxy({
  key,
  limits,
  usageFile,
  request = https.request,
  upstreamHost = UPSTREAM_HOST,
  upstreamPort = 443,
}) {
  if (!key || typeof key !== "string") throw Error("key required");
  const maxOutput = limits.maxOutput ?? 16384;
  const thinking = limits.thinkingReserve ?? 32768;
  const stats = {
    requests: 0,
    rejected: 0,
    tokens: 0,
    inflight: 0,
    unknownUsage: 0,
    overruns: 0,
  };
  const save = () => {
    if (usageFile) writeFileSync(usageFile, JSON.stringify(stats));
  };
  save();
  const server = http.createServer((req, res) => {
    const deny = (code, msg) => {
      stats.rejected++;
      save();
      if (res.headersSent) return res.end();
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code, message: msg } }));
    };
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (
      !["GET", "POST"].includes(req.method ?? "") ||
      !PATH_OK.test(url.pathname)
    )
      return deny(403, "proxy: path not allowed");
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c);
    });
    req.on("end", () => {
      try {
        handle();
      } catch {
        deny(400, "proxy: bad request"); // 任何单个请求的异常都只拒绝它自己，不让代理退出
      }
    });
    const handle = () => {
      if (size > MAX_BODY) return deny(413, "proxy: body too large");
      let body = Buffer.concat(chunks);
      let reserve = 0;
      if (req.method === "POST") {
        let json;
        try {
          json = JSON.parse(body.toString("utf8") || "null");
        } catch {}
        const obj = (v) => v && typeof v === "object" && !Array.isArray(v);
        if (!obj(json)) return deny(400, "proxy: body must be a JSON object");
        if (json.generationConfig !== undefined && !obj(json.generationConfig))
          return deny(400, "proxy: generationConfig must be an object"); // Codex X8
        body = Buffer.from(JSON.stringify(capOutput(json, maxOutput)));
        reserve = estimateInput(body.length) + maxOutput + thinking;
      }
      // 以下到转发之间没有 await：预留是原子的
      if (stats.requests >= limits.maxRequests)
        return deny(429, "proxy: request cap reached");
      if (stats.tokens + stats.inflight + reserve > limits.maxTokens)
        return deny(429, "proxy: token cap reached");
      stats.requests++;
      stats.inflight += reserve;
      save();
      let settled = false;
      const settle = (actual) => {
        if (settled) return;
        settled = true;
        stats.inflight -= reserve;
        if (actual === null) {
          stats.unknownUsage++;
          stats.tokens += reserve;
        } else {
          stats.tokens += actual;
          if (actual > reserve) stats.overruns++;
        }
        save();
      };
      url.searchParams.delete("key"); // 丢掉 agy 带来的假 key
      const headers = {};
      for (const [k, v] of Object.entries(req.headers))
        if (!DROP.has(k.toLowerCase())) headers[k.toLowerCase()] = v;
      headers["x-goog-api-key"] = key;
      headers.host = upstreamHost;
      if (body.length) headers["content-length"] = String(body.length);
      const up = request(
        {
          host: upstreamHost,
          port: upstreamPort,
          method: req.method,
          path: url.pathname + url.search,
          headers,
        },
        (ures) => {
          const h = { ...ures.headers };
          delete h["content-length"];
          res.writeHead(ures.statusCode ?? 502, h);
          let tail = "";
          ures.on("data", (c) => {
            res.write(c);
            tail = (tail + c.toString("utf8")).slice(-65536);
          });
          ures.on("end", () => {
            res.end();
            settle(req.method === "POST" ? lastUsage(tail) : 0);
          });
          ures.on("error", () => {
            res.end();
            settle(null);
          });
        },
      );
      up.on("error", () => {
        settle(null);
        deny(502, "proxy: upstream error");
      });
      up.end(body);
    };
  });
  return { server, stats };
}

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const key = readFileSync(arg("key-file"), "utf8").trim();
  // 演练用：canary 只读进内存，不进命令行和进程环境（Codex X6）
  const canaryFile = arg("canary-file");
  globalThis.__drillCanary = canaryFile
    ? readFileSync(canaryFile, "utf8").trim()
    : undefined;
  const num = (n, d) => {
    const v = Number(arg(n, d));
    if (!Number.isSafeInteger(v) || v < 0) throw Error(`bad --${n}`);
    return v;
  };
  const limits = {
    maxRequests: num("max-requests", "60"),
    maxTokens: num("max-tokens", "1500000"),
    maxOutput: num("max-output", "16384"),
    thinkingReserve: num("thinking-reserve", "32768"),
  };
  const { server } = createProxy({
    key,
    limits,
    usageFile: arg("usage-file"),
  });
  server.listen(Number(arg("port", "8787")), "127.0.0.1", () =>
    console.log("gemini-proxy listening on 127.0.0.1"),
  );
}
