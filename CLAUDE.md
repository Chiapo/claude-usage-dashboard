# CLAUDE.md

The engineering notes for this repository live in `CONTRIBUTING.md` — the
correctness invariants, the verification steps and the traps that have already
bitten. They are not Claude-specific, so they sit where every contributor finds
them. The import below pulls them into context.

Before calling any change done, run both:

```bash
npm test                      # OTLP receiver tests
node bin/ctm.mjs verify       # price gate against ground truth — must stay at 0.00%
```

@CONTRIBUTING.md
