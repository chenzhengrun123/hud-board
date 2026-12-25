// 官方 API 单价（美元 / 百万词元），写死在这里，运行时绝不联网。
// 来源：https://platform.claude.com/docs/en/about-claude/pricing
// 查询日期：2026-12-24。用 Claude Code 自己记的费用（cost-state 行）按同一批词元复算，结果一致。
export const PRICE_SOURCE = { url: 'https://platform.claude.com/docs/en/about-claude/pricing', checkedOn: '2026-12-24' }

// [新增输入, 5 分钟缓存写入, 1 小时缓存写入, 缓存读取, 输出]
const opus5x = [4, 5, 8, 0.2, 20]
const opus5 = [5, 6.25, 10, 0.5, 25]
const opus4 = [15, 18.75, 30, 1.5, 75]
const sonnet5x = [2, 2.5, 4, 0.1, 10]
const sonnet4 = [3, 3.75, 6, 0.3, 15]
const top52 = [8, 10, 16, 0.2, 40]
const top51 = [10, 12.5, 20, 0.25, 50]
const top5 = [10, 12.5, 20, 1, 50]

// fast：快速模式的 [新增输入, 输出]；缓存单价按同样倍数上浮（官方：缓存倍率叠加在快速价之上）
// long：提示超过 above 个词元（含缓存读写）时整次请求改用的单价
// geo：inference_geo 为 us 时乘 1.1（4.6 及以后的模型）
const MODELS = {
  'claude-fable-5-2': { rate: top52, fast: [16, 80], geo: true },
  'claude-mythos-5-2': { rate: top52, fast: [16, 80], geo: true },
  'claude-fable-5-1': { rate: top51, geo: true },
  'claude-mythos-5-1': { rate: top51, geo: true },
  'claude-fable-5': { rate: top5, geo: true },
  'claude-mythos-5': { rate: top5, geo: true },
  'claude-opus-5-6': { rate: opus5x, fast: [8, 40], geo: true },
  'claude-opus-5-5': { rate: opus5x, fast: [8, 40], geo: true },
  'claude-opus-5': { rate: opus5, fast: [10, 50], geo: true },
  'claude-opus-4-8': { rate: opus5, geo: true },
  'claude-opus-4-7': { rate: opus5, geo: true },
  'claude-opus-4-6': { rate: opus5, geo: true },
  'claude-opus-4-5': { rate: opus5 },
  'claude-opus-4-1': { rate: opus4 },
  'claude-opus-4': { rate: opus4 },
  'claude-sonnet-5-6': { rate: sonnet5x, geo: true },
  'claude-sonnet-5-5': { rate: sonnet5x, geo: true },
  'claude-sonnet-5': { rate: [2, 2.5, 4, 0.2, 10], geo: true },
  'claude-sonnet-4-6': { rate: sonnet4, geo: true },
  'claude-sonnet-4-5': { rate: sonnet4 },
  'claude-sonnet-4': { rate: sonnet4 },
  'claude-haiku-5-5': { rate: [0.1, 0.125, 0.2, 0.01, 0.5], long: { above: 100_000, rate: [0.5, 0.625, 1, 0.05, 2.5] }, geo: true },
  'claude-haiku-4-5': { rate: [1, 1.25, 2, 0.1, 5] },
}
const WEB_SEARCH_USD = 10 / 1000

// 记录里同一模型可能带日期或 [1m] 后缀，归到同一个名字；云厂商前缀的不动（价格由对方另定，算未知）
export function modelName(raw) {
  const name = String(raw).replace(/\[1m\]$/i, '').replace(/-20\d{6}$/, '')
  return name === 'claude-opus-4-0' ? 'claude-opus-4' : name === 'claude-sonnet-4-0' ? 'claude-sonnet-4' : name
}

// r：{ input, output, read, write5m, write1h, searches, fast, us, batch }；查不到单价返回 null，绝不猜
export function priceOf(model, r) {
  const entry = Object.hasOwn(MODELS, model) ? MODELS[model] : null
  if (!entry) return null
  const long = entry.long && r.input + r.read + r.write5m + r.write1h > entry.long.above
  let [input, write5m, write1h, read, output] = long ? entry.long.rate : entry.rate
  if (r.fast) {
    if (!entry.fast) return null
    const times = entry.fast[0] / input
    ;[input, write5m, write1h, read, output] = [entry.fast[0], write5m * times, write1h * times, read * times, entry.fast[1]]
  }
  const tokens = (r.input * input + r.write5m * write5m + r.write1h * write1h + r.read * read + r.output * output) / 1e6
  return tokens * (r.us && entry.geo ? 1.1 : 1) * (r.batch ? 0.5 : 1) + r.searches * WEB_SEARCH_USD
}
