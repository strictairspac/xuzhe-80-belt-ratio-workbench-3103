// 本题场景端到端演示：
// 半速轮组（几何合格），目标 900–920 rpm；两表同测同一测次读到 899 / 901，
// 每表最大误差 ±2 rpm。等齐两表 -> 判定 -> 重试幂等 -> 老师签发凭证（落盘快照）。
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildRounds,
  judgeRound,
  JudgmentLedger,
  STATUS,
  TRIAL,
  TARGET_RPM,
} from './judgment.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const outDir = join(here, 'credentials')
mkdirSync(outDir, { recursive: true })

const WHEEL = 'W-SEMI-HALF-01'
const ROUND = 'R1'
const SIGNED_AT = '2026-12-07T09:40:00+08:00' // 课堂签发时刻（演示固定值）

// 1) 原始两表记录：同轮组、同测次
const records = [
  { wheelId: WHEEL, wheelName: '半速·基准轮组', geometryQualified: true, roundId: ROUND, meterId: 'A', kind: 'initial', value: 899, bound: 2 },
  { wheelId: WHEEL, wheelName: '半速·基准轮组', geometryQualified: true, roundId: ROUND, meterId: 'B', kind: 'initial', value: 901, bound: 2 },
]

// 2) 按轮组+测次等齐两表再判
const rounds = buildRounds(records)
const round = rounds.get(`${WHEEL}#${ROUND}`)
const verdict = judgeRound(round, TARGET_RPM)

const ledger = new JudgmentLedger({ now: () => SIGNED_AT })
const first = ledger.submit(round, verdict)

// 3) 课堂上的重试/重复计算：基值不变，不得重复生成复判
const retry1 = ledger.retry(round, verdict)
const retry2 = ledger.retry(round, verdict)

// 4) 老师签发：凭证保留当时两表读数与决定
const { credential, duplicated } = ledger.sign(WHEEL, ROUND, {
  signer: '当班复核老师',
  note: '几何合格；899/901 误差带跨 900 下限，判待定。按“待定也允许空载试用”准予当堂空载试用并加测，不签发转速合格。',
  at: SIGNED_AT,
})
// 重复签发同一 revision -> 同一张凭证
const signAgain = ledger.sign(WHEEL, ROUND, { signer: '当班复核老师', note: '重复点击签发', at: SIGNED_AT })

const file = join(outDir, `${WHEEL}-${ROUND}.credential.json`)
writeFileSync(file, JSON.stringify(credential, null, 2) + '\n', 'utf8')

const label = { [STATUS.QUALIFIED]: '合格', [STATUS.PENDING]: '待定', [STATUS.REJECTED]: '不合格', [STATUS.UNJUDGED]: '未判' }
const trialLabel = { [TRIAL.ALLOW]: '允许空载试用', [TRIAL.DENY]: '不允许空载试用', [TRIAL.HOLD]: '暂缓' }

console.log('=== 试配工作台判定演示 ===')
console.log(`轮组: ${credential.wheel.name} (${WHEEL})  几何合格: ${credential.wheel.geometryQualified}`)
console.log(`目标转速: ${TARGET_RPM.min}–${TARGET_RPM.max} rpm；每表最大误差 ±2 rpm`)
console.log(`等齐读数: 表A=${round.readings.A.value}  表B=${round.readings.B.value}（${round.key}）`)
console.log(`两表均值: ${verdict.meanRpm} rpm`)
console.log(`可行真值区间 I=[${verdict.interval.lo}, ${verdict.interval.hi}]（两表误差带交集）`)
console.log(`判定状态: ${label[verdict.status]}  -> 空载试用: ${trialLabel[verdict.trial]}；签发合格: ${verdict.certifiedQualified}`)
for (const reason of verdict.reasons) console.log(`  · ${reason}`)
console.log(`台账判定条数: ${ledger.judgments.size}；首次提交 created=${first.created}`)
console.log(`重试两次后 retryHits=${first.judgment.retryHits}，复判历史行数=${first.judgment.history.length}（应仍为 1）`)
console.log(`首次签发 credentialId=${credential.credentialId} duplicated=${duplicated}`)
console.log(`重复签发返回同凭证: ${signAgain.duplicated === true && signAgain.credential.credentialId === credential.credentialId}`)
console.log(`凭证已冻结: ${Object.isFrozen(credential)}；快照读数 A=${credential.sealedReadings.A} B=${credential.sealedReadings.B}`)
console.log(`凭证文件: ${file}`)
