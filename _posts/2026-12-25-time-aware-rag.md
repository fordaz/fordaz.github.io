---
layout: post
title: "Your RAG Pipeline Doesn't Know What Time It Is"
description: "Treating time as structured data took fully correct answers from 14% to 55.5% on earnings call questions, and made the pipeline faster. The first post in a series of RAG experiments for production."
tags: [RAG, retrieval, vector search, qdrant, evals, time-aware retrieval]
topic: genai
comments: true
mermaid: true
---

![Asked for Q2 2022, standard RAG answers with Q1 2022 numbers; time-aware RAG filters to the right quarter]({{ '/images/2026-12-25-time-aware-rag/hero.svg' | relative_url }})

I asked a standard RAG pipeline a simple question about an earnings call:

> *What were EOG Resources' adjusted earnings per share and free cash flow in Q2 2022?*

It answered confidently: **\$1.73 per share and about \$1.1 billion**. Those are EOG's **Q1 2022** figures. The right answer is \$2.74 and nearly \$1.3 billion. The retriever found chunks that *sounded* right, from the wrong quarter, and the generator had no way to tell.

This post shows how treating time as structured data fixes that, and by how much.

**TL;DR.** On 200 held-out questions over 480 earnings call transcripts, a time-aware pipeline raised fully correct answers from **14% to 55.5%**, and raised the share of top-5 chunks from the right period from **30% to 94%**. It was also **0.5 s faster** end to end. The largest single gain came from something simple: embedding a short *"who and when"* header with every chunk.

