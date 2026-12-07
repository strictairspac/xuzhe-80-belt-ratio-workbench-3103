import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildRounds,
  judgeRound,
  feasibleInterval,
  JudgmentLedger,
  STATUS,
  TRIAL,
  TARGET_RPM,
} from '../judgment.mjs'

const pair = (a, b, opts = {}) => [
  { wheelId: 'W1', wheelName: '半速轮组', geometryQualified: true, roundId: 'R1', meterId: 'A', kind: 'initial', value: a, bound: 2, ...opts.a },
  { wheelId: 'W1', wheelName: '半速轮组', geometryQualified: true, roundId: 'R1', meterId: 'B', kind: 'initial', value: b, bound: 2, ...opts.b },
]

function judgePair(a, b, recordsExtra = []) {
  const rounds = buildRounds([...pair(a, b), ...recordsExtra])
  const round = rounds.get('W1#R1')
  return { round, verdict: judgeRound(round) }
}

test('本题案例 899/901：误差带交集 [899,901] 跨 900 下限 -> 待定，但允许空载试用且不判合格', () => {
  const { round, verdict } = judgePair(899, 901)
  assert.equal(round.complete, true)
  assert.deepEqual([round.readings.A.value, round.readings.B.value], [899, 901])
  assert.deepEqual([verdict.interval.lo, verdict.interval.hi], [899, 901])
  assert.equal(verdict.meanRpm, 900)
  assert.equal(verdict.crossesLower, true)
  assert.equal(verdict.status, STATUS.PENDING)
  assert.equal(verdict.trial, TRIAL.ALLOW) // 待定也允许空载试用
  assert.equal(verdict.certifiedQualified, false)
  assert.match(verdict.reasons.join(' '), /下限 900/)
})

test('对照：900/902 的交集恰为 [900,902]，含端点满足下限 -> 合格放行', () => {
  const { verdict } = judgePair(900, 902)
  assert.deepEqual([verdict.interval.lo, verdict.interval.hi], [900, 902])
  assert.equal(verdict.status, STATUS.QUALIFIED)
  assert.equal(verdict.trial, TRIAL.ALLOW)
  assert.equal(verdict.certifiedQualified, true)
})

test('对照：890/892 的误差带整体低于 900 -> 不合格且不予试用', () => {
  const { verdict } = judgePair(890, 892)
  assert.deepEqual([verdict.interval.lo, verdict.interval.hi], [890, 892])
  assert.equal(verdict.status, STATUS.REJECTED)
  assert.equal(verdict.trial, TRIAL.DENY)
  assert.equal(verdict.certifiedQualified, false)
})

test('对照：905/907 误差带交集在区间内 -> 合格；930/932 整体高于 920 -> 不合格', () => {
  assert.equal(judgePair(905, 907).verdict.status, STATUS.QUALIFIED)
  assert.equal(judgePair(930, 932).verdict.status, STATUS.REJECTED)
})

test('两表读数冲突（差超过误差带之和）-> 待定并允许试用，要求复测', () => {
  // A=890 带±2 -> [888,892]；B=901 带±2 -> [899,903]；交集为空
  const { verdict } = judgePair(890, 901)
  assert.equal(verdict.interval.consistent, false)
  assert.equal(verdict.status, STATUS.PENDING)
  assert.equal(verdict.trial, TRIAL.ALLOW)
  assert.match(verdict.reasons.join(' '), /冲突/)
})

test('规则1：按轮组+测次等齐，不同测次/轮组的读数互不串配；缺表不判', () => {
  const records = [
    ...pair(899, 901), // W1#R1 完整
    { wheelId: 'W1', roundId: 'R2', meterId: 'A', kind: 'initial', value: 905, bound: 2 }, // R2 只有 A
    { wheelId: 'W2', roundId: 'R1', meterId: 'A', kind: 'initial', value: 910, bound: 2 },
    { wheelId: 'W2', roundId: 'R1', meterId: 'B', kind: 'initial', value: 912, bound: 2 },
  ]
  const rounds = buildRounds(records)
  assert.equal(rounds.size, 3)
  const r1 = rounds.get('W1#R1')
  assert.equal(r1.complete, true)
  assert.deepEqual([r1.readings.A.value, r1.readings.B.value], [899, 901])
  const r2 = rounds.get('W1#R2')
  assert.equal(r2.complete, false)
  assert.equal(judgeRound(r2).status, STATUS.UNJUDGED)
  assert.equal(judgeRound(r2).trial, TRIAL.HOLD)
  const w2 = rounds.get('W2#R1')
  assert.equal(judgeRound(w2).status, STATUS.QUALIFIED)
})

