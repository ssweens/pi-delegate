---
name: delegate-model-setup
description: Review or change Pi delegate models per role. Use when asked to set up model defaults, check for drift or newer versions, compare model deals, change a delegate's model, or recover from MODEL_REVIEW_REQUIRED. Ordinary launches check defaults without this skill.
---

# Delegate model setup and review

1. Run `delegate_ctl action=models`. Read the affected role's approved offering, blockers, upgrade option, and notices. Only a major change blocks automatic launch:
   - **A model set is selected** (active, or named by the launch's `set:`): only a price rise above 10% on the approved model. A newer version never blocks, because the set is the user's choice.
   - **No set is selected:** a price rise above 10%, or a new major version of the same family and tier (4.x to 5.x).
   - Either token rate counts. Free to paid always blocks.

   Everything smaller is a notice: a minor version, a price rise of 10% or less, catalog growth, approval age. Keep working on the approved model. If the user is present, mention it and ask whether to review it, without waiting for the answer. In unattended work, such as an overnight run, do not ask; put it in the final report. If the user requests a comparison, inspect `details.defaults.newModelIds[role]` and use `message=<substring>` to look up exact offerings, including unrated ones.
2. Make one proposal per affected role. Name the exact `provider/id[:thinking]`, input/output price, serving tradeoff (subscription, metered, free, local, or timed), and quality evidence. Say when quality is unverified. A higher version is a candidate, not proof that it is better at the role.
3. Offer **keep current**, **try once**, or **make default**. If the current offering is unavailable, omit **keep current**. If its price rose, show the new rates before asking. Approval age and missing live data do not block.
4. For a blocked role, or a change the user chose to review, wait for the user's answer. **Try once:** call `delegate` with explicit `model:` and `reason:`; the role's review stays pending. **Make default** or **keep current after review:** root parent calls `delegate_ctl action=approve role=<role> model=<chosen or current exact spec> message=<reason>`, then launches without `model:`. Approval acknowledges the reviewed catalog for that role only. To switch an existing run, use `delegate_ctl steer` with `model:` only after the user agrees. A nested delegate reports proposals to its parent; it does not approve defaults.

**Model sets.** When the user wants a group of role models they can switch between (an Anthropic set, a Codex set), approve each role into it with `delegate_ctl action=approve role=<role> model=<spec> set=<name> message=<reason>`. Propose the whole set in one message, one line per role with price and tradeoff, and approve only the lines the user accepts. A role left out of a set runs on its base default, so say which roles that leaves on another provider. **`ui` is optional:** it tries `ui` then `worker` in the set, then the same order in base defaults, so it needs no set entry when the set's worker model is right. `oracle` wants a frontier offering in every set, from another model family than the session's where the set allows. You do not activate a set: the user runs `/delegate set <name>` or picks it in `/delegate settings`. `models` lists set approvals as `set/role` and reviews each like a base default; re-approve with the same `set=` to clear its review.

Approval is per role, and per set. Never switch or approve automatically, and never retry `MODEL_REVIEW_REQUIRED` with an explicit override without the user's approval. `models` and the automatic launch check use the same blocking rules. Neither this skill nor a separate `models` call is required for an ordinary launch.

## Comparing offerings

- Compare exact provider routes, not just weights. Zero listed price does not mean unlimited usage. Check context, tool support, pricing tiers, rate limits, and serving quality against the task. Don't propose an unconfigured, expired, or batch-only route for a live child.
- `models` shows Artificial Analysis (AA) data for the exact OpenRouter IDs when available. Don't transfer that score to another provider as a verified fact. Use `delegate_ctl action=rate` to record separately sourced or measured quality for the exact offering; ratings older than 14 days are stale.
- For promotions and off-peak rates, use `delegate_ctl action=deals` or `/deals [substring]`. A listed endpoint promotion may need provider pinning; the reported offer is not necessarily the price the child will pay. Check the current window and exact usable route in `models` before proposing it.
- This workflow is for Pi roles. For ACP, read the external agent's own catalog with `delegate_ctl models runId=<id>` when a run exists; an existing native session keeps its own choice. A process run has no model.
