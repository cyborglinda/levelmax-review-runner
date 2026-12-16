// 运行：node --test proxy/gemini-proxy.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createProxy, lastUsage } from "./gemini-proxy.mjs";

const listen = (server) =>
  new Promise((r) =>
    server.listen(0, "127.0.0.1", () => r(server.address().port)),
  );
const close = (server) => new Promise((r) => server.close(r));

async function setup(limits, reply, delayMs = 0) {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      seen.push({ url: req.url, headers: req.headers, body });
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(reply);
      }, delayMs);
    });
  });
  const upPort = await listen(upstream);
  const usageFile = join(mkdtempSync(join(tmpdir(), "gp-")), "usage.json");
  const { server, stats } = createProxy({
    key: "REAL-KEY-canary",
    limits,
    usageFile,
    request: http.request,
    upstreamHost: "127.0.0.1",
    upstreamPort: upPort,
  });
  const port = await listen(server);
  const call = (path, init = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, init);
  const post = (path, body = "{}") => call(path, { method: "POST", body });
  return {
    seen,
    stats,
    usageFile,
    call,
    post,
    done: async () => {
      await close(server);
      await close(upstream);
    },
  };
}

const L = {
  maxRequests: 50,
  maxTokens: 100000,
  maxOutput: 10,
  thinkingReserve: 0,
};

test("换成真 key、去掉假 key，压低 maxOutputTokens，按实际 usage 结算", async () => {
  const t = await setup(L, '{"usageMetadata":{"totalTokenCount":15}}');
  const r = await t.call(
    "/v1beta/models/x:generateContent?key=dummy&alt=json",
    {
      method: "POST",
      headers: {
        "x-goog-api-key": "dummy",
        "content-type": "application/json",
      },
      body: '{"contents":[],"generationConfig":{"maxOutputTokens":99999}}',
    },
  );
  assert.equal(r.status, 200);
  assert.match(await r.text(), /usageMetadata/);
  assert.equal(t.seen[0].headers["x-goog-api-key"], "REAL-KEY-canary");
  assert.equal(t.seen[0].url, "/v1beta/models/x:generateContent?alt=json");
  assert.equal(JSON.parse(t.seen[0].body).generationConfig.maxOutputTokens, 10);
  const u = JSON.parse(readFileSync(t.usageFile, "utf8"));
  assert.deepEqual(
    { ...u },
    {
      requests: 1,
      rejected: 0,
      tokens: 15,
      inflight: 0,
      unknownUsage: 0,
      overruns: 0,
    },
  );
  assert.doesNotMatch(readFileSync(t.usageFile, "utf8"), /canary/);
  await t.done();
});

test("非 Gemini 路径、方法和非 JSON 请求体拒绝，不转发", async () => {
  const t = await setup(L, "{}");
  assert.equal((await t.call("/etc/passwd")).status, 403);
  assert.equal(
    (await t.call("/v1beta/models", { method: "DELETE" })).status,
    403,
  );
  assert.equal((await t.post("/v1beta/models/a", "not json")).status, 400);
  assert.equal((await t.post("/v1beta/models/a", "[1]")).status, 400);
  for (const g of ["true", "1", '"x"', "[]", "null"])
    assert.equal(
      (await t.post("/v1beta/models/a", `{"generationConfig":${g}}`)).status,
      400,
    );
  // 代理没有退出，后续正常请求照常转发（Codex X8）
  assert.equal((await t.post("/v1beta/models/a")).status, 200);
  assert.equal(t.seen.length, 1);
  await t.done();
});

test("并发请求按预留额度拒绝，总量不超上限（X7）", async () => {
  // '{}' 改写后 44 字节 → 预留 22 + 10 = 32；上限 100 只容得下 3 个在途请求
  const t = await setup(
    { ...L, maxTokens: 100 },
    '{"usageMetadata":{"totalTokenCount":30}}',
    100,
  );
  const codes = (
    await Promise.all(
      Array.from({ length: 10 }, () => t.post("/v1beta/models/a")),
    )
  ).map((r) => r.status);
  assert.equal(codes.filter((c) => c === 200).length, 3);
  assert.equal(codes.filter((c) => c === 429).length, 7);
  assert.equal(t.seen.length, 3);
  assert.ok(t.stats.tokens <= 100);
  assert.equal(t.stats.inflight, 0);
  await t.done();
});

test("取不到 usage 按预留计；请求数到上限拒绝", async () => {
  const t = await setup({ ...L, maxRequests: 1 }, "{}");
  assert.equal((await t.post("/v1beta/models/a")).status, 200);
  assert.equal(t.stats.unknownUsage, 1);
  assert.equal(t.stats.tokens, 32);
  assert.equal((await t.post("/v1beta/models/a")).status, 429);
  await t.done();
});

test("流式回答取最后一次累计 usage，含思考 token", () => {
  const sse =
    'data: {"usageMetadata":{"totalTokenCount":3}}\n\ndata: {"usageMetadata":{"promptTokenCount":4,"candidatesTokenCount":6,"thoughtsTokenCount":5}}\n\n';
  assert.equal(lastUsage(sse), 15);
  assert.equal(lastUsage("{}"), null);
});
