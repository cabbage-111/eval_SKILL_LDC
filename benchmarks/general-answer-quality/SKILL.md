---
name: general-answer-quality
description: General-purpose answer quality benchmark for comparing chat model outputs across factuality, instruction following, and calibrated uncertainty.
license: MIT
compatibility: Text-only chat models.
---

This folder is a benchmark suite, not a task skill. It exists so a fixed set of
rubric assertions can be applied to any model's answers.

Scoring contract:
- Every assertion is graded independently, pass or fail, with cited evidence.
- A case scores as the fraction of its assertions that passed.
- The suite score is the unweighted mean across all assertions in the run.
