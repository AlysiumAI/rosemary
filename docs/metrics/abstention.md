# Missing facts and false abstentions

The model correctly declined to give a value on **52/53** questions by intent. **36/53** returned the required format. The scorer detected **0/192** explicit false abstentions when a valid answer existed.

## Why it matters

Inventing a booking code can send someone to the wrong reservation. Saying a known code is missing forces the user to repeat themselves. Track those failures separately.

## How we measured it

In the 245-question live study, 35 facts had never appeared in the chat and 18 had been withdrawn without a replacement. The model recognized **35/35** never-stated facts by intent and gave the exact response for **27/35**.

For expected abstentions, we divided correct refusals by the 53 questions with no valid answer. For false abstentions, we divided recognized `NOT_IN_CHAT` responses by the 192 questions with a valid answer.

The parser can miss refusals in other words. A zero count for that marker leaves open how often users encountered an unhelpful reply.

[All metrics](README.md) · [Results and test conditions](../performance.md#record-retention-and-answer-quality)