test('规则2：晚到更正归回原测次，并按更正次序 seq（而非到达时间）覆盖读数', () => {
  const records = [
    ...pair(890, 892), // 初始同测次两表，本就整体低于下限
    // seq=2 的更正先到达，把 A 改成 888
    { wheelId: 'W1', roundId: 'R1', meterId: 'A', kind: 'correction', correctionId: 'C-2', seq: 2, arrivedAt: '2026-12-07T10:05:00Z', value: 888, bound: 2 },
    // seq=1 的更正晚到达，把 A 改成 894
    { wheelId: 'W1', roundId: 'R1', meterId: 'A', kind: 'correction', correctionId: 'C-1', seq: 1, arrivedAt: '2026-12-07T10:10:00Z', value: 894, bound: 2 },
  ]
  const rounds = buildRounds(records)
  assert.equal(rounds.size, 1, '更正必须归回原测次，不得新建测次')
  const round = rounds.get('W1#R1')
  // 按更正次序：初始890 -> seq1=894 -> seq2=888，最终 A=888（若按到达顺序会错成 894）
  assert.equal(round.readings.A.value, 888)
  assert.equal(round.readings.B.value, 892)
  assert.deepEqual(round.audit[0].chain.map((c) => c.value), [890, 894, 888])
  const verdict = judgeRound(round)
  // 最终交集 [890,890] 仍整体低于 900 -> 不合格
  assert.deepEqual([verdict.interval.lo, verdict.interval.hi], [890, 890])
  assert.equal(verdict.status, STATUS.REJECTED)
})

test('规则2补充：更正把边界案例修正进合格区 -> 复判转合格', () => {
  const records = [
    ...pair(899, 901),
    { wheelId: 'W1', roundId: 'R1', meterId: 'A', kind: 'correction', correctionId: 'C-1', seq: 1, arrivedAt: '2026-12-07T10:00:00Z', value: 901, bound: 2 },
    { wheelId: 'W1', roundId: 'R1', meterId: 'B', kind: 'correction', correctionId: 'C-2', seq: 2, arrivedAt: '2026-12-07T10:01:00Z', value: 903, bound: 2 },
  ]
  const round = buildRounds(records).get('W1#R1')
  const verdict = judgeRound(round)
  // A=901 带±2 -> [899,903]；B=903 -> [901,905]；交集 [901,903] 全在 [900,920]
  assert.deepEqual([verdict.interval.lo, verdict.interval.hi], [901, 903])
  assert.equal(verdict.status, STATUS.QUALIFIED)
})

test('规则3：重试同一基值幂等，不重复生成复判；更正改基值只升版不新增判定行', () => {
  const ledger = new JudgmentLedger({ now: (() => { let t = 0; return () => new Date(Date.UTC(2026, 11, 7, 9, 40, t++)).toISOString() })() })
  const { round, verdict } = judgePair(899, 901)

  const r0 = ledger.submit(round, verdict)
  assert.equal(r0.created, true)
  const r1 = ledger.submit(round, verdict)
  const r2 = ledger.retry(round, verdict)
  const r3 = ledger.retry(round, verdict)
  assert.equal(r1.duplicated, true)
  assert.equal(r2.duplicated, true)
  assert.equal(r3.duplicated, true)
  assert.equal(ledger.judgments.size, 1, '同一轮组测次只有一条判定身份')
  const j = ledger.judgments.get('W1#R1')
  assert.equal(j.judgmentId, 'J-W1-R1')
  assert.equal(j.revision, 1)
  assert.equal(j.history.length, 1, '重试不得追加复判历史行')
  assert.equal(j.retryHits, 3)

  // 晚到更正改变基值后重新判定：同一身份升 revision=2，追加一条复判历史
  const corrected = buildRounds([
    ...pair(899, 901),
    { wheelId: 'W1', roundId: 'R1', meterId: 'A', kind: 'correction', correctionId: 'C-1', seq: 1, value: 901, bound: 2 },
    { wheelId: 'W1', roundId: 'R1', meterId: 'B', kind: 'correction', correctionId: 'C-2', seq: 2, value: 903, bound: 2 },
  ]).get('W1#R1')
  const v2 = judgeRound(corrected)
  const r4 = ledger.submit(corrected, v2, { trigger: 'correction' })
  assert.equal(r4.revised, true)
  assert.equal(ledger.judgments.size, 1, '升版不是新增复判记录')
  assert.equal(j.revision, 2)
  assert.equal(j.history.length, 2)
  assert.equal(j.history[1].trigger, 'correction')
  assert.equal(j.status, STATUS.QUALIFIED)
})

