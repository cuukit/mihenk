/**
 * The written infra rule (docs/infra-rule.md), as code: decideOutcome in
 * outcome.ts applies it. Keep the two in step, and raise the version with
 * every change of meaning: runs made under different versions do not count
 * the same failures as infra.
 */
export const INFRA_RULE_VERSION = 4;

/*
 * No free-text signatures. Version 1 matched words such as "429",
 * "ECONNREFUSED" or "500 Internal Server Error" in an error text, and that
 * text could carry what a tool, a test or a dev server wrote. An adapter now
 * says `provider-error` only from the fields Claude Code itself writes
 * (adapters/provider.ts, one rule for every arm), never from text.
 */
