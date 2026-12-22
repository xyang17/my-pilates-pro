import { createClient } from '@supabase/supabase-js'
import { NextRequest, NextResponse } from 'next/server'
import { lastPerformanceForClient } from '@/lib/lastExercise'

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

// GET /api/classes/[id]/exercises
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const userId = req.headers.get('x-user-id')
    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const { id } = await params

    const { data, error } = await supabaseAdmin
      .from('class_exercise_instance')
      .select(`
        *,
        master_exercise(id, name_en, name_cn, featured_image_url, description_en, description_cn, instructions_en)
      `)
      .eq('class_id', id)
      .order('order', { ascending: true })

    if (error) return NextResponse.json({ error: error.message }, { status: 400 })

    return NextResponse.json(data)
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
}

// POST /api/classes/[id]/exercises — add an exercise to a class
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const userId = req.headers.get('x-user-id')
    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const { id } = await params
    const body = await req.json()

    // 调用方明确给了 order（复制/排序会传）就直接用，别为了「最大 order + 1」
    // 先 SELECT 一次。以前每次加动作都要先查再插，两趟串行的数据库往返。
    let nextOrder = 1
    if (body.order === undefined || body.order === null) {
      const { data: existing } = await supabaseAdmin
        .from('class_exercise_instance')
        .select('order')
        .eq('class_id', id)
        .order('order', { ascending: false })
        .limit(1)
      nextOrder = existing && existing.length > 0 ? existing[0].order + 1 : 1
    }

    // 预填优先级：调用方传了值 > 这个学员上次练这个动作的组次重量（私教课）> 动作库默认值
    //
    // 【prefill: false 时整个跳过】复制课程走的就是这条路。
    // 复制要的是「跟原计划一模一样」，如果原来那个动作的组数/次数/重量本来就是空的
    // （比如只写了时长的平板支撑、或者只留了句备注），这里的预填会给它塞上
    // 学员上次的数据或动作库默认值——复制出来的计划就跟原计划不一样了。
    // 实测过：梁晓涵 10-07 那节课原本 9 个动作有组数，复制到 10-14 变成了 10 个。
    const allowPrefill = body.prefill !== false
    let defaults: any = {}
    let lastFilled = false
    if (allowPrefill && body.exercise_id && body.sets == null && body.reps == null && body.weight == null) {
      const { data: cls } = await supabaseAdmin.from('class')
        .select('id, date, class_type, assigned_to').eq('id', id).maybeSingle()
      if (cls?.class_type === 'private' && cls.assigned_to) {
        const last = (await lastPerformanceForClient(cls.assigned_to, [body.exercise_id], {
          excludeClassId: cls.id, beforeOrOn: cls.date,
        }))[body.exercise_id]
        if (last) {
          defaults = {
            default_sets: last.sets, default_reps: last.reps, default_weight: last.weight,
            default_weight_unit: last.weight_unit, default_duration: last.duration, default_duration_unit: last.duration_unit,
          }
          lastFilled = true
        }
      }
    }
    if (allowPrefill && !lastFilled && body.exercise_id && body.sets == null && body.reps == null && body.weight == null) {
      const { data: master } = await supabaseAdmin
        .from('master_exercise')
        .select('default_sets, default_reps, default_weight, default_weight_unit, default_duration, default_duration_unit')
        .eq('id', body.exercise_id)
        .single()
      if (master) defaults = master
    }

    const { data, error } = await supabaseAdmin
      .from('class_exercise_instance')
      .insert([{
        class_id: id,
        exercise_id: body.exercise_id,
        sets: body.sets ?? defaults.default_sets ?? null,
        reps: body.reps ?? defaults.default_reps ?? null,
        weight: body.weight ?? defaults.default_weight ?? null,
        weight_unit: body.weight_unit || defaults.default_weight_unit || 'kg',
        duration: body.duration ?? defaults.default_duration ?? null,
        duration_unit: body.duration_unit || defaults.default_duration_unit || 'minutes',
        order: body.order ?? nextOrder,      // ?? 不是 ||：order 传 0 也要当成有效值
        instance_notes: body.instance_notes || null,
      }])
      .select(`
        *,
        master_exercise(id, name_en, name_cn, featured_image_url)
      `)

    if (error) return NextResponse.json({ error: error.message }, { status: 400 })

    return NextResponse.json({ ...data[0], prefilled_from_last: lastFilled }, { status: 201 })
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
}

// DELETE /api/classes/[id]/exercises?instance_id=xxx
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const userId = req.headers.get('x-user-id')
    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const instanceId = req.nextUrl.searchParams.get('instance_id')
    if (!instanceId) return NextResponse.json({ error: 'instance_id required' }, { status: 400 })

    const { error } = await supabaseAdmin
      .from('class_exercise_instance')
      .delete()
      .eq('id', instanceId)

    if (error) return NextResponse.json({ error: error.message }, { status: 400 })

    return NextResponse.json({ message: 'Removed' })
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
}
