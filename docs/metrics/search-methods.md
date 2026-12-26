# Keyword, embedding and hybrid retrieval

On 36 reworded questions, keyword search returned every required passage for **11/36**, embedding search for **24/36** and a hybrid of the two for **27/36**.

## Why it matters

Searching by meaning helped when wording changed. More passages can also distract the model. On 20 questions about missing facts, the hybrid returned passages 14 times and embeddings alone returned passages five times.

## How we measured it

With compaction off, we checked automatic results against the required original quotes. Keyword ranking favored rare words. The embedding index used `openai/text-embedding-3-small` and cosine similarity. We tuned its threshold on the 20 missing-fact questions. Each index could return three passages. Combining them allowed six, giving the hybrid more room.

## Did the answers improve?

A separate live study asked 40 reworded questions twice with saved summaries and a keyword search tool. Embeddings and hybrid search each passed **36/40** and **38/40** by intent. Keyword search passed **34/40** and **32/40**. These are repeated answers to the same questions.

The 36-question passage test and the 60-question quote allowance test used different question sets. Compare methods within each test.

[All metrics](README.md) · [Results and test conditions](../performance.md#keyword-embedding-and-hybrid-search)
