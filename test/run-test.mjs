import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { run } from "../src/index.mjs";
import { createApiHandler } from "../../compute-econ/worker/src/handler.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, "../../compute-econ/data");

const catalog = {
  models: JSON.parse(fs.readFileSync(path.join(dataDir, "models.json"), "utf8")),
  gpus: JSON.parse(fs.readFileSync(path.join(dataDir, "gpus.json"), "utf8")),
  apis: JSON.parse(fs.readFileSync(path.join(dataDir, "apis.json"), "utf8")),
};

const apiHandler = createApiHandler(catalog);
const envCfg = {
  ALLOWED_ORIGINS: "https://computeecon.com",
  RATE_LIMIT_PER_MIN: "50",
  ALLOW_PUBLIC_DEMO: "false",
  API_KEYS_CSV: "sk_test_action",
};

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const webReq = new Request(`http://127.0.0.1${req.url}`, {
    method: req.method,
    headers: req.headers,
    body: req.method === "GET" ? undefined : body,
  });
  const webRes = await apiHandler(webReq, envCfg);
  res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
  res.end(await webRes.text());
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();

try {
  process.env.INPUT_API_URL = `http://127.0.0.1:${port}`;
  process.env.INPUT_API_KEY = "sk_test_action";
  process.env.INPUT_MODEL_ID = "llama-4-scout";
  process.env.INPUT_QUANTIZATION = "nvfp4";
  process.env.INPUT_DAILY_REQUESTS = "30000";
  process.env.INPUT_AGENT_TURNS = "3";
  process.env.INPUT_REASONING_TOKEN_MULTIPLIER = "2.0";
  process.env.INPUT_MLOPS_OVERHEAD_MONTHLY_USD = "1500";
  process.env.INPUT_MAX_MONTHLY_BUDGET_USD = "25000";
  process.env.INPUT_COMMENT_ON_PR = "false";

  const { data, report, simulatorUrl } = await run();
  assert.equal(data.model_id, "llama-4-scout");
  assert.ok(report.includes("ComputeEcon AI Infrastructure Report"));
  assert.ok(report.includes("llama-4-scout"));
  assert.ok(report.includes("Hybrid Architecture"));
  assert.ok(!report.includes("NaN"));
  assert.ok(report.includes("vllm serve"));
  assert.ok(report.includes("Budget Check Passed"));
  assert.ok(simulatorUrl.startsWith("https://computeecon.com/?model=llama-4-scout"));
  console.log("GITHUB ACTION v1.1.0 (HYBRID + NVFP4 + DEPLOY COMPILER) E2E TEST PASSED!");
} finally {
  server.close();
}
