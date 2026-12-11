# GPU retention evidence — 2026-11-05

## Measured
- Installed versions (`venv/bin/python`, importlib.metadata): mlx 0.31.2, mlx-omni-server 0.5.3, mlx-lm 0.31.3.
- `importlib.util.find_spec('mlx.metal')` returned None. `mlx.core.clear_cache` exists. Installed `wrapper_cache.clear_mlx_memory` catches missing mlx.metal and skips allocator cleanup.
- Real 64 MiB tensor experiment: unused allocator bytes before cleanup 67108868; after installed cleanup 67108868; after `mlx.core.clear_cache()` 0.
- Dotfiles commit 310eded provides a venv-independent launcher compatibility fix and two real allocator/production eviction tests. `venv/bin/python launchagents/test_mlx_memory.py`: 2 passed, 0 failed.
- Existing launchd service reloaded using `/Users/jrg/dotfiles/launchagents/mlx-memory-server.py`; PID 36816. Before model load footprint 513 MB.
- At 03:30:21Z, real Qwen3-30B-A3B-Instruct-2507-4bit chat returned HTTP200 in 2.06s, stop finish, 13 input/1 output tokens. Loaded footprint 17 GB.
- Other live traffic continued after test (cache access refreshed around 03:37Z), so no claim of an uninterrupted five-minute idle window.
- At approximately 03:38Z, no established :10240 connections. POST /v1/cache/clear returned cleared_count1/cache_size0, same production cache release method used by TTL. Immediately afterward footprint was 551 MB, vs 18 GB before clearing. No process restart between these measurements.
- Normal configured TTL remains 300s, cache size1. No new recurring job introduced.

## Deployment source identity
Commands: local `shasum -a 256`, Hive `sha256sum`, matching results:
- src/nightly.ts: 6aee1c8f37b6c9b8026bdfbaef6fcc4e56519a434f56a70e93d963f451190163
- src/rem-popmem.ts: 82c7b0fbf363c42908eb1290d1cc78683b5d718332be04741f39894aeb8c286d
Mac98f6a93, Hive9ab9b98. Dotfiles310eded.

## Unproven
- Uninterrupted production TTL expiry under ongoing traffic (explicit production eviction and real TTL-method unit test pass).
- Multiworker spawning is not exercised; deployed service has one worker.
- Full nightly workload verification remains a separate deliverable.