**Who this is for:** engineers running RAG over documents that repeat the same kind of statement over time, such as earnings calls, release notes, policies, prices or clinical guidelines. The code is on GitHub: [fordaz/production-rag-experiments](https://github.com/fordaz/production-rag-experiments/tree/main/01-time-aware-rag). This is the first post in a series of experiments on what actually improves RAG in production.

## Why vector search can't tell Q1 from Q2

Most RAG pipelines treat a document collection as if it had no timeline. That breaks in three ways:

- **Similar text, different time.** "Revenue grew 12% this quarter" (Q2 2022) and "revenue grew 4% this quarter" (Q3 2023) are nearly the same vector. Nothing in the embedding says which is right.
- **Relative dates lose their anchor.** Transcripts say "last quarter" and "the prior-year period". Once a chunk is cut from its document, those phrases point nowhere.
- **Stale context produces fluent wrong answers**, as in the EOG example above.

**The idea:** extract time from every document, attach it to every chunk, pull the time scope out of every question, and use it at every stage: what gets embedded, what gets retrieved, how candidates are ranked, and what the generator sees.

Here is where the final pipeline ended up. The rest of the post explains how it got there and what each piece was worth.

```mermaid
flowchart TB
    subgraph ING["Ingestion"]
        direction LR
        T["Transcript"] --> P["Extract call date<br/>and fiscal period"]:::time
        P --> RD["Resolve relative dates<br/>'last quarter' → 'Q2 2023'"]:::time
        RD --> HD["Embed with header<br/>[Company | Q3 2023 | date]"]:::both
        HD --> IX[("Qdrant<br/>indexed period + ticker")]
    end
    subgraph QRY["Query"]
        direction TB
        Q["Question"] --> RT{"LLM router<br/>companies, periods,<br/>recency, outlook"}:::time
        RT -->|dates| F["One filtered search<br/>per company × period<br/>+ look-back for guidance"]:::time
        RT -->|"latest"| DC["Similarity + time decay"]:::time
        RT -->|no time| BS["Company-filtered<br/>semantic search"]:::both
        F --> RR["Rerank with<br/>date prefix"]:::time
        DC --> RR
        BS --> RR
        RR --> RB["Round-robin selection<br/>across groups"]:::both
        RB --> CX["Context sorted<br/>oldest → newest"]:::time
        CX --> G["Generator"]
    end
    ING ~~~ QRY
    classDef time fill:#0f3d3a,stroke:#5eead4,color:#d8dee9
    classDef both fill:#2a2347,stroke:#a78bfa,color:#d8dee9
```

<small>Teal: time-aware techniques, the only difference between the two pipelines. Purple: coverage fixes added in round two to **both** pipelines, so the comparison still isolates time.</small>

## The setup: two pipelines that differ only in time handling

Both pipelines share the same components:

- **Chunking:** 350-token chunks, 50-token overlap
- **Embeddings:** `bge-small-en-v1.5` in Qdrant
- **Reranker:** `bge-reranker-base`
- **Generator:** Claude Sonnet 5.5

The **baseline** is standard semantic RAG: embed the question, retrieve the 20 nearest chunks, rerank, and give the top 5 to the generator.

The **time-aware** pipeline adds time at each stage:

| Stage | What changes | Why it helps |
|---|---|---|
| **Ingestion** | Each chunk stores its call date and fiscal period (`2023-q3`). Relative dates are resolved: "last quarter" → "last quarter [Q2 2023]". | Time becomes data you can filter on, and each chunk states its own time. |
| **Query routing** | A small LLM (Claude Haiku 5.5, structured output) turns the question's time scope into an exact set of periods, and flags "latest" questions. | "Each quarter after 2023 Q2" is easy for an LLM to resolve and hard for a regex. |
| **Retrieval** | Questions with dates get a **hard filter** to the requested periods. "Latest" questions get `0.75 · similarity + 0.25 · time decay` (90-day half-life). Questions with no time scope fall back to the baseline. | Outdated chunks are removed, instead of hoping the ranking pushes them down. |
| **Reranking** | Chunks go to the reranker as `[Date: 2023-11-02 \| Q3 2023] <text>`. | The reranker can match "Q3 2023" in the question. |
| **Context** | Chunks are sorted oldest to newest, each with its date. | Trends read in order, and every number carries its date. |

The router is a single structured-output call. Its schema is the whole contract:

```python
class RouteDecision(BaseModel):
    companies: list[str]        # tickers named in the question
    periods: list[str]          # explicit fiscal periods, "YYYY-qN"
    start_period: str | None    # inclusive range start
    end_period: str | None      # inclusive range end
    recency_intent: bool        # "latest", "most recent", "current"
    forward_looking: bool       # guidance, outlook, "expected" figures
```

The resolved periods then become a Qdrant payload filter, which costs only a few milliseconds:

```python
must = [qm.FieldCondition(key="period_idx", match=qm.MatchAny(any=period_ids))]
client.query_points(collection, query=vec, query_filter=qm.Filter(must=must), limit=k)
```

Two details turned out to matter:

- **Filter on the period a document *covers*, not the date it was *published*.** The Q2 2022 call happens in July or August 2022. Fiscal calendars differ too: one company's "Q4 2023" call was in February 2023.
- **Measure time decay from the newest document in the collection, not from today.** For an archive that ends in 2025, measuring from today pushes every decay value toward zero.

## The benchmark: ECT-QA and how I measured it

[ECT-QA](https://huggingface.co/datasets/austinmyc/ECT-QA) contains 480 earnings call transcripts from 24 companies (fiscal 2020–2024, 1.58M tokens). It's a hard case for semantic search, because every company reports the same metrics every quarter in nearly the same words. Each question has gold evidence sentences tagged by company and quarter.

| Question type | Example |
|---|---|
| Single period, several metrics | "Aon's operating margin, adjusted EPS growth and margin expansion in 2023-q2?" |
| Single period, several companies | "Which had the highest free cash flow among Baidu, WDC, DXC, EPAM and Autodesk in 2022-q3?" |
| Several periods | "ONEOK's net income in each quarter of 2021 and 2022?" |
| Relative period | "Cincinnati Financial's bond interest income growth in each quarter after 2023 Q2?" |

| Metric | What it tells you |
|---|---|
| **Temporal Precision@5** | Share of the top 5 chunks from the right period: are stale chunks getting through? |
| **Recall@5** | Share of gold evidence in the top 5 |
| **MRR@5** | How high the first relevant chunk ranks |
| **Recall@candidates** | Evidence found *before* reranking, which separates retrieval misses from reranking misses |
| **Answer score / fully correct** | Share of required facts an LLM judge (Claude Opus 5.5, a different model from the generator) finds correct, and whether all of them are |
| **Latency** | Per stage and end to end |

Every difference is tested per question with a paired bootstrap 95% confidence interval.

## First results: better, but only 15% fully correct

On a 48-question pilot run, time handling clearly helped:

| | Baseline | Time-aware (v1) |
|---|---|---|
| Temporal Precision@5 | 0.25 | 0.91 |
| Recall@5 | 0.14 | 0.47 |
| Answer score | 0.16 | 0.46 |
| Fully correct | 2% | 15% |

But 15% is not production quality. So I traced every failure to the **first stage** where it lost evidence:

| First failing stage (time-aware v1) | Questions |
|---|---|
| Reranker dropped evidence that retrieval had found | 15 |
| Answer only partly right | 11 |
| Only part of the evidence retrieved | 6 |
| Time filter excluded the evidence's quarter | 5 |
| No evidence retrieved | 4 |
| Correct | 7 |

The traces showed four things:

1. **Five chunks can't hold the evidence.** Questions need 4.6 evidence sentences on average. The reranker also filled the top 5 with near-duplicates: for a question covering all four quarters of 2023, it picked two Q4 chunks and none from Q1–Q3.
2. **Chunks don't say who is speaking.** Multi-company questions got about 2.8 distinct companies in the top 5 when they needed about 4.3, because most chunks never name their company.
3. **Guidance lives in the previous quarter.** In all 5 filter misses, the router was right. The evidence was guidance given one quarter earlier.
4. **The generator was not the problem.** It never had the evidence and still answered wrong. When evidence was missing, it said so.

The losses were in retrieval and selection, not in generation. So the next round focused on **coverage**: getting every requested period and company into the context.

## What I changed, and what each change was worth

| Technique | Fixes finding | How it works |
|---|---|---|
| **One search per company × period, round-robin selection** | 1 | Each pair gets its own small filtered search, and results are picked in turn across pairs. The context grows from 5 up to 10 chunks with the number of pairs. |
| **Company filter** | 2 | The router maps company names to tickers, and the search is filtered to them. |
| **Header embedded with each chunk** | 2 | `[Crocs, Inc. \| Q3 2023 earnings call \| 2023-11-02]` is embedded with the chunk text, so the chunk can match on *who* and *when*, not only *what*. |
| **Larger candidate pool (20 → 50)** | 1 | Once filters narrow the search space, a larger pool is cheap. |
| **One-quarter look-back for forward-looking questions** | 3 | Only questions flagged as guidance or outlook also search the previous quarter's call. |

**To keep the comparison fair, the company changes went into both pipelines.** They aren't about time, and giving them only to the time-aware side would inflate its result. The baseline gets a company-only header (`[Crocs, Inc. earnings call]`). The two pipelines still differ *only* in time handling: period filters, dates in headers, resolved relative dates, time decay, the look-back, and chronological order.

Each change was measured cumulatively on a **separate 48-question tuning set**, so none of the tuning touched the final test questions:

| Change (cumulative, time-aware) | Recall@5 | Recall@candidates |
|---|---|---|
| First version | 0.365 | 0.519 |
| + one search per period, round-robin | 0.362 | 0.526 |
| + company filter | 0.437 | 0.634 |
| + header embedded with each chunk | **0.638** | **0.835** |
| + 50 candidates | 0.674 | 0.926 |
| + look-back for forward-looking questions | 0.680 | 0.944 |

- **The embedded header was the largest gain, and the date is a big part of it.** At that step the baseline (company only) gained +0.10 Recall@5, and the time-aware pipeline (company and date) gained +0.20.
- **Grouping by period did nothing on its own.** It started to pay off only after the company filter and headers made each group's results accurate.
- **Two ideas didn't work:**
  - A look-back for *every* question dropped Recall@5 from 0.68 to 0.61.
  - A fixed 8-chunk context added +0.02 answer score, which isn't significant, for about 38% more tokens.

## Final results on 200 held-out questions

| Metric | Baseline | Time-aware | Difference [95% CI] |
|---|---|---|---|
| Temporal Precision@5 | 0.30 | **0.94** | +0.64 [+0.59, +0.68] |
| Recall@5 | 0.25 | **0.67** | +0.42 [+0.37, +0.46] |
| MRR@5 | 0.37 | **0.80** | +0.43 [+0.37, +0.49] |
| Answer score | 0.30 | **0.77** | +0.46 [+0.40, +0.52] |
| Fully correct | 14% | **55.5%** | +41.5 pts [+34, +49] |
| End-to-end latency | 4.2 s | **3.7 s** | −0.5 s |

| Question type | Answer score | Fully correct |
|---|---|---|
| Single period, several metrics | 0.34 → 0.82 | 8% → 54% |
| Single period, several companies | 0.08 → 0.72 | 2% → 48% |
| Several periods | 0.50 → 0.79 | 30% → 60% |
| Relative period | 0.29 → 0.74 | 16% → 60% |

What the numbers say:

- **The gap comes from time handling.** Both pipelines had the same company features, models and context size. The time-aware pipeline was better on 145 of 200 questions and worse on 8.
- **Stale chunks are nearly gone.** 94% of the time-aware top 5 come from the right period, against 30% for the baseline.
- **The biggest gains are where time is hardest to read from text.** Multi-company questions went from 0.08 to 0.72, and relative-period questions from 0.29 to 0.74.
- **It's faster, not slower.** The time filter adds about 4 ms to vector search, but it shrinks the set the reranker has to score. The generator also writes shorter answers when its context is on target.

## Where it still fails, and when not to use it

The time-aware pipeline lost to the baseline on 4 questions. Each one shows a real limit:

- **A router bug.** "From 2021 Q2 to 2022 Q2" was read as just the two endpoints, which filtered out the quarters in between.
- **A period outside the corpus.** "2019 Q4 to 2020 Q3": 2019 Q4 was dropped from the filter, while the baseline found the figure restated in a later call. A hard filter is unforgiving when the data doesn't match the question.
- **Close calls on comparisons.** On two "which quarter had the highest X" questions, the time-aware pipeline missed one quarter's evidence and declined to answer. The baseline got lucky.

More broadly:

- **Selection is the bottleneck now.** 94% of the evidence reaches the candidates, but only 71% reaches the final context.
- **The recency branch is untested at scale.** ECT-QA has no "latest" questions, so time decay wasn't evaluated.
- **Skip this when your facts don't change over time.** If documents are mostly undated, or each fact is stated once, the extra router call (about 1.2 s with Haiku) buys you little. Questions with no time scope fall back to the baseline, but they still pay for routing.
- **One corpus, one domain.** Earnings calls have clean fiscal periods. Messier timelines, such as undated wiki pages or documents edited in place, will need more work to extract time.

## Takeaways

1. **Store time as metadata, not only as text.** Extract it at ingestion, normalize it to your users' calendar (here, fiscal quarters), and index it.
2. **Put "who and when" in the chunk itself.** Resolve relative dates and embed a short header. It was the largest single improvement, and it's a few lines of code.
3. **Filter by time instead of hoping the ranking handles it.** A small LLM router plus a hard filter removes stale chunks for almost no latency.
4. **Retrieve to cover the question's scope.** Questions that span periods or companies need one result per period or company, not the top k from one list.
5. **Start small, trace each failure, then fix.** A 48-question pilot and a per-stage error analysis pointed straight at the changes that mattered. Give non-temporal improvements to the baseline too, so you're still measuring what you think you're measuring.

## What's next

The code, configuration and evaluation harness are in [production-rag-experiments/01-time-aware-rag](https://github.com/fordaz/production-rag-experiments/tree/main/01-time-aware-rag). The README explains how to run it and links each technique in this post to the code that implements it. Every technique is a switch in `config.toml`, so you can turn each one off and see what it's worth.

Next in the series: closing the selection gap between the 94% of evidence that's retrieved and the 71% that reaches the context. If you've solved this differently in production, I'd like to hear how.
