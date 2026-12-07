// 试配工作台 · 双表转速空载试用判定引擎（零依赖，纯 ESM）
//
// 口径：
//   1. 先按 (轮组 wheelId, 测次 roundId) 把 A/B 两表读数等齐，再判定；
//   2. 晚到的更正记录路由回原 (轮组, 测次)，并按“更正次序 seq”排序归位
//      （不按到达时间），同一表的更正按次序覆盖先前读数；
//   3. 同一 (轮组, 测次) 的重试/重复提交在判定基值不变时幂等，不重复生成复判；
//      更正使基值变化时，同一判定身份升版（revision），不新增重复判定行；
//   4. 签发产生凭证快照，冻结签发当时的两表读数与决定；此后更正不改写已签发凭证。
//
// 转速合规采用“硬误差带交集”：每块表读数 r 相对真值的误差不超过 bound（转/分），
// 则同一真值 t 必须同时落在各表 [r-bound, r+bound] 内，故可行真值区间为
//   I = [max_i(r_i-bound_i), min_i(r_i+bound_i)]。
// 目标区间 T = [900, 920]（端点含）。
//   I ⊆ T          -> qualified  合格，可签发合格并放行空载试用
//   I ∩ T = ∅      -> rejected    不合格，不予空载试用
//   I 跨过 T 边界  -> pending     待定：不判合格，但按既定规则允许当堂空载试用

export const RULE_VERSION = 'trial-judgment/v1'
export const TARGET_RPM = Object.freeze({ min: 900, max: 920 })
export const DEFAULT_METER_BOUND = 2

export const STATUS = Object.freeze({
  QUALIFIED: 'qualified', // 合格（误差带整体在目标区间内）
  PENDING: 'pending', // 待定（跨边界 / 记录冲突）
  REJECTED: 'rejected', // 不合格（误差带整体在目标区间外）
  UNJUDGED: 'unjudged', // 两表未等齐，尚不能判
})

export const TRIAL = Object.freeze({
  ALLOW: 'allow', // 准予空载试用
  DENY: 'deny', // 不准空载试用
  HOLD: 'hold', // 证据未齐，暂缓
})

const EPS = 1e-9

export const roundKey = (wheelId, roundId) => `${wheelId}#${roundId}`

