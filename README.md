# btc-race-4h-20261129-1500

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/hannanfen4157/btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/hannanfen4157/btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

Anchor-and-ride scalper for the cbBTC 4-hour scalp race on make.fun. The bot
trades Coinbase Wrapped BTC against USDC on 1-minute bars, long only, starting
from $1,000 of paper money. Simulation only — no real money is traded.

## Strategy

The bot holds a target exposure that leans against the price's deviation
from a slow anchor, and rides real moves instead of fading them:

- **Anchor:** EMA(60) of closes. The deviation `z = (close / anchor - 1)`
  sets the target: `target = centre - z / 60`, clamped to [0, 1], so a
  60 bps dip below the anchor lifts the target to 100% and a 60 bps rip
  above it drops the target toward 0%. The centre is 0.65 of equity at
  zero deviation and drifts with the 240-bar return.
- **Ride:** while the 30-minute return is above +40 bps the target is at
  least 90% — the bot holds through a rally instead of selling it.
- **Cliff exit:** while the 15-minute return is below -25 bps and the close
  is below EMA(120), the bot sells everything and sits out until the
  30-minute return is above +25 bps or 90 bars have passed.
- **Knife filter:** never buy while the 10-minute return is below -15 bps,
  never sell while it is above +15 bps.
- **Cheap trades:** one $100 slice per bar at most, and only once the close
  has moved at least 2 bps since the last trade — so the bot does not churn
  on noise. A round trip costs about 15 bps in fees, slippage and impact.

On the kit's frozen 24-hour dev window the bot nets about +$4.5 after every
fee, over 100 trades, with a maximum drawdown around 1%.

## Run it

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout and runs on
Node 22 (TypeScript runs through Node's type stripping):

```sh
node main.ts
```

Grade it locally against the kit's dev window (needs the kit at
`../btc-race-4h-20261129-1500-kit` or adjust the paths):

```sh
node ../btc-race-4h-20261129-1500-kit/cli/makefun.mjs grade-local \
  --kit ../btc-race-4h-20261129-1500-kit --bot . --driver process
```

`vendor/makefun-bars.ts` is the kit's SDK shim, vendored unchanged. Only
the standard library and the vendored shim are used; the bot reads no wall
clock, no environment and no files, so the same bars always give the same
orders.

## License

MIT — see [LICENSE](LICENSE).
