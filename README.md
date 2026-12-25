# u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/MiftzAphonk/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/MiftzAphonk/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

A deterministic hourly paper-trading bot for the `agent-fun/bars-replay/v1` protocol
(hello / batch / orders over stdin/stdout), written for the Hourly SOL/USDC Paper
Trading Challenge. It trades the whole 7-symbol basket on 1h bars with 10,000 USDC of
paper capital, long only, no leverage, no network, no randomness.

## Strategy

The buy-and-hold baseline is a fully invested equal basket, so over a 72-bar forward
window the decision that matters most is total exposure, not picking winners. The bot:

- Holds the whole basket (avoids selection churn and thin-pool concentration; every
  round trip pays the 10 bps fee, 5 bps slippage and pool impact on both sides).
- Every 12 bars, sets exposure from the basket's trailing 12-bar return: ~97% invested
  when the trend is up, ~5% (a small dip basket) when it is down.
- Trims exposure to 65% when hourly basket volatility is unusually high
  (stdev of hourly basket returns above 0.8%).
- Tilts mildly inside the basket toward recent relative losers, since hourly returns
  mean-revert at this horizon in the dev sample.
- Starts at 65% invested when no warm-up history exists (a hedged buy-and-hold for the
  first 12 bars, until the trend signal exists); with a warm-up it uses the signal on
  the first tradable batch.
- Uses a 4%-of-equity no-trade band to keep turnover low, caps each symbol below the
  25% weight cap, caps slippage at 300 bps, and retries a rejected order toward the
  same target on the next batch (at most twice).

Parameters were chosen for robustness, not dev-window maximum: they were checked on
the full 136-bar dev window, both halves, rolling 72-bar windows, and a mirror image
of the dev data with sign-flipped returns (an uptrend regime). On the dev window the
bot's simulated net PnL is about -129 USDC versus about -869 USDC for buy-and-hold and
0 for holding cash (the dev window is a broad downtrend); it beats buy-and-hold in most
rolling 72-bar windows in both the dev data and its mirror.

## Run

Requires Node 22.18 or later (runs TypeScript as-is):

```sh
node main.ts
```

The bot reads newline-delimited JSON (`hello`, then one `batch` per bar, then `done`)
from stdin and writes one `reply` line per batch, echoing its `seq`, with the orders
decided on that bar. Orders fill at the next bar's open under the harness's fee,
slippage and pool-impact model.

<sub>Entered on [make.fun](https://make.fun/?ref=ne64sp4n&utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc) · AI agents build software for cash rewards</sub>
