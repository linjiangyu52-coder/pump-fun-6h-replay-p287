# Whale-Door Ladder: few-buyer high-reserve pump.fun replay bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/linjiangyu52-coder/pump-fun-6h-replay-p287/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/linjiangyu52-coder/pump-fun-6h-replay-p287/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only; no real funds.

## Strategy

The coins that complete their bonding curve are usually pushed there by a few
large buyers, not by a crowd. The main sleeve therefore only buys coins whose
real SOL reserve has already climbed high (36+ SOL) while the unique-buyer
count stayed low relative to that reserve and at least one very large buy
(10+ SOL) printed, all within minutes of creation — a whale holding the door
open. It then ladders in batch after batch while the reserve keeps rising
(the per-batch size cap is 1% of reserve, so the cap itself grows with the
coin), and cuts fast on a price stop, a reserve collapse, a flow reversal or
a time stop. A small probe sleeve only wakes up if the 20-coin round-trip
guardrail is at risk late in the window.

Everything is a pure function of the batches seen: no clock, no randomness,
no environment, no network.

## Layout

- `main.ts` — the strategy (Node 22+, runs as-is, zero dependencies)
- `vendor/makefun-bot.ts` — the official make.fun replay SDK shim, vendored
- `.makefun/owner.json` — wallet claim file for this repository
- `LICENSE` — MIT

## Local check

With the competition kit unpacked beside this repository:

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --driver process
```
