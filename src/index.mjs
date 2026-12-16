/**
 * ComputeEcon Official GitHub Action (Zero-Dependency, Zero-Leak Thin Client).
 *
 * Calls the ComputeEcon Edge API via RapidAPI, outputs deterministic VRAM &
 * Self-Host vs. Serverless API economics, optionally enforces a monthly budget
 * gate, and posts/updates a clean sticky Markdown comment on Pull Requests.
 */

import fs from "node:fs";
import { pathToFileURL } from "node:url";

const RAPIDAPI_HOST = "computeecon-ai-gpu-llm-economics.p.rapidapi.com";
const RAPIDAPI_SIGNUP = "https://rapidapi.com/TLILIMansour/api/computeecon-ai-gpu-llm-economics";
const MCP_ENDPOINT = "https://api.computeecon.com/mcp";
const COMMENT_MARKER = "<!-- computeecon-pr-report -->";

const INFRA_MODEL_ALIASES = [
  [/deepseek[-_ ]?v4\.?1[-_ ]?flash/i, "deepseek-v4.1-flash"],
  [/deepseek[-_ ]?(v3|r1)/i, "deepseek-v3"],
  [/llama[-_ ]?3\.?3[-_ ]?70b/i, "llama-3.3-70b"],
  [/llama[-_ ]?3\.?1[-_ ]?405b/i, "llama-3.1-405b"],
  [/llama[-_ ]?3\.?1[-_ ]?8b/i, "llama-3.1-8b"],
  [/llama[-_ ]?4[-_ ]?scout/i, "llama-4-scout"],
  [/llama[-_ ]?4[-_ ]?maverick/i, "llama-4-maverick"],
  [/qwen3[-_ ]?235b/i, "qwen3-235b-a22b"],
  [/mistral[-_ ]?large/i, "mistral-large-2"],
  [/inkling[-_ ]?2[-_ ]?mini/i, "inkling-2-mini"],
];

const TF_INSTANCE_MAP = {
  "p5.48xlarge": { gpuClass: "H100", gpuCount: 8 },
  "p5e.48xlarge": { gpuClass: "H200", gpuCount: 8 },
  "p4d.24xlarge": { gpuClass: "A100", gpuCount: 8 },
  "a3-highgpu-8g": { gpuClass: "H100", gpuCount: 8 },
  "g6e.48xlarge": { gpuClass: "L40S", gpuCount: 8 },
};

