[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/xb1jaa/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/xb1jaa/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard)

# png-squeeze

Squeeze a 1280×720 RGBA screenshot into the smallest lossless PNG.

`main.ts` (Node 22, no dependencies) reads `/input/<id>/image.png` for the
set's 8 instances and writes `/output/<id>/image.png` for each — every pixel's
RGBA decodes back exactly, transparent pixels' colours included.

How it wins bytes:

- **Cheapest exact form first.** A palette (type 3) when the image holds at
  most 256 colours, grey (type 0) or grey+alpha (type 4) when every pixel is
  grey, RGB (type 2) when it is opaque, RGBA (type 6) otherwise. A single
  transparent value can ride in a `tRNS` chunk instead of an alpha channel.
- **Each row gets its own filter, chosen by brute force.** All five filters
  are weighed by actually deflating the row (level 4, with the previous 32 KiB
  of filtered data as dictionary) and the smallest is kept. Cheaper heuristics
  (minimum signed sum, fewest distinct byte pairs, fixed filters) are tried
  too, and every candidate is weighed by a real level-9 deflate of the whole
  image — the winner is the smallest measured, not the smallest guessed.
- **The final stream is zlib level 9, memLevel 9**, with the filtered
  strategy and memLevel 8 tried as well and kept when smaller.

Everything is a pure function of the input bytes — no clock, no randomness, no
environment reads — so two runs write identical bytes.

## Local run (practice set)

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=path/to/kit/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Practice-set result

Scored with the kit's own scorer on the practice set: **705,347** (all 8
instances answered, all pixel-exact), against the house baseline
fixed-paeth 1.0.0's **420,399**.

## License

MIT — see [LICENSE](LICENSE).
