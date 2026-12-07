# ComputeEcon GPU & LLM Cost Check (GitHub Action)

Prevent surprise GPU bills before merging. This lightweight, zero-dependency GitHub Action checks your model configuration on every Pull Request and posts a deterministic **VRAM sizing, decode throughput, and Self-Host GPU vs. Serverless LLM API break-even report** directly on the PR.

- **Interactive Web Lab:** https://computeecon.com
- **Get a Free API Key (100 calls/mo free):** https://rapidapi.com/TLILIMansour/api/computeecon-ai-gpu-llm-economics

## Quick Start (10 Lines of YAML)

Add `.github/workflows/llm-cost-check.yml` to your repository and save your RapidAPI key as `COMPUTE_ECON_RAPIDAPI_KEY` in Repository Secrets:

```yaml
name: LLM GPU Cost Check

on:
  pull_request:
    paths:
      - "computeecon.json"
      - "infra/**"

permissions:
  contents: read
  pull-requests: write

jobs:
  cost-check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: Compute-Econ/compute-econ-action@v1
        with:
          rapidapi_key: ${{ secrets.COMPUTE_ECON_RAPIDAPI_KEY }}
          model_id: llama-3.3-70b
          quantization: fp8
          prompt_tokens: 2000
          output_tokens: 500
          daily_requests: 25000
          peak_concurrency: 8
          mlops_overhead_monthly_usd: 1500
          max_monthly_budget_usd: 5000
          fail_on_budget_exceeded: false
```

## Using a Config File (`computeecon.json`)

Instead of hardcoding parameters in YAML, store a `computeecon.json` manifest in your repo and pass `config_file: computeecon.json`:

```json
{
  "model_id": "deepseek-v3",
  "quantization": "fp8",
  "prompt_tokens": 4000,
  "output_tokens": 800,
  "daily_requests": 40000,
  "peak_concurrency": 16,
  "mlops_overhead_monthly_usd": 2000
}
```

Whenever an engineer changes the model, context size, or traffic estimate in a PR, the Action automatically updates a single sticky PR comment with exact VRAM physics and monthly GPU vs. serverless API costs.

## Supported Flagship Models (18+)

Includes Llama 4 Scout & Maverick, Llama 3.3 70B / 405B, DeepSeek-V3 / R1 (exact MLA KV-cache compression), Qwen3 235B-A22B / 32B / 30B-A3B, OpenAI `gpt-oss-120b`, Mistral Large 2 / Small 3.1, Mixtral 8x22B, and Gemma 3 27B.

## License

MIT