export function parseInfraFile(filePath) {
  const text = fs.readFileSync(filePath, "utf8");
  let gpuClass = "H100";
  for (const cls of ["B300", "B200", "H200", "H100", "MI300X", "A100", "L40S", "RTX 5090", "RTX 4090"]) {
    if (new RegExp(cls.replace(" ", "[-_ ]?"), "i").test(text)) {
      gpuClass = cls;
      break;
    }
  }
  let gpuCount = 0;
  const skyM = text.match(/accelerators\s*:\s*['"]?([A-Za-z0-9_-]+)\s*:\s*(\d+)/i);
  if (skyM) gpuCount = Number.parseInt(skyM[2], 10);
  if (!gpuCount) {
    const instM = text.match(/(?:instance_type|machine_type)\s*=\s*"([^"]+)"/i);
    if (instM && TF_INSTANCE_MAP[instM[1].toLowerCase()]) {
      gpuClass = TF_INSTANCE_MAP[instM[1].toLowerCase()].gpuClass;
      gpuCount = TF_INSTANCE_MAP[instM[1].toLowerCase()].gpuCount;
    }
  }
  if (!gpuCount) {
    const cntM = text.match(/^\s*count\s*:\s*(\d+)\b/m);
    if (cntM) gpuCount = Number.parseInt(cntM[1], 10);
  }
  if (!gpuCount) {
    const tpM = text.match(/(?:--tensor-parallel-size|-tp)[=\s]+(\d+)/i);
    if (tpM) gpuCount = Number.parseInt(tpM[1], 10);
  }
  if (!gpuCount || gpuCount < 1) gpuCount = 1;

  let modelId = null;
  for (const [rx, id] of INFRA_MODEL_ALIASES) {
    if (rx.test(text)) {
      modelId = id;
      break;
    }
  }
  let quantization = null;
  const qM = text.match(/--quantization[=\s]+([A-Za-z0-9_-]+)/i);
  if (qM) {
    const q = qM[1].toLowerCase();
    if (q.includes("fp4")) quantization = "nvfp4";
    else if (q.includes("fp8")) quantization = "fp8";
    else if (q.includes("awq") || q.includes("gptq") || q.includes("marlin")) quantization = "int4_awq";
  } else if (/--dtype[=\s]+(bfloat16|bf16|float16|fp16)/i.test(text)) {
    quantization = "bf16";
  }
  return { filePath, gpuClass, gpuCount, modelId, quantization };
}

async function mcpToolCall(name, args) {
  const res = await fetch(MCP_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": "compute-econ-action/1.2" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const json = await res.json();
  if (!res.ok || json.error) throw new Error(`ComputeEcon MCP error: ${JSON.stringify(json.error || res.status)}`);
  const text = json.result.content[0].text;
  const idx = text.lastIndexOf("\n\nVerdict:");
  return JSON.parse(idx >= 0 ? text.slice(0, idx) : text);
}

function getInput(name, fallback = "") {
  const key = `INPUT_${name.replace(/ /g, "_").toUpperCase()}`;
  const val = process.env[key];
  return val !== undefined && val !== "" ? val.trim() : fallback;
}

function setOutput(name, value) {
  const outFile = process.env.GITHUB_OUTPUT;
  const serialized = String(value ?? "");
  if (outFile) {
    fs.appendFileSync(outFile, `${name}=${serialized}\n`, "utf8");
  }
}

function appendSummary(markdown) {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (summaryFile) {
    fs.appendFileSync(summaryFile, `${markdown}\n`, "utf8");
  }
}

function num(val, fallback) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function bool(val, fallback = false) {
  if (val === undefined || val === null || val === "") return fallback;
  return String(val).toLowerCase() === "true" || String(val) === "1";
}

export function buildPayloadFromEnv() {
  let fileCfg = {};
  const configFile = getInput("config_file");
  if (configFile) {
    if (!fs.existsSync(configFile)) {
      throw new Error(`config_file not found: ${configFile}`);
    }
    fileCfg = JSON.parse(fs.readFileSync(configFile, "utf8"));
  }

  return {
    model_id: fileCfg.model_id ?? getInput("model_id", "llama-3.3-70b"),
    quantization: fileCfg.quantization ?? getInput("quantization", "fp8"),
    kv_cache_dtype: fileCfg.kv_cache_dtype ?? getInput("kv_cache_dtype", "fp16"),
    prompt_tokens: Math.round(num(fileCfg.prompt_tokens ?? getInput("prompt_tokens", "2000"), 2000)),
    output_tokens: Math.round(num(fileCfg.output_tokens ?? getInput("output_tokens", "500"), 500)),
    daily_requests: Math.round(num(fileCfg.daily_requests ?? getInput("daily_requests", "25000"), 25000)),
    peak_concurrency: Math.round(num(fileCfg.peak_concurrency ?? getInput("peak_concurrency", "8"), 8)),
    peak_to_avg_ratio: num(fileCfg.peak_to_avg_ratio ?? getInput("peak_to_avg_ratio", "2.0"), 2.0),
    target_min_tps_per_user: num(
      fileCfg.target_min_tps_per_user ?? getInput("target_min_tps_per_user", "20"),
      20
    ),
    mlops_overhead_monthly_usd: num(
      fileCfg.mlops_overhead_monthly_usd ?? getInput("mlops_overhead_monthly_usd", "0"),
      0
    ),
    reasoning_token_multiplier: num(
      fileCfg.reasoning_token_multiplier ?? getInput("reasoning_token_multiplier", "1.0"),
      1.0
    ),
    agent_turns: Math.round(num(fileCfg.agent_turns ?? getInput("agent_turns", "1"), 1)),
    agent_tool_tokens_per_turn: Math.round(
      num(fileCfg.agent_tool_tokens_per_turn ?? getInput("agent_tool_tokens_per_turn", "0"), 0)
    ),
    enable_prefix_caching: bool(
      fileCfg.enable_prefix_caching ?? getInput("enable_prefix_caching", "true"),
      true
    ),
    allow_multi_node: bool(fileCfg.allow_multi_node ?? getInput("allow_multi_node", "false"), false),
    top: 5,
  };
}

export function buildSimulatorUrl(payload) {
  const params = new URLSearchParams({
    model: payload.model_id,
    quant: payload.quantization,
    kv: payload.kv_cache_dtype,
    in: String(payload.prompt_tokens),
    out: String(payload.output_tokens),
    req: String(payload.daily_requests),
    conc: String(payload.peak_concurrency),
    tps: String(payload.target_min_tps_per_user),
    peak: Number(payload.peak_to_avg_ratio).toFixed(1),
  });
  if (payload.mlops_overhead_monthly_usd > 0) {
    params.set("mlops", String(Math.round(payload.mlops_overhead_monthly_usd)));
  }
  if (payload.agent_turns > 1) {
    params.set("turns", String(payload.agent_turns));
  }
  if (payload.reasoning_token_multiplier > 1.0) {
    params.set("rmult", Number(payload.reasoning_token_multiplier).toFixed(1));
  }
  if (!payload.enable_prefix_caching) {
    params.set("apc", "0");
  }
  if (payload.allow_multi_node) {
    params.set("multinode", "1");
  }
  return `https://computeecon.com/?${params.toString()}`;
}

export function formatMarkdownReport(payload, data, simulatorUrl, budgetUsd) {
  const be = data.breakeven;
  const vram = data.vram_tp1;
  const top = (data.ranked_options ?? []).slice(0, 5);
  const best = top[0] ?? null;

  const winnerBadge =
    be.current_winner === "self_host"
      ? `Self-Host GPU Wins (Saves $${Number(be.monthly_savings_usd).toLocaleString("en-US", { maximumFractionDigits: 0 })}/mo)`
      : be.current_winner === "serverless_api"
        ? `Serverless API Wins (Saves $${Number(be.monthly_savings_usd).toLocaleString("en-US", { maximumFractionDigits: 0 })}/mo)`
        : be.current_winner;

  const budgetLine =
    budgetUsd > 0 && best
      ? best.monthly_cost_usd > budgetUsd
        ? `\n> **Budget Alert:** Optimal deployment ($${best.monthly_cost_usd.toLocaleString("en-US", { maximumFractionDigits: 0 })}/mo) exceeds your $${budgetUsd.toLocaleString("en-US", { maximumFractionDigits: 0 })}/mo ceiling.\n`
        : `\n> **Budget Check Passed:** Optimal deployment ($${best.monthly_cost_usd.toLocaleString("en-US", { maximumFractionDigits: 0 })}/mo) is within your $${budgetUsd.toLocaleString("en-US", { maximumFractionDigits: 0 })}/mo budget.\n`
      : "";

  const rows = top
    .map(
      (opt, idx) =>
        `| ${idx + 1} | ${opt.kind === "self_host" ? "GPU" : "API"} | ${opt.label} | $${Number(opt.monthly_cost_usd).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} | $${Number(opt.effective_cost_per_1m_tokens_usd).toFixed(4)} | ${Number(opt.est_tps_per_user).toFixed(1)} tok/s | ${opt.meets_latency_sla ? "PASS" : "LOW"} |`
    )
    .join("\n");

  const cross = be.breakeven_daily_requests
    ? `${Math.round(be.breakeven_daily_requests).toLocaleString("en-US")} req/day (${Number(be.breakeven_monthly_tokens_m).toFixed(1)}M tok/mo)`
    : "Serverless API remains cheaper at this peak/avg ratio";

  const hybrid = data.hybrid ?? null;
  const hybridLine =
    hybrid && hybrid.available
      ? `- **Hybrid Architecture (Baseline GPU + API Overflow):** $${Math.round(hybrid.hybrid_monthly_cost_usd).toLocaleString("en-US")}/mo (${Math.round(hybrid.baseline_gpu_share_pct)}% GPU + ${Math.round(hybrid.api_overflow_share_pct)}% API${hybrid.beats_both_pure ? ` | saves ${Number(hybrid.savings_vs_best_pure_pct).toFixed(1)}% vs best pure option` : ""})`
      : null;

  const deployBlock = data.deploy_config?.vllm_command
    ? [
        ``,
        `<details><summary>1-Click Production Launch Command (vLLM)</summary>`,
        ``,
        "```bash",
        data.deploy_config.vllm_command,
        "```",
        `</details>`,
      ].join("\n")
    : "";

  const agenticNotes = [
    payload.agent_turns > 1 ? `${payload.agent_turns} agent turns` : null,
    payload.reasoning_token_multiplier > 1.0 ? `${payload.reasoning_token_multiplier}x reasoning tokens` : null,
  ]
    .filter(Boolean)
    .join(", ");

  return [
    COMMENT_MARKER,
    `### ComputeEcon AI Infrastructure Report: \`${payload.model_id}\` (\`${payload.quantization.toUpperCase()}\`)`,
    ``,
    `- **Verdict:** **${winnerBadge}**`,
    ...(hybridLine ? [hybridLine] : []),
    `- **Break-Even Volume:** ${cross}`,
    `- **Workload:** ${payload.daily_requests.toLocaleString("en-US")} req/day (${payload.prompt_tokens.toLocaleString("en-US")} in / ${payload.output_tokens.toLocaleString("en-US")} out, concurrency ${payload.peak_concurrency}, ${payload.peak_to_avg_ratio}x peak/avg${agenticNotes ? `, ${agenticNotes}` : ""}${payload.mlops_overhead_monthly_usd > 0 ? `, +$${Math.round(payload.mlops_overhead_monthly_usd).toLocaleString("en-US")}/mo MLOps` : ""})`,
    `- **VRAM Baseline (TP=1):** ${Number(vram.total_vram_gb).toFixed(1)} GiB (Weights ${Number(vram.weights_gb).toFixed(1)} GiB + KV Cache ${Number(vram.kv_cache_gb).toFixed(1)} GiB @ ${(Number(vram.kv_bytes_per_token) / 1024).toFixed(1)} KiB/tok)`,
    budgetLine,
    `| # | Mode | Deployment | Monthly Cost | $/1M Tokens | Speed | SLA |`,
    `|---:|---|---|---:|---:|---:|:---:|`,
    rows,
    deployBlock,
    ``,
    `[Open Interactive Break-Even Chart](${simulatorUrl}) · Powered by [ComputeEcon](https://computeecon.com) ([Get API Key](${RAPIDAPI_SIGNUP}))`,
  ].join("\n");
}

async function upsertPrComment(markdown, token) {
  const repo = process.env.GITHUB_REPOSITORY;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!token || !repo || !eventPath || !fs.existsSync(eventPath)) return;

  const event = JSON.parse(fs.readFileSync(eventPath, "utf8"));
  const prNumber = event?.pull_request?.number;
  if (!prNumber) return;

  const apiBase = process.env.GITHUB_API_URL || "https://api.github.com";
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "compute-econ-action/1.0",
  };

  const listRes = await fetch(`${apiBase}/repos/${repo}/issues/${prNumber}/comments?per_page=100`, {
    headers,
  });
  let existingId = null;
  if (listRes.ok) {
    const comments = await listRes.json();
    const match = comments.find((c) => typeof c.body === "string" && c.body.includes(COMMENT_MARKER));
    if (match) existingId = match.id;
  }

  const targetUrl = existingId
    ? `${apiBase}/repos/${repo}/issues/comments/${existingId}`
    : `${apiBase}/repos/${repo}/issues/${prNumber}/comments`;
  const method = existingId ? "PATCH" : "POST";

  const postRes = await fetch(targetUrl, {
    method,
    headers,
    body: JSON.stringify({ body: markdown }),
  });
  if (!postRes.ok) {
    console.warn(`Unable to post PR comment (HTTP ${postRes.status}): ${await postRes.text()}`);
  }
}

