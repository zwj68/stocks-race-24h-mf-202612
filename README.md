# stocks-race-24h-mf-202612

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/zwj68/stocks-race-24h-mf-202612/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/zwj68/stocks-race-24h-mf-202612/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Deterministic multi-asset regime trend and Raydium CLMM shock-reversion bot trading tokenized US equities (`NVDAX`, `QQQX`, `SPYX`, `TSLAX`) against USDC under `agent-fun/bars-replay/v1`.

## Strategy Architecture

1. **Macro Regime Trend Core**: Dual-horizon causal EMA ensemble with broad-market (`QQQX` + basket breadth) confirmation so capital deploys into sustained equity uptrends and shifts to 100% USDC cash during bearish regimes.
2. **Isolated CLMM Swap Dislocation Reversion**: Detects sharp single-pool selloffs relative to peer pools when the broader basket is stable, entering on 1-minute rebound confirmation with tight profit targets and stops.
3. **Depth-Aware Execution & Guardrail Pacer**: Bounds order impact against latest `c_depth` and ensures guardrail compliance (`min_trades`, `max_drawdown`) across all market regimes.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=8ef6pggp&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
