import { createClient } from '@supabase/supabase-js'
import { NextRequest, NextResponse, after } from 'next/server'
import { projectClassListForRole } from '@/lib/db'
import { notifyClient } from '@/lib/notifications'

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

// GET /api/classes
export async function GET(req: NextRequest) {
  try {
    const userId = req.headers.get('x-user-id')
    const userRole = req.headers.get('x-user-role')
    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    // ADMIN sees all classes; TRAINERs see classes they created; clients see their own
    if (userRole === 'ADMIN' || userRole === 'TRAINER') {
      let query = supabaseAdmin
        .from('class')
        .select('*')
        .order('date', { ascending: false })
        // 教练的「课程训练」列表只放自己带的课；学员的自我练习去学员详情页里看
        .neq('class_type', 'self_practice')

      if (userRole === 'TRAINER') query = query.eq('created_by', userId)

      const { data, error } = await query
      if (error) return NextResponse.json({ error: error.message }, { status: 400 })
      return NextResponse.json(data)
    }

    // 学员：被指派的私教课 + 自己创建的 + 已报名的团课。
    // 分开查再合并，避免 PostgREST 的 or(...in...) 语法出问题。
    const { data: enrolled, error: enrolledErr } = await supabaseAdmin
      .from('class_enrollment')
      .select('class_id')
      .eq('student_id', userId)

    // 查询失败时必须报错。以前静默吞掉，学员会看到一个空的「我的课程」，
    // 看起来像「课没同步过去」，实际是数据库权限问题。
    if (enrolledErr) {
      return NextResponse.json(
        { error: `读取报名记录失败：${enrolledErr.message}` }, { status: 500 })
    }

    const enrolledIds = [...new Set((enrolled || []).map(e => e.class_id).filter(Boolean))]

    const [ownRes, enrolledRes] = await Promise.all([
      supabaseAdmin
        .from('class')
        .select('*')
        .or(`created_by.eq.${userId},assigned_to.eq.${userId}`),
      enrolledIds.length > 0
        ? supabaseAdmin.from('class').select('*').in('id', enrolledIds)
        : Promise.resolve({ data: [], error: null }),
    ])

    if (ownRes.error) return NextResponse.json({ error: ownRes.error.message }, { status: 400 })
    if (enrolledRes.error) return NextResponse.json({ error: enrolledRes.error.message }, { status: 400 })

    const byId = new Map<string, any>()
    ;[...(ownRes.data || []), ...(enrolledRes.data || [])].forEach(c => byId.set(c.id, c))
    const merged = [...byId.values()].sort((a, b) => (b.date || '').localeCompare(a.date || ''))

    // 会员视角按白名单投影，营收类字段不会返回
    return NextResponse.json(projectClassListForRole(merged, userRole))
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
}

// POST /api/classes
export async function POST(req: NextRequest) {
  try {
    const userId = req.headers.get('x-user-id')
    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const body = await req.json()

    const { data, error } = await supabaseAdmin
      .from('class')
      .insert([{
        name:             body.name,
        date:             body.date,
        start_time:       body.start_time       || null,
        duration:         body.duration         || 60,
        type:             body.discipline       || body.type || 'Pilates',
        discipline:       body.discipline       || body.type || 'Pilates',
        class_type:       body.class_type       || 'private',
        level:            body.level            || 'beginner',
        description:      body.description      || null,
        max_capacity:     body.max_capacity      || null,
        // 团课名额。booking 那边数名额用的是 capacity，不是 max_capacity，
        // 以前这里没接，复制一节团课名额就丢了，预约人数判断跟着错。
        capacity:         body.capacity ?? null,
        // price 用 != null 判断，不要用真值判断：免费课 price = 0 会被当成没填价。
        price:            body.price != null && body.price !== '' ? parseFloat(body.price) : null,
        color:            body.color            || '#9B7DB5',
        cover_image_url:  body.cover_image_url  || null,
        trainer_id:       body.trainer_id       || null,
        status:           'planned',
        created_by:       userId,
        assigned_to:      body.assigned_to      || null,
        notes:            body.notes            || null,
        // 按次收费标记必须能传进来。不接的话，复制一节「按次收费」学员的课，
        // 新课没有这个标记，完成时就会被 autoLinkPackage 自动扣进课时包——算错钱。
        pay_per_class:    body.pay_per_class === true,
      }])
      .select()
      .single()

    if (error) return NextResponse.json({ error: error.message }, { status: 400 })

    // 「复制课程」会把所有动作放在同一个请求里带上来。以前是建完课以后，前端对每个动作
    // 串行 POST 一次 /exercises —— 6 个动作就是 6 个函数调用 + 12 次数据库往返，
    // 页面要等很久。这里一次性批量插入，失败就把刚建的课删掉，不留半节缺动作的课。
    const bulkExercises = Array.isArray(body.exercises) ? body.exercises : []
    if (bulkExercises.length > 0) {
      const valid = bulkExercises.filter(
        (ex: any) => ex && typeof ex.exercise_id === 'string' && ex.exercise_id
      )
      if (valid.length !== bulkExercises.length) {
        await supabaseAdmin.from('class').delete().eq('id', data.id)
        return NextResponse.json({ error: '动作列表里有缺少 exercise_id 的项，已取消创建' }, { status: 400 })
      }
      const { error: exError } = await supabaseAdmin.from('class_exercise_instance').insert(
        valid.map((ex: any, i: number) => ({
          class_id:        data.id,
          exercise_id:     ex.exercise_id,
          sets:            ex.sets ?? null,
          reps:            ex.reps ?? null,
          weight:          ex.weight ?? null,
          weight_unit:     ex.weight_unit || 'kg',
          duration:        ex.duration ?? null,
          duration_unit:   ex.duration_unit || 'minutes',
          instance_notes:  ex.instance_notes || null,
          order:           ex.order ?? i + 1,
        }))
      )
      if (exError) {
        // 补偿：不留下一节少动作的课；删课失败也只能把原错误报出去。
        await supabaseAdmin.from('class').delete().eq('id', data.id)
        return NextResponse.json(
          { error: `复制动作失败，已撤销新建的课程：${exError.message}` },
          { status: 400 },
        )
      }
    }

    // Insert class photos if provided
    if (body.photos && body.photos.length > 0) {
      await supabaseAdmin.from('class_photo').insert(
        body.photos.map((url: string, i: number) => ({
          class_id:   data.id,
          url,
          sort_order: i,
        }))
      )
    }

    // 私教课排给了某个学员，通知他。发消息失败不影响课已经建好。
    // 通知要再查教练名字、收件人角色再 insert，是好几步；放进 after() 等响应发完再做，
    // 不让教练建完课还干等通知落库。
    if (data.assigned_to && data.class_type !== 'self_practice') {
      after(async () => {
        try {
          const { data: coach } = await supabaseAdmin
            .from('user').select('name, email').eq('id', userId).single()
          const who = coach?.name || coach?.email || '教练'
          await notifyClient({
            clientId: data.assigned_to,
            type: 'class_scheduled',
            title: `${who} 给你排了新课`,
            body: `${data.name}　${data.date}` + (data.start_time ? ` ${String(data.start_time).slice(0, 5)}` : ''),
            link: `/dashboard/classes/${data.id}`,
            fromTrainerId: userId,
            dedupeKey: `class_new:${data.id}`,
          })
        } catch (e: any) {
          console.error('[classes] notify failed:', e?.message)
        }
      })
    }

    return NextResponse.json(
      bulkExercises.length > 0 ? { ...data, exercises_copied: bulkExercises.length } : data,
      { status: 201 },
    )
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
}
