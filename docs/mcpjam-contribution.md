# Proposed MCPJam contribution — preserve large order IDs

A support engineer copies a PostgreSQL order ID from a tool response into a ticket. If the tool sent JSON **inside a text block**, formatting that text can silently change the ID.

| JSON text received | Formatted value |
| --- | --- |
| `{"order_id":9007199254740993}` | `{"order_id":9007199254740992}` |

I reproduced this with the [display helper on MCPJam main at 9489c87](https://github.com/MCPJam/inspector/blob/9489c875d3b698fb4ebefd69704415d7234ab442/mcpjam-inspector/client/src/components/chat-v2/shared/tool-result-text.ts#L14-L29). It uses JavaScript JSON parsing. [ResultsPanel](https://github.com/MCPJam/inspector/blob/9489c875d3b698fb4ebefd69704415d7234ab442/mcpjam-inspector/client/src/components/tools/ResultsPanel.tsx#L70-L78) chooses the parsed object for display and [Copy all](https://github.com/MCPJam/inspector/blob/9489c875d3b698fb4ebefd69704415d7234ab442/mcpjam-inspector/client/src/components/tools/ResultsPanel.tsx#L123-L131) serializes it. A signed source string can remain intact while the reviewer copies a different number.

This is a separate synthetic reproduction against current source. The sales demo uses small totals. The check calls the actual helper and models the panel's copy logic. It does not exercise the current browser clipboard.

## Reproduce with Node 24

Run from this repo with a clean, disposable Inspector checkout at the revision above. Review the [patch](../demo/mcpjam/preserve-ids.patch) first.

```sh
JAM=/path/to/inspector
node demo/mcpjam/check-precision.mjs "$JAM"  # fails on 9007199254740993
git -C "$JAM" apply "$PWD/demo/mcpjam/preserve-ids.patch"
node demo/mcpjam/check-precision.mjs "$JAM"  # passes
```

The patch uses the existing plain-text fallback when parsing encounters an unsafe integer. Ordinary JSON stays structured. The test covers nested IDs, negative IDs, the safe boundary, the largest signed 64-bit integer and quoted IDs. The fallback trades the formatted tree for exact text. It cannot recover digits lost before the text arrived or handle every decimal precision issue.

Before proposing a PR, add a component test for the actual clipboard and check large payload performance. The shared helper also serves chat. A good question for the maintainers is whether they prefer this conservative fallback or a lossless JSON viewer.
