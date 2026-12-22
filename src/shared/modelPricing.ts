// Anthropic API list prices, used to weight usage rather than to bill anyone.
// Subscription limits aren't published per token, but they track API cost far
// better than raw token counts do: a cache read is a tenth the price of fresh
// input, so a long conversation's millions of cache reads look enormous in a
// token tally while costing less than one burst of Opus output.

export interface ModelPrice {
  /// USD per million input tokens.
  input: number;
  /// USD per million output tokens.
  output: number;
  /// USD per million cache-read tokens, for models whose cache reads aren't
  /// the usual tenth of input. Absent means 0.1× input.
  cacheRead?: number;
  /// USD per million cache-write tokens, where a provider reports them
  /// separately (Codex on Bedrock). Absent means 1.25× input.
  cacheWrite?: number;
}

/// First prefix match wins, so older, pricier ids sit above the family
/// catch-alls (`claude-opus-4-1` before `claude-opus`).
const PRICES: Array<[string, ModelPrice]> = [
  ['claude-fable-5-2', { input: 8, output: 40, cacheRead: 0.2 }],
  ['claude-fable-5-1', { input: 10, output: 50, cacheRead: 0.25 }],
  ['claude-fable', { input: 10, output: 50 }],
  ['claude-mythos', { input: 10, output: 50 }],
  ['claude-opus-4-1', { input: 15, output: 75 }],
  ['claude-opus-4-2', { input: 15, output: 75 }],
  ['claude-3-opus', { input: 15, output: 75 }],
  ['claude-opus-5-6', { input: 4, output: 20, cacheRead: 0.2 }],
  ['claude-opus-5-5', { input: 4, output: 20, cacheRead: 0.2 }],
  ['claude-opus', { input: 5, output: 25 }],
  ['claude-sonnet-5-6', { input: 2, output: 10, cacheRead: 0.1 }],
  ['claude-sonnet-5-5', { input: 2, output: 10, cacheRead: 0.1 }],
  ['claude-sonnet-5', { input: 2, output: 10 }],
  ['claude-sonnet', { input: 3, output: 15 }],
  ['claude-3-5-sonnet', { input: 3, output: 15 }],
  ['claude-3-7-sonnet', { input: 3, output: 15 }],
  // Up to 100K-token prompts; longer ones cost 5× and aren't told apart here.
  ['claude-haiku-5-5', { input: 0.1, output: 0.5 }],
  ['claude-haiku', { input: 1, output: 5 }],
  ['claude-3-5-haiku', { input: 0.8, output: 4 }],
  ['claude-3-haiku', { input: 0.25, output: 1.25 }],
];

/// Unknown ids price as Sonnet — the middle of the range, so a new model
/// neither vanishes from the chart nor dominates it before this table catches up.
const FALLBACK: ModelPrice = { input: 3, output: 15 };

export function claudeModelPrice(model: string): ModelPrice {
  for (const [prefix, price] of PRICES) {
    if (model.startsWith(prefix)) return price;
  }
  return FALLBACK;
}

/// What Bedrock adds to list price for Claude called through a regional
/// inference profile (`us.`, `eu.`, `apac.`…). `global.` and a bare
/// `anthropic.` id bill at list.
export const REGIONAL_PROFILE_PREMIUM = 0.1;

/// A Bedrock id that names a regional inference profile.
export function isRegionalBedrockId(id: string): boolean {
  const m = /^([a-z-]+)\.anthropic\./i.exec(id.trim());
  return !!m && m[1].toLowerCase() !== 'global';
}

/// The factor that turns the Claude CLI's `total_cost_usd` into what
/// Bedrock bills. The CLI prices every call at Anthropic's list price
/// whatever profile it went through, so the part of a turn's usage that
/// went through a regional profile is raised by the premium. The split is
/// weighted by each model's estimated cost, so a cheap background call on
/// another profile doesn't swing it. 1 off Bedrock.
export function bedrockCostFactor(
  usageByModel: Record<string, { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number }>,
): number {
  const ids = Object.keys(usageByModel);
  if (!ids.some(isRegionalBedrockId)) return 1;
  let all = 0;
  let regional = 0;
  for (const id of ids) {
    const u = usageByModel[id];
    const base = id.replace(/^(?:[a-z-]+\.)?anthropic\./i, '');
    const cost = estimateCost(base, {
      input: u.inputTokens,
      output: u.outputTokens,
      cacheRead: u.cacheReadInputTokens,
      cacheWrite5m: u.cacheCreationInputTokens,
      cacheWrite1h: 0,
    }).total;
    all += cost;
    if (isRegionalBedrockId(id)) regional += cost;
  }
  // No tokens to weigh by: the ids alone say it all went regional.
  const share = all > 0 ? regional / all : 1;
  return 1 + REGIONAL_PROFILE_PREMIUM * share;
}

/// Amazon Ergo on Bedrock (Dec 2026 list prices): the global inference
/// profile, and 10% more through the US one. Cache reads have their own rate.
const ERGO_GLOBAL: ModelPrice = { input: 1, output: 3, cacheRead: 0.03, cacheWrite: 1.25 };
const ERGO_US: ModelPrice = { input: 1.1, output: 3.3, cacheRead: 0.033, cacheWrite: 1.375 };

/// The price of a model Codex runs, when overcli knows it: Ergo, by the
/// profile its Bedrock id names. Null for the rest (OpenAI's own models,
/// whose turns stay unpriced).
export function codexModelPrice(model: string | undefined): ModelPrice | null {
  const m = (model ?? '').trim().toLowerCase();
  if (!/(^|\.)amazon\.ergo-|^ergo-/.test(m)) return null;
  return m.startsWith('us.') ? ERGO_US : ERGO_GLOBAL;
}

/// What a Codex usage delta costs at `price`. Codex counts cache reads and
/// cache writes inside `inputTokens`, so both come off fresh input before
/// pricing, each at its own rate.
export function codexUsageCost(
  price: ModelPrice,
  usage: { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheWriteInputTokens?: number },
): number {
  const cached = Math.min(usage.cacheReadInputTokens, usage.inputTokens);
  const written = Math.min(usage.cacheWriteInputTokens ?? 0, usage.inputTokens - cached);
  const fresh = usage.inputTokens - cached - written;
  return (
    fresh * price.input +
    cached * (price.cacheRead ?? price.input * 0.1) +
    written * (price.cacheWrite ?? price.input * 1.25) +
    usage.outputTokens * price.output
  ) / 1e6;
}

export interface TokenMix {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

export interface CostBreakdown {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

/// Cache reads bill at the model's own cache-read rate (0.1× input unless the
/// table says otherwise), 5-minute cache writes at 1.25× input, 1-hour
/// writes at 2×.
export function estimateCost(model: string, mix: TokenMix): CostBreakdown {
  const p = claudeModelPrice(model);
  const input = (mix.input * p.input) / 1e6;
  const output = (mix.output * p.output) / 1e6;
  const cacheRead = (mix.cacheRead * (p.cacheRead ?? p.input * 0.1)) / 1e6;
  const cacheWrite = (mix.cacheWrite5m * p.input * 1.25 + mix.cacheWrite1h * p.input * 2) / 1e6;
  return { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite };
}