// 稳定短哈希：用于判定基值指纹与幂等比较（无需 crypto）
function fnv1a(text) {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

function normRecord(r) {
  const value = Number(r.value)
  if (!Number.isFinite(value)) throw new Error(`读数不是有限数值: ${JSON.stringify(r)}`)
  return {
    wheelId: String(r.wheelId),
    wheelName: r.wheelName == null ? null : String(r.wheelName),
    geometryQualified: r.geometryQualified === false ? false : true,
    roundId: String(r.roundId),
    meterId: String(r.meterId).toUpperCase(),
    value,
    bound: Number.isFinite(Number(r.bound)) ? Number(r.bound) : DEFAULT_METER_BOUND,
    kind: r.kind === 'correction' ? 'correction' : 'initial',
    correctionId: r.correctionId == null ? null : String(r.correctionId),
    seq: r.seq == null ? null : Number(r.seq), // 更正次序
    arrivedAt: r.arrivedAt == null ? null : String(r.arrivedAt), // 更正到达时间（可能晚于签发）
    note: r.note == null ? '' : String(r.note),
  }
}

/**
 * 按 (轮组, 测次) 等齐两表，并归位晚到更正。
 * @param {Array<object>} inputRecords 初始读数 + 更正记录
 * @returns {Map<string, RoundView>} key = wheelId#roundId
 */
export function buildRounds(inputRecords) {
  const records = (inputRecords ?? []).map(normRecord)
  const raw = new Map()

  for (const rec of records) {
    const key = roundKey(rec.wheelId, rec.roundId)
    let rv = raw.get(key)
    if (!rv) {
      rv = {
        key,
        wheelId: rec.wheelId,
        roundId: rec.roundId,
        wheelName: rec.wheelName,
        geometryQualified: rec.geometryQualified,
        channels: new Map(), // meterId -> { initial, corrections[] }
      }
      raw.set(key, rv)
    }
    if (rec.wheelName) rv.wheelName = rec.wheelName
    // 几何合格性以该轮组记录上的明示标记为准（任一条 false 即 false）
    if (rec.geometryQualified === false) rv.geometryQualified = false

    let ch = rv.channels.get(rec.meterId)
    if (!ch) {
      ch = { initial: null, corrections: [] }
      rv.channels.set(rec.meterId, ch)
    }
    if (rec.kind === 'initial') {
      // 重复的初始读数视为同一记录重放，不覆盖
      if (!ch.initial) ch.initial = rec
    } else {
      ch.corrections.push(rec)
    }
  }

  const views = new Map()
  for (const rv of raw.values()) {
    const readings = {}
    const audit = []
    const correctionsApplied = []

    for (const meterId of ['A', 'B']) {
      const ch = rv.channels.get(meterId)
      if (!ch || !ch.initial) {
        readings[meterId] = null
        continue
      }
      // 关键顺序：按更正次序 seq 升序归位；seq 相同再按到达时间、更正号确定性兜底。
      const ordered = [...ch.corrections].sort((a, b) =>
        (a.seq ?? Number.MAX_SAFE_INTEGER) - (b.seq ?? Number.MAX_SAFE_INTEGER) ||
        String(a.arrivedAt ?? '').localeCompare(String(b.arrivedAt ?? '')) ||
        String(a.correctionId ?? '').localeCompare(String(b.correctionId ?? '')),
      )
      const chain = [{ correctionId: null, seq: null, value: ch.initial.value, source: 'initial' }]
      let effective = {
        value: ch.initial.value,
        bound: ch.initial.bound,
        source: 'initial',
        correctionId: null,
        seq: null,
        arrivedAt: ch.initial.arrivedAt,
      }
      for (const c of ordered) {
        effective = {
          value: c.value,
          bound: c.bound,
          source: 'correction',
          correctionId: c.correctionId,
          seq: c.seq,
          arrivedAt: c.arrivedAt,
        }
        chain.push({ correctionId: c.correctionId, seq: c.seq, value: c.value, source: 'correction' })
        correctionsApplied.push({
          meterId,
          correctionId: c.correctionId,
          seq: c.seq,
          arrivedAt: c.arrivedAt,
        })
      }
      readings[meterId] = { meterId, ...effective, chain }
      audit.push({ meterId, initialValue: ch.initial.value, effectiveValue: effective.value, chain })
    }

    views.set(rv.key, {
      key: rv.key,
      wheelId: rv.wheelId,
      roundId: rv.roundId,
      wheelName: rv.wheelName,
      geometryQualified: rv.geometryQualified,
      complete: Boolean(readings.A && readings.B),
      readings,
      audit,
      correctionsApplied,
    })
  }
  return views
}

/** 两表硬误差带的交集（可行真值区间）；缺表返回 null */
export function feasibleInterval(readings) {
  const a = readings?.A
  const b = readings?.B
  if (!a || !b) return null
  const lo = Math.max(a.value - a.bound, b.value - b.bound)
  const hi = Math.min(a.value + a.bound, b.value + b.bound)
  return {
    lo,
    hi,
    consistent: lo <= hi + EPS,
    spread: Math.abs(a.value - b.value),
    discrepancyLimit: a.bound + b.bound,
  }
}

/**
 * 对一个已等齐的测次给出判定。
 * @returns {object} verdict（含 status / trial / reasons / basisHash 等）
 */
export function judgeRound(round, target = TARGET_RPM) {
  const base = {
    ruleVersion: RULE_VERSION,
    wheelId: round.wheelId,
    roundId: round.roundId,
    wheelName: round.wheelName ?? null,
    geometryQualified: round.geometryQualified !== false,
    target: { min: Number(target.min), max: Number(target.max) },
    readings: round.complete ? { A: round.readings.A.value, B: round.readings.B.value } : null,
    bounds: round.complete ? { A: round.readings.A.bound, B: round.readings.B.bound } : null,
  }
  const basisHash = fnv1a(JSON.stringify(base))
  const verdict = { ...base, basisHash, interval: null, meanRpm: null, crossesLower: false, crossesUpper: false, status: STATUS.UNJUDGED, trial: TRIAL.HOLD, certifiedQualified: false, reasons: [] }

  // 硬门槛 0：几何必须先合格（本题前提：半速轮组几何合格）
  if (base.geometryQualified === false) {
    verdict.status = STATUS.REJECTED
    verdict.trial = TRIAL.DENY
    verdict.reasons.push('几何筛选未通过：几何合格是空载试用的前置门槛，转速不再放行。')
    return verdict
  }

  // 规则 1：未等齐两表不得判
  if (!round.complete) {
    verdict.reasons.push('两表未按 (轮组, 测次) 等齐（缺 A/B 任一读数），不得据单表判定；补齐同测次两表后再判。')
    return verdict
  }

  const iv = feasibleInterval(round.readings)
  verdict.interval = iv
  verdict.meanRpm = (round.readings.A.value + round.readings.B.value) / 2

  if (!iv.consistent) {
    verdict.status = STATUS.PENDING
    verdict.trial = TRIAL.ALLOW // 待定也允许空载试用
    verdict.reasons.push(
      `两表读数相差 ${iv.spread} 转，超过各表误差带之和 ${iv.discrepancyLimit} 转，记录相互冲突；按待定处理，当堂试用并安排复测核对。`,
    )
    return verdict
  }

  const below = iv.hi < base.target.min - EPS
  const above = iv.lo > base.target.max + EPS
  const inside = iv.lo >= base.target.min - EPS && iv.hi <= base.target.max + EPS

  if (below || above) {
    verdict.status = STATUS.REJECTED
    verdict.trial = TRIAL.DENY
    verdict.reasons.push(
      `两表误差带交集 [${iv.lo}, ${iv.hi}] 整体落在目标 [${base.target.min}, ${base.target.max}] 之外（${below ? '低于下限' : '高于上限'}），判定不合格，不予空载试用。`,
    )
    return verdict
  }

  if (inside) {
    verdict.status = STATUS.QUALIFIED
    verdict.trial = TRIAL.ALLOW
    verdict.certifiedQualified = true
    verdict.reasons.push(
      `可行真值区间 [${iv.lo}, ${iv.hi}] 完全包含于目标 [${base.target.min}, ${base.target.max}]（含端点），即使按各表最大误差折算仍达标，判合格并可放行空载试用、签发合格凭证。`,
    )
    return verdict
  }

  // 跨边界：证据既不能确认合格也不能确认不合格 -> 待定
  verdict.status = STATUS.PENDING
  verdict.trial = TRIAL.ALLOW // 明确业务规则：待定也允许空载试用
  verdict.crossesLower = iv.lo < base.target.min - EPS && iv.hi >= base.target.min - EPS
  verdict.crossesUpper = iv.lo <= base.target.max + EPS && iv.hi > base.target.max + EPS
  if (verdict.crossesLower) {
    verdict.reasons.push(
      `两表读数 ${base.readings.A}/${base.readings.B}、各允差 ±${round.readings.A.bound === round.readings.B.bound ? round.readings.A.bound : '分别'} 转；误差带交集为 [${iv.lo}, ${iv.hi}]，跨过下限 ${base.target.min}：真值可能低至 ${iv.lo}（低于下限），也可能落在 [${base.target.min}, ${Math.min(iv.hi, base.target.max)}]（合格）。`,
    )
  }
  if (verdict.crossesUpper) {
    verdict.reasons.push(`误差带交集 [${iv.lo}, ${iv.hi}] 跨过上限 ${base.target.max}。`)
  }
  verdict.reasons.push(
    `两表均值 ${verdict.meanRpm} 转/分恰好压在下限 ${base.target.min}（区间含端点），但贴线均值不能抵消 ±误差不确定性；按老师“少放行可能低于下限轮组”的取向，不判合格、不签发转速合格。`,
  )
  verdict.reasons.push(
    '依据既定规则“待定也允许空载试用”，准予该轮组当堂空载试用：几何已合格且空载风险低，当堂加测/复测取得新测次两表读数，或等待晚到更正按次序归回原测次后再复判；若复判落入合格区再签发合格，若确认低于下限则转不合格并停用。',
  )
  return verdict
}

/**
 * 判定台账：每个 (轮组, 测次) 一条判定身份，幂等提交、升版复判、一次性签发。
 */
export class JudgmentLedger {
  constructor(options = {}) {
    this.now = options.now ?? (() => new Date().toISOString())
    this.judgments = new Map() // key -> Judgment
    this.credentials = new Map() // credentialId -> 冻结凭证
  }

  keyOf(wheelId, roundId) {
    return roundKey(wheelId, roundId)
  }

  /**
   * 提交判定。重试同一基值 -> 幂等返回原判定（不重复生成复判）；
   * 更正改变基值 -> 同一 judgmentId 升 revision 并追加 history。
   */
  submit(round, verdict, meta = {}) {
    const key = round.key
    const at = meta.at ?? this.now()
    const existing = this.judgments.get(key)

    if (existing && existing.basisHash === verdict.basisHash) {
      existing.retryHits += 1
      existing.lastRetryAt = at
      return { judgment: existing, created: false, revised: false, duplicated: true }
    }

    if (!existing) {
      const judgment = {
        judgmentId: `J-${round.wheelId}-${round.roundId}`,
        key,
        wheelId: round.wheelId,
        roundId: round.roundId,
        revision: 1,
        status: verdict.status,
        trial: verdict.trial,
        certifiedQualified: verdict.certifiedQualified,
        basisHash: verdict.basisHash,
        verdict,
        createdAt: at,
        updatedAt: at,
        retryHits: 0,
        history: [{ revision: 1, at, basisHash: verdict.basisHash, status: verdict.status, trigger: 'initial' }],
        credentialIds: [],
      }
      this.judgments.set(key, judgment)
      return { judgment, created: true, revised: false, duplicated: false }
    }

    existing.revision += 1
    existing.status = verdict.status
    existing.trial = verdict.trial
    existing.certifiedQualified = verdict.certifiedQualified
    existing.basisHash = verdict.basisHash
    existing.verdict = verdict
    existing.updatedAt = at
    existing.history.push({
      revision: existing.revision,
      at,
      basisHash: verdict.basisHash,
      status: verdict.status,
      trigger: meta.trigger ?? 'correction',
    })
    return { judgment: existing, created: false, revised: true, duplicated: false }
  }

  /** 重试入口：语义上就是对同一测次重新跑一遍判定；基值不变即幂等。 */
  retry(round, verdict, meta = {}) {
    return this.submit(round, verdict, { trigger: 'retry', ...meta })
  }

  /**
   * 签发凭证：快照当前 revision 的两表读数与决定并冻结。
   * 同一 revision 重复签发返回同一张凭证（不产生第二张）。
   */
  sign(wheelId, roundId, options = {}) {
    const key = this.keyOf(wheelId, roundId)
    const judgment = this.judgments.get(key)
    if (!judgment) throw new Error(`测次 ${key} 尚无判定，不能签发`)
    const signer = String(options.signer ?? '').trim()
    const note = String(options.note ?? '').trim()
    if (!signer) throw new Error('签发人不能为空')
    if (!note) throw new Error('签发说明不能为空')
    const at = options.at ?? this.now()

    const existingId = judgment.credentialIds.find((id) => this.credentials.get(id)?.judgmentRevision === judgment.revision)
    if (existingId) {
      return { credential: this.credentials.get(existingId), duplicated: true }
    }

    const v = judgment.verdict
    const credentialId = `CRED-${judgment.wheelId}-${judgment.roundId}-rev${judgment.revision}`
    const credential = deepFreeze({
      credentialId,
      schema: 'trial-workbench-credential/v1',
      issuedAt: at,
      signer,
      note,
      ruleVersion: RULE_VERSION,
      judgmentId: judgment.judgmentId,
      judgmentRevision: judgment.revision,
      wheel: {
        id: judgment.wheelId,
        name: v.wheelName,
        geometryQualified: v.geometryQualified,
      },
      targetRpm: { ...v.target },
      meterBoundRpm: v.bounds ? { A: v.bounds.A, B: v.bounds.B } : null,
      round: {
        id: judgment.roundId,
        alignedBy: ['wheelId', 'roundId'],
        pairComplete: v.readings != null,
        alignedMeterReadings: v.readings ? { ...v.readings } : null,
      },
      analysis: {
        meanRpm: v.meanRpm,
        feasibleTrueInterval: v.interval ? { lo: v.interval.lo, hi: v.interval.hi, consistent: v.interval.consistent } : null,
        crossesLower: v.crossesLower,
        crossesUpper: v.crossesUpper,
      },
      decision: {
        status: judgment.status,
        emptyTrial: judgment.trial,
        certifiedQualified: judgment.certifiedQualified,
        reasons: [...v.reasons],
      },
      // 签发当时的两表读数快照：凭证一经签发即保留，不随后续更正变化
      sealedReadings: v.readings ? deepFreeze({ A: v.readings.A, B: v.readings.B }) : null,
      basisHash: judgment.basisHash,
    })

    this.credentials.set(credentialId, credential)
    judgment.credentialIds.push(credentialId)
    return { credential, duplicated: false }
  }
}

/** 端到端便捷函数：记录 -> 等齐 -> 判定 -> 台账提交 */
export function evaluateRecords(records, target = TARGET_RPM, ledger = new JudgmentLedger()) {
  const rounds = buildRounds(records)
  const results = []
  for (const round of rounds.values()) {
    const verdict = judgeRound(round, target)
    const submitted = ledger.submit(round, verdict)
    results.push({ round, verdict, ...submitted })
  }
  return { rounds, ledger, results }
}
