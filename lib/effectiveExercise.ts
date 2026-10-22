// 一个动作「现在到底算多少组、多少次、多重」的唯一定义。
//
// 背景：一条 class_exercise_instance 上同时存着三层数据
//   1. 计划值      sets / reps / weight / instance_notes        —— 课前排的
//   2. 实际值      actual_sets / actual_reps / actual_weight / post_note —— 复盘时填的
//   3. 逐组明细    exercise_instance_set[]                      —— 训练容量，最细
//
// 教练的口径是「复盘的时候就是把实际上课没做的改掉，改完就是这节课的完成情况」，
// 所以越具体的数据优先级越高：逐组明细 > 实际值 > 计划值。
//
// 【为什么要单独抽一个文件】
// 这个优先级原来只写在 lib/lastExercise.ts 里，课程详情页和复制各自又读了一遍原始字段，
// 结果三处口径不一致。课时统计也踩过同一个坑（同一个概念前后端各数一遍，见 lib/classCounts.ts）。
// 要显示或搬运「这个动作练了什么」，一律调这里，不要自己读 actual_* 拼。

export interface SetRow {
  reps?: number | null
  weight?: number | null
  weight_unit?: string | null
}

export interface ExerciseLike {
  sets?: number | null
  reps?: number | null
  weight?: number | null
  weight_unit?: string | null
  duration?: number | null
  duration_unit?: string | null
  actual_sets?: number | null
  actual_reps?: number | null
  actual_weight?: number | null
  instance_notes?: string | null
  post_note?: string | null
  set_details?: SetRow[] | null
}

export interface EffectiveParams {
  sets: number | null
  reps: number | null
  weight: number | null
  weight_unit: string | null
  duration: number | null
  duration_unit: string | null
  notes: string
  /** 'sets' = 来自逐组明细，'actual' = 来自复盘填的实际值，'plan' = 还是课前计划值 */
  source: 'sets' | 'actual' | 'plan'
}

const n = (v: unknown): number | null =>
  v === null || v === undefined || v === '' ? null : (Number.isFinite(Number(v)) ? Number(v) : null)

/** 逐组明细里出现次数最多的次数（并列时取先出现的那个） */
function modeReps(rows: SetRow[]): number | null {
  const vals = rows.map(s => n(s.reps)).filter((x): x is number => x !== null)
  if (vals.length === 0) return null
  let best = vals[0]
  let bestCount = 0
  for (const v of vals) {
    const c = vals.filter(x => x === v).length
    if (c > bestCount) { best = v; bestCount = c }
  }
  return best
}

export function effectiveParams(ex: ExerciseLike): EffectiveParams {
  const notes = (ex.post_note ?? ex.instance_notes ?? '') || ''
  const duration = n(ex.duration)
  const duration_unit = ex.duration_unit ?? null

  const sd = (ex.set_details || []).filter(Boolean)
  if (sd.length > 0) {
    const weights = sd.map(s => n(s.weight)).filter((x): x is number => x !== null && x > 0)
    return {
      sets: sd.length,
      reps: modeReps(sd),
      weight: weights.length ? Math.max(...weights) : null,
      weight_unit: sd.find(s => s.weight_unit)?.weight_unit ?? ex.weight_unit ?? null,
      duration, duration_unit, notes, source: 'sets',
    }
  }

  const hasActual = n(ex.actual_sets) !== null || n(ex.actual_reps) !== null || n(ex.actual_weight) !== null
  if (hasActual) {
    return {
      // 实际值里某一项没填就退回该项的计划值——复盘常常只改了重量，组次没动
      sets: n(ex.actual_sets) ?? n(ex.sets),
      reps: n(ex.actual_reps) ?? n(ex.reps),
      weight: n(ex.actual_weight) ?? n(ex.weight),
      weight_unit: ex.weight_unit ?? null,
      duration, duration_unit, notes, source: 'actual',
    }
  }

  return {
    sets: n(ex.sets), reps: n(ex.reps), weight: n(ex.weight),
    weight_unit: ex.weight_unit ?? null,
    duration, duration_unit, notes, source: 'plan',
  }
}

/** 计划值本身（用于「计划 3组×12」这种对比显示） */
export function planParams(ex: ExerciseLike) {
  return {
    sets: n(ex.sets), reps: n(ex.reps), weight: n(ex.weight),
    weight_unit: ex.weight_unit ?? null,
    duration: n(ex.duration), duration_unit: ex.duration_unit ?? null,
    notes: ex.instance_notes || '',
  }
}

/** 「3组 · 12次 · 5kg」这种一行摘要；全空返回 '' */
export function formatParams(p: { sets: number | null; reps: number | null; weight: number | null; weight_unit?: string | null }, lang = 'zh') {
  const zh = lang === 'zh'
  return [
    p.sets != null ? `${p.sets}${zh ? '组' : ' sets'}` : null,
    p.reps != null ? `${p.reps}${zh ? '次' : ' reps'}` : null,
    p.weight != null ? `${p.weight}${p.weight_unit || 'kg'}` : null,
  ].filter(Boolean).join(zh ? ' · ' : ' · ')
}