export async function run() {
  const rapidKey = getInput("rapidapi_key") || (process.env.RAPIDAPI_KEY || "").trim();
  const directKey = getInput("api_key") || (process.env.COMPUTE_ECON_API_KEY || "").trim();
  const customUrl = getInput("api_url") || (process.env.COMPUTE_ECON_API_URL || "").trim();
  const infraFile = getInput("infra_file");

  if (infraFile) {
    if (!fs.existsSync(infraFile)) {
      throw new Error(`infra_file not found: ${infraFile}`);
    }
    const parsedInfra = parseInfraFile(infraFile);
    const payload = buildPayloadFromEnv();
    if (parsedInfra.modelId) payload.model_id = parsedInfra.modelId;
    if (parsedInfra.quantization) payload.quantization = parsedInfra.quantization;

    const [market, hybridRes, deployRes] = await Promise.all([
      mcpToolCall("get_market_index", {}),
      mcpToolCall("optimize_hybrid", {
        model_id: payload.model_id,
        prompt_tokens: payload.prompt_tokens,
        output_tokens: payload.output_tokens,
        daily_requests: payload.daily_requests,
        peak_concurrency: payload.peak_concurrency,
        quantization: payload.quantization,
        peak_to_avg_ratio: payload.peak_to_avg_ratio,
      }),
      mcpToolCall("optimize_deployment", {
        model_id: payload.model_id,
        prompt_tokens: payload.prompt_tokens,
        output_tokens: payload.output_tokens,
        daily_requests: payload.daily_requests,
        peak_concurrency: payload.peak_concurrency,
        quantization: payload.quantization,
        peak_to_avg_ratio: payload.peak_to_avg_ratio,
        top_n: 3,
      }),
    ]);

    const verifiedDate = String(deployRes.last_verified_utc || market.last_verified_utc || "").slice(0, 10);
    const targetCls = parsedInfra.gpuClass.toLowerCase().replace(/\s+/g, "");
    const gpuRow = (market.gpu_index || []).find((r) =>
      String(r.gpu_class || "").toLowerCase().replace(/\s+/g, "").includes(targetCls)
    );
    const hourlyPerGpu = gpuRow ? Number(gpuRow.lowest_hourly_usd || 2.5) : 2.5;
    const floorProvider = gpuRow ? gpuRow.lowest_provider : "Market Floor";
    const proposedMonthly = Math.round(parsedInfra.gpuCount * hourlyPerGpu * 730);
    const hyb = hybridRes.hybrid || {};
    const recMonthly = hyb.available
      ? Math.round(hyb.hybrid_monthly_cost_usd)
      : Math.round((deployRes.ranked_options?.[0]?.monthly_cost_usd ?? proposedMonthly));
    const recLabel = hyb.available
      ? `${hyb.baseline_gpu_label} + Serverless API overflow`
      : (deployRes.ranked_options?.[0]?.label ?? "Recommended option");
    const deltaMonthly = proposedMonthly - recMonthly;
    const deltaPct = proposedMonthly > 0 ? ((deltaMonthly / proposedMonthly) * 100).toFixed(1) : "0.0";
    const simulatorUrl = `${buildSimulatorUrl(payload)}&utm_source=github-action`;

    const sign = deltaMonthly >= 0 ? "-" : "+";
    const diffReport = [
      COMMENT_MARKER,
      `### ComputeEcon AI GPU Cost Diff (\`${payload.model_id}\` · prices verified \`${verifiedDate}\`)`,
      ``,
      `| Config | Hardware / Strategy | Monthly Cost |`,
      `| :--- | :--- | ---: |`,
      `| **Proposed** (\`${infraFile}\`) | ${parsedInfra.gpuCount}x ${parsedInfra.gpuClass} (${floorProvider} floor $${hourlyPerGpu.toFixed(2)}/hr/GPU) | **$${proposedMonthly.toLocaleString("en-US")}/mo** |`,
      `| **Recommended** | ${recLabel} | **$${recMonthly.toLocaleString("en-US")}/mo** |`,
      `| **Savings Delta** | ${payload.daily_requests.toLocaleString("en-US")} req/day (${payload.quantization.toUpperCase()}) | **${sign}$${Math.abs(deltaMonthly).toLocaleString("en-US")}/mo (${sign}${Math.abs(Number(deltaPct))}%)** |`,
      ``,
      `[Open Interactive Cost Diff on ComputeEcon →](${simulatorUrl})`,
    ].join("\n");

    console.log(diffReport);
    appendSummary(diffReport);
    setOutput("winner", hyb.available ? "hybrid" : (deployRes.breakeven?.current_winner ?? "unavailable"));
    setOutput("best_monthly_cost_usd", recMonthly);
    setOutput("best_deployment_label", recLabel);
    setOutput("proposed_monthly_cost_usd", proposedMonthly);
    setOutput("savings_delta_monthly_usd", deltaMonthly);
    setOutput("hybrid_monthly_cost_usd", hyb.available ? hyb.hybrid_monthly_cost_usd : "");
    setOutput("simulator_url", simulatorUrl);

    if (bool(getInput("comment_on_pr", "true"), true)) {
      await upsertPrComment(diffReport, getInput("github_token"));
    }
    return { proposedMonthly, recMonthly, deltaMonthly, diffReport, simulatorUrl };
  }

  if (!rapidKey && !directKey && !customUrl) {
    throw new Error(
      `Missing rapidapi_key input. Get a free API key (100 calls/mo) at ${RAPIDAPI_SIGNUP} and store it as secrets.COMPUTE_ECON_RAPIDAPI_KEY.`
    );
  }

  const payload = buildPayloadFromEnv();
  const endpointBase = (customUrl || `https://${RAPIDAPI_HOST}`).replace(/\/+$/, "");
  const headers = { "Content-Type": "application/json" };
  if (rapidKey && !customUrl) {
    headers["X-RapidAPI-Key"] = rapidKey;
    headers["X-RapidAPI-Host"] = RAPIDAPI_HOST;
  } else if (directKey) {
    headers["Authorization"] = `Bearer ${directKey}`;
  }

  const res = await fetch(`${endpointBase}/v1/optimize/deployment`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`ComputeEcon API HTTP ${res.status}: ${text}`);
  }
  const data = JSON.parse(text);
  const simulatorUrl = buildSimulatorUrl(payload);
  const best = (data.ranked_options ?? [])[0] ?? null;
  const budgetUsd = num(getInput("max_monthly_budget_usd", "0"), 0);
  const failOnBudget = bool(getInput("fail_on_budget_exceeded", "false"), false);

  const report = formatMarkdownReport(payload, data, simulatorUrl, budgetUsd);
  console.log(report);
  appendSummary(report);

  setOutput("winner", data.breakeven?.current_winner ?? "unavailable");
  setOutput("best_monthly_cost_usd", best ? best.monthly_cost_usd : "");
  setOutput("best_deployment_label", best ? best.label : "");
  setOutput("breakeven_daily_requests", data.breakeven?.breakeven_daily_requests ?? "");
  setOutput("vram_tp1_gb", data.vram_tp1?.total_vram_gb ?? "");
  setOutput("hybrid_monthly_cost_usd", data.hybrid?.hybrid_monthly_cost_usd ?? "");
  setOutput("hybrid_beats_both_pure", data.hybrid ? String(Boolean(data.hybrid.beats_both_pure)) : "false");
  setOutput("simulator_url", simulatorUrl);

  if (bool(getInput("comment_on_pr", "true"), true)) {
    await upsertPrComment(report, getInput("github_token"));
  }

  if (failOnBudget && budgetUsd > 0 && best && best.monthly_cost_usd > budgetUsd) {
    throw new Error(
      `ComputeEcon budget check failed: optimal monthly cost ($${best.monthly_cost_usd}) exceeds max_monthly_budget_usd ($${budgetUsd}).`
    );
  }

  return { data, report, simulatorUrl };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch((err) => {
    console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
