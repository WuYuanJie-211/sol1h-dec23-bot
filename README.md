# sol1h-dec23-bot

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/WuYuanJie-211/sol1h-dec23-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/WuYuanJie-211/sol1h-dec23-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)

Deterministic paper-trading bot for the make.fun `solana-bars-1h` template
(7 Solana assets, 1-hour bars, 72-hour final window, $10,000 paper capital,
25% max weight per name, 10 bps fee + 5 bps slippage, 1-bar latency).

## Strategy

Cross-sectional short-momentum rotation with an absolute trend filter:

- Score each asset by its 6-hour return divided by its average 6-bar range,
  so a move is judged against how noisy that asset normally is.
- A name only qualifies when its 6-hour return is positive, its score
  exceeds 1 (the move is larger than a typical bar's range), and the close
  is above both the 6-bar moving average and the expanding (48-bar capped)
  VWAP. Few qualifiers means more cash — no forced exposure.
- Hold about four names at ~24% each. SOL and JITOSOL are capped at 15%
  each when held together, since they are near-perfect substitutes.
- Rebalance every 4 bars with hysteresis: a held name is kept while it
  ranks in the top 5 and stays on trend; it is sold when it falls to rank
  6–7 or breaks trend.
- No hard take-profit. Each position has an 8% trailing stop from its peak
  close, with a 4-bar cooldown before the name can re-enter.
- Portfolio brakes: at 15% drawdown target weights halve; at about 19.5%
  the book goes to cash and locks, protecting the 25% guardrail.
- Late in the window, if filled trades are below the 8-trade minimum, one
  small genuine top-up or trim is added every few bars.

The bot is fully deterministic (no clock, environment, or randomness) and
speaks the `agent-fun/bars-replay/v1` protocol through the vendored SDK in
`vendor/makefun-bars.ts`. Entry point: `main.ts` (Node 22).

## License

MIT — see `LICENSE`.