test('规则4：签发凭证冻结当时读数与决定；重复签发同版本返回同凭证；更正后旧凭证不变', () => {
  const ledger = new JudgmentLedger({ now: () => '2026-12-07T09:40:00.000Z' })
  const { round, verdict } = judgePair(899, 901)
  ledger.submit(round, verdict)

  const s1 = ledger.sign('W1', 'R1', { signer: '复核老师', note: '待定，准予当堂空载试用' })
  assert.equal(s1.duplicated, false)
  const cred = s1.credential
  assert.equal(cred.credentialId, 'CRED-W1-R1-rev1')
  assert.deepEqual(cred.sealedReadings, { A: 899, B: 901 })
  assert.equal(cred.decision.status, STATUS.PENDING)
  assert.equal(cred.decision.emptyTrial, TRIAL.ALLOW)
  assert.equal(cred.decision.certifiedQualified, false)
  assert.deepEqual(cred.targetRpm, { min: 900, max: 920 })
  assert.deepEqual(cred.analysis.feasibleTrueInterval, { lo: 899, hi: 901, consistent: true })
  assert.ok(Object.isFrozen(cred) && Object.isFrozen(cred.sealedReadings))

  // 同一 revision 重复签发 -> 同一张凭证
  const s2 = ledger.sign('W1', 'R1', { signer: '复核老师', note: '再点一次签发' })
  assert.equal(s2.duplicated, true)
  assert.equal(s2.credential, cred)
  assert.equal(ledger.credentials.size, 1)

  // 之后晚到更正归位，判定升版并签发新凭证；旧凭证保留当时的 899/901 与待定决定
  const corrected = buildRounds([
    ...pair(899, 901),
    { wheelId: 'W1', roundId: 'R1', meterId: 'A', kind: 'correction', correctionId: 'C-1', seq: 1, value: 901, bound: 2 },
    { wheelId: 'W1', roundId: 'R1', meterId: 'B', kind: 'correction', correctionId: 'C-2', seq: 2, value: 903, bound: 2 },
  ]).get('W1#R1')
  const v2 = judgeRound(corrected)
  ledger.submit(corrected, v2)
  const s3 = ledger.sign('W1', 'R1', { signer: '复核老师', note: '更正归位后复判合格' })
  assert.equal(s3.credential.credentialId, 'CRED-W1-R1-rev2')
  assert.deepEqual(s3.credential.sealedReadings, { A: 901, B: 903 })
  assert.equal(s3.credential.decision.status, STATUS.QUALIFIED)
  // 旧凭证未被改写
  assert.deepEqual(cred.sealedReadings, { A: 899, B: 901 })
  assert.equal(cred.decision.status, STATUS.PENDING)
  assert.equal(ledger.credentials.size, 2)

  // 冻结凭证不可篡改（严格模式下赋值抛错）
  assert.throws(() => { cred.sealedReadings.A = 900 }, TypeError)
})

test('几何不合格是独立硬门槛：即使转速读数漂亮也不放行', () => {
  const rounds = buildRounds(pair(905, 910).map((r) => ({ ...r, geometryQualified: false })))
  const round = rounds.get('W1#R1')
  const verdict = judgeRound(round)
  assert.equal(verdict.status, STATUS.REJECTED)
  assert.equal(verdict.trial, TRIAL.DENY)
  assert.match(verdict.reasons.join(' '), /几何/)
})

test('目标区间可参数化且默认就是 900–920', () => {
  assert.deepEqual(TARGET_RPM, { min: 900, max: 920 })
  const { verdict } = judgePair(899, 901, [])
  assert.equal(verdict.target.min, 900)
  assert.equal(verdict.target.max, 920)
})
