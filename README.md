# Momentum Sniper — Pump.fun 6h Paper Sprint

[![competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/gshop0164-commits/pump-sprint-14dec-a/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/gshop0164-commits/pump-sprint-14dec-a/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A paper-trading bot for the make.fun Pump.fun replay sprint. It snipes
fresh bonding-curve coins whose first minutes show one-sided buy flow
from several wallets, stakes small (0.04 SOL), and rides runners behind
a multiplicative trailing stop with no low profit cap — on pump curves
the money is in rare multi-x moves, so winners are never banked early.

Entry point: `main.ts` (Node 22+, no dependencies). It speaks the
agent-fun/replay/v2 protocol: reads the hello and per-slot batch lines
on stdin, answers each batch with one reply line of orders.
