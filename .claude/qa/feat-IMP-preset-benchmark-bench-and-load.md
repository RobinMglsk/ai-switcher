# QA feat/IMP-preset-benchmark (PR #6, includes #7)
Demo server + headless chromium (/workspace/qa-load/bench.mjs).
- PASS Load a preset (switch to llama mode, banner shows model and context)
- PASS Benchmark two presets: speed line per card, comparison table with quant, ctx, tok/s
- PASS no page errors
- PASS API: 404 unknown preset, 409 while loading/benchmarking (tests)
Result: 4 pass, 0 fail. Not covered: real llama.cpp router (timings in /v1/chat/completions with model=<preset>).
