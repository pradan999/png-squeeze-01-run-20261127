# png-squeeze-01-run-20261127 — Submission

Entry: a single-file Node 22 program (`main.ts`, built-ins only) that rewrites
each 1280x720 RGBA screenshot losslessly as the smallest PNG it can.

## Approach

1. **Decode** the input PNG with our own decoder (any accepted colour type,
   bit depth 8, non-interlaced), recovering exact RGBA — including the colour
   of fully transparent pixels.
2. **Analyse** the pixels: opacity, greyness, distinct colours (up to 256),
   and whether a single fully-transparent value can be carried by a `tRNS`
   key instead of an alpha channel.
3. **Candidate forms**: palette by count / by luminance (transparent entries
   first, so `tRNS` stays short), grey (0), grey+alpha (4), RGB (2), RGBA (6),
   with a `tRNS` key where it holds exactly. Forms are screened with
   per-row minimum-sum filtering plus the fixed filters, weighed by zlib
   level 6.
4. **Brute-force filters**: the winning form is re-filtered row by row —
   each of the five filters is compressed at level 4 after the 32 KiB
   already written, smallest wins (the scale compressor's `brute` choice).
5. **Optimal-parse deflate** (zopfli-style, written from the RFC 1951
   tables): hash-chain LZ77 keeping both the longest match and the nearest
   match of length >= 3, a dynamic-programming parse over literal/match
   costs, and dynamic Huffman blocks built by boundary package-merge
   (length-limited to 15, always a complete code), with two cost iterations
   (fixed costs, then the costs of the trees the first parse builds). A
   fixed-Huffman block is emitted when the tree would cost more. Work is
   budgeted by block size (256 KiB), chain length (96) and candidate
   lengths — never by the wall clock, so two runs write identical bytes.
   zlib level 9 is kept as a safety net and the smallest stream wins.
6. **Output** holds only IHDR / PLTE / tRNS / IDAT / IEND, bit depth 8,
   not interlaced.

## Practice-set results (kit scorer, `practice/`)

| instance | theme | bytes | baseline fixed-paeth | scale |
|----------|-------|-------|----------------------|-------|
| i001 | flat | 12,327 | 25,099 | 13,547 |
| i002 | rich | 51,766 | 59,994 | 55,063 |
| i003 | alpha | 100,145 | 107,297 | 107,892 |
| i004 | grey | 101,300 | 159,860 | 110,521 |
| i005 | flat | 16,552 | 30,157 | 18,669 |
| i006 | rich | 171,221 | 203,550 | 185,295 |
| i007 | alpha | 60,890 | 78,176 | 64,285 |
| i008 | grey | 24,248 | 44,018 | 26,807 |
| **total** | | **538,449** | **722,151** | **582,079** |

- **Score: 720,226** (baseline fixed-paeth: 420,399; scale: 666,667).
- Every instance answered in the stated format, every pixel exact
  (`passed: 1, answered: 8`).
- One run over the practice set takes ~36 s on this machine (limit 60 s);
  two runs write byte-identical output (verified with `diff -r`).

## Verification

```sh
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
MAKEFUN_OUTPUT_DIR=out MAKEFUN_REFERENCE_DIR=<kit>/practice/reference \
  MAKEFUN_SCORES_DIR=scores node <kit>/program/scorer/score.ts
cat scores/scores.json
```

## Revision history (each measured on the practice set)

- v1: forms + minimum-sum filters + zlib level 9 — 675,550.
- v2: optimal-parse deflate added — 702,766 (first Huffman build emitted
  invalid trees for large alphabets; zlib level 9 won by default there).
- v3: boundary package-merge Huffman (complete codes), two match
  candidates per position, optimal parse on the better raw — 715,539.
- v4: LZ77 across block boundaries — 714,967, rejected.
- v5: 256 KiB blocks, all match lengths tried up to length 40 — 718,976.
- v6: optimal parse also on the second raw when the two zlib-9 sizes are
  within 6% — 721,337 at ~41 s.
- final: hash-chain limit 96 for wall margin — 720,226 at ~36 s.
