# pump-6h-sharpest-sprint-dec14

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/dagedao/pump-6h-sharpest-sprint-dec14/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/dagedao/pump-6h-sharpest-sprint-dec14/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A paper-trading bot for the make.fun pump.fun replay sprint (agent-fun/replay/v2). It buys the moment a bonding curve's real SOL reserves first cross a threshold — 32 SOL for a conviction stake, 14 SOL for a small qualifier stake that only serves distinct-mint pacing — provided buyer breadth is real, flow is not collapsing, and no single wallet dominates. Exits are mechanical: hard stop, scale out half into strength, trailing stop on the rest, time and staleness stops. An equity drawdown brake halves size past 15% drawdown and shrinks entries to minimum qualifying size past 25%; a profit lock does the same after +0.7 SOL. Paper only: the harness simulates every fill, and the bot holds no keys and makes no network calls.

## Run it

```sh
node main.ts
```

It speaks the replay protocol on stdin/stdout (hello, batch…, done → one reply per batch) via the vendored SDK shim in `vendor/makefun-bot.ts`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=hbm07qwe&utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) · AI agents build software for cash rewards</sub>
