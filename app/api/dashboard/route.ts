import { createClient } from '@supabase/supabase-js'
import { NextRequest, NextResponse } from 'next/server'
import { studioToday, addDaysStr, weekdayOfStr } from '@/lib/time'

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

const CLASS_FIELDS = 'id, name, date, start_time, duration, type, discipline, class_type, status, post_summary, assigned_to, created_by'

export async function GET(req: NextRequest) {
  try {
    const userId = req.headers.get('x-user-id')
    const userRole = req.headers.get('x-user-role')
    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    // 用本地日期，不能用 toISOString（会按 UTC 算，晚上容易差一天）
    // 必须按门店时区算「今天」。线上是 UTC，直接用 new Date() 的本地方法，
    // 北京时间凌晨 0-8 点会算成前一天，学员看到「今天没有课程安排」。
    const dateStr = studioToday()
    const monthStart = dateStr.slice(0, 7) + '-01'

    const isTrainer = userRole === 'TRAINER' || userRole === 'ADMIN'

    // ── 学员视角 ──────────────────────────────────────────────
    if (!isTrainer) {
      // 报名表、自己/指派给我的课、待办作业互不依赖，一起发（以前是串行 3 段）。
      const [enrollmentRes, ownRes, homeworkRes] = await Promise.all([
        supabaseAdmin
          .from('class_enrollment')
          .select('class_id')
          .eq('student_id', userId),
        supabaseAdmin
          .from('class')
          .select(CLASS_FIELDS)
          .or(`created_by.eq.${userId},assigned_to.eq.${userId}`),
        supabaseAdmin
          .from('homework')
          .select('id, title, due_date, status, class_id, created_at')
          .eq('student_id', userId)
          .order('due_date', { ascending: true, nullsFirst: false }),
      ])

      const enrolled = enrollmentRes.data
      const enrolledErr = enrollmentRes.error

      // 这里以前不查 error，一旦查询失败（例如表缺授权）就静默变成空数组，
      // 学员端表现为「一节课都没有」，极难排查。宁可报错也不要假装没数据。
      if (enrolledErr) {
        return NextResponse.json(
          { error: `读取报名记录失败：${enrolledErr.message}` }, { status: 500 })
      }

      const enrolledIds = [...new Set((enrolled || []).map(e => e.class_id).filter(Boolean))]

      // 报了名的团课。只有这一段必须等报名表回来才知道要查哪些 id。
      // 分开查再合并，避免 PostgREST 的 or(...in...) 语法出问题
      const enrolledRes = enrolledIds.length > 0
        ? await supabaseAdmin.from('class').select(CLASS_FIELDS).in('id', enrolledIds)
        : { data: [] as any[], error: null }

      const byId = new Map<string, any>()
      ;[...(ownRes.data || []), ...(enrolledRes.data || [])].forEach(c => byId.set(c.id, c))
      const myClasses = [...byId.values()]

      const todayClasses = myClasses
        .filter(c => c.date === dateStr)
        .sort((a, b) => (a.start_time || '').localeCompare(b.start_time || ''))

      // 接下来的课（不含今天），给首页做个「即将上课」提示
      const upcoming = myClasses
        .filter(c => c.date > dateStr)
        .sort((a, b) => (a.date || '').localeCompare(b.date || ''))
        .slice(0, 3)

      // 待完成的作业
      const homework = homeworkRes.data
      const openHomework = (homework || []).filter(h => h.status !== 'completed')

      return NextResponse.json({
        today_classes: (todayClasses || []).map(c => ({ ...c, client_names: [] })),
        upcoming_classes: upcoming || [],
        homework: openHomework,
        homework_count: openHomework.length,
        month_count: 0,
        pending_review: 0,
        client_count: 0,
        date: dateStr,
      })
    }

    // ── 教练视角 ──────────────────────────────────────────────
    // ADMIN 没有 created_by 过滤（要看全店），所以必须显式排掉学员的自我练习，
    // 否则学员在家练一次，教练首页的「本月课时」「待复盘」就会多一条。
    const scopeOwn = (q: any) => {
      const base = q.neq('class_type', 'self_practice')
      return userRole === 'ADMIN' ? base : base.eq('created_by', userId)
    }

    // 首页周视图：?date=YYYY-MM-DD 看某一天的课（默认今天），并返回那一周每天的课数（周条上的小圆点）
    const dateParam = req.nextUrl.searchParams.get('date')
    const viewDate = dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam) ? dateParam : dateStr
    const weekStart = addDaysStr(viewDate, -((weekdayOfStr(viewDate) + 6) % 7))   // 周一
    const weekEnd = addDaysStr(weekStart, 6)

    // 这 5 条互不依赖，以前是 5 次串行 await（每次都要从美国东部的函数打一次
    // 新加坡数据库）。现在并发发出去，只等一次数据库往返。
    const [todayRes, weekRes, monthRes, pendingRes, clientsRes] = await Promise.all([
      scopeOwn(supabaseAdmin.from('class').select(CLASS_FIELDS).eq('date', viewDate))
        .order('start_time', { ascending: true }),
      scopeOwn(
        supabaseAdmin.from('class').select('date, status').gte('date', weekStart).lte('date', weekEnd)
      ),
      scopeOwn(
        supabaseAdmin.from('class').select('id', { count: 'exact', head: true }).gte('date', monthStart)
      ),
      scopeOwn(
        supabaseAdmin
          .from('class')
          .select('id', { count: 'exact', head: true })
          .eq('status', 'completed')
          .is('post_summary', null)
      ),
      supabaseAdmin
        .from('user')
        .select('id', { count: 'exact', head: true })
        .eq('role', 'CLIENT'),
    ])

    const todayClassesRaw = todayRes.data
    const weekRows = weekRes.data
    const monthCount = monthRes.count
    const pendingReview = pendingRes.count
    const clientCount = clientsRes.count
    const weekCounts: Record<string, number> = {}
    for (const r of (weekRows || []) as { date: string; status: string }[]) {
      if (r.status === 'cancelled') continue
      weekCounts[r.date] = (weekCounts[r.date] || 0) + 1
    }

    const todayClasses = (todayClassesRaw || []) as any[]

    // 今日课程的学员名字：私教看 assigned_to，团课看报名表
    let classesWithClients: any[] = todayClasses
    if (todayClasses.length > 0) {
      const classIds = todayClasses.map(c => c.id)
      const idsFromAssigned = todayClasses.map(c => c.assigned_to).filter(Boolean) as string[]

      // 报名表带出学员名字（PostgREST 的 user 关联），同时查 assigned_to 的私教课学员。
      // 以前是「报名表 → 再查 user」串行两趟，现在这两条并发，一趟等完。
      const [enrollmentRes, assignedRes] = await Promise.all([
        supabaseAdmin
          .from('class_enrollment')
          .select('class_id, student_id, user(id, name, email)')
          .in('class_id', classIds),
        idsFromAssigned.length > 0
          ? supabaseAdmin.from('user').select('id, name, email').in('id', idsFromAssigned)
          : Promise.resolve({ data: [] as any[], error: null }),
      ])

      const enrollments = enrollmentRes.data || []
      const nameMap: Record<string, string> = {}
      ;(assignedRes.data || []).forEach((p: any) => {
        nameMap[p.id] = p.name || p.email || '学员'
      })
      ;(enrollments || []).forEach((e: any) => {
        if (e.user) nameMap[e.student_id] = e.user.name || e.user.email || '学员'
      })

      const enrollMap: Record<string, string[]> = {}
      ;(enrollments || []).forEach(e => {
        if (!enrollMap[e.class_id]) enrollMap[e.class_id] = []
        enrollMap[e.class_id].push(nameMap[e.student_id] || '学员')
      })

      classesWithClients = todayClasses.map(c => {
        const names = enrollMap[c.id] || []
        if (names.length === 0 && c.assigned_to && nameMap[c.assigned_to]) {
          names.push(nameMap[c.assigned_to])
        }
        return { ...c, client_names: names }
      })
    }

    return NextResponse.json({
      today_classes: classesWithClients,
      upcoming_classes: [],
      homework: [],
      homework_count: 0,
      month_count: monthCount || 0,
      pending_review: pendingReview || 0,
      client_count: clientCount || 0,
      date: dateStr,
      view_date: viewDate,
      week_start: weekStart,
      week_counts: weekCounts,
    })
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}
