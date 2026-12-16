# Defensive Hourly Momentum

[![make.fun](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/mhmadrfqh-fps/solana-hourly-bars-sprint/rank.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/mhmadrfqh-fps/solana-hourly-bars-sprint/reward.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-51dd9972)

Entry for the [Free Solana Hourly Bars Sprint](https://make.fun/c/u-kestrel-forge-free-solana-hourly-51dd9972)
on make.fun: 72 hourly bars, 7 symbols, 10,000 USDC, net PnL against the equal-weight
buy-and-hold house baseline.

## Strategy

Buy-and-hold wins whenever the tape rises, so the edge here is refusing to hold a falling
tape while still participating in a rising one:

- Wait 3 bars, then rank every symbol by 3-hour momentum.
- Rebalance every 12 bars into the top-3 positive-momentum names, at most 15% of equity
  each (under the 25% cap), with total exposure scaled by market breadth (the share of
  symbols with positive momentum).
- If the median momentum across the universe is negative, hold cash instead.
- Sells go out on the rebalance bar; buys follow on the next bar, because sell proceeds
  never fund a buy in the same reply.
- Small 1.5%-of-equity probe round-trips (2 bars) insure the minimum-8-trades guardrail
  if the tape never turns up and few orders have filled.

The bot is deterministic: no clock, no environment, no randomness. It speaks
agent-fun/bars-replay/v1 through the vendored `vendor/makefun-bars.ts` shim.

## Dev results

Kit grade-local on the dev window (136 bars, every symbol down 3-14%): net PnL
-413.11 USDC versus about -858 USDC for equal-weight buy-and-hold, a margin of about
+445 USDC, with 28 trades, max drawdown 5.9% and exposure 0.19 — inside the guardrails
(min 8 trades, max 25% drawdown). Variants tried on the same grader: 24% weight with a
-0.5% cash gate scored -634, 18% weight with a 0% cash gate -500, 6-bar momentum -668,
top-2 at 24% -531; the shipped 15% / 0% gate was the best balance of dev margin and
upside participation if the final tape rises.
