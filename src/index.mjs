/**
 * ComputeEcon Official GitHub Action (Zero-Dependency, Zero-Leak Thin Client).
 *
 * Calls the ComputeEcon Edge API via RapidAPI, outputs deterministic VRAM &
 * Self-Host vs. Serverless API economics, optionally enforces a monthly budget
 * gate, and posts/updates a clean sticky Markdown comment on Pull Requests.
 */

import fs from "node:fs";

const RAPIDAPI_HOST = "computeecon-ai-gpu-llm-economics.p.rapidapi.com";
const RAPIDAPI_SIGNUP = "https://rapidapi.com/TLILIMansour/api/computeecon-ai-gpu-llm-economics";
const COMMENT_MARKER = "<!-- computeecon-pr-report -->";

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

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, "/")}`) {
  run().catch((err) => {
    console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
