/**
 * The delivery gate: one reason a turn may not close yet.
 *
 * Every other gate in this plugin guards a tool call. This one guards the end of
 * the turn, which is a different question: the model is done talking, but the
 * work is not done.
 *
 * The requirement list still has open items. The list is the user's own words and
 * every open row is something they asked for and did not get. A summary that says
 * "all done" over an open row is the exact lie this plugin exists to prevent.
 *
 * A running teammate used to block too, and that was wrong. In this host the
 * subagent's result arrives as a message that starts a new turn, so ending the
 * turn IS how you wait. Blocking the end left the lead with nothing to do and no
 * way out: it kept calling tools to fill steps the gate had forced on it, burning
 * tokens on work that did not exist. The user's rule is the plain one — while a
 * teammate runs, the lead may end the turn doing nothing at all.
 *
 * The "don't claim it's done" signal did not go away with the block; it moved to
 * the injected protocol text, which is read every turn rather than once at the
 * moment of ending.
 *
 * The check is a question of fact, not judgement — the same standard as the four
 * tool gates. Pure functions live here so the smoke test can exercise them
 * without a host.
 *
 * @module dsh-team-dispatch/deliver
 */

/**
 * Build the message that objects to closing the turn.
 *
 * The wording matters more than usual: this text is the only thing the model
 * sees between "I was about to finish" and its next step, so it has to name the
 * blocker, name the way out, and not repeat itself on the retry. A block that
 * only says "not yet" makes the model retry the same ending forever.
 *
 * @param {object} input
 * @param {string[]} [input.openRequirements] - open requirement rows, already formatted.
 * @param {string[]} [input.openNotes] - 主代理自己那份清单里还没清的活。
 * @param {string[]} [input.background] - 约束与方向，不挡交付，只在文案里提醒别当活干。
 * @param {number} [input.blocked] - how many times this turn was already blocked.
 * @param {number} [input.cap] - the per-turn ceiling, for the "last warning" line.
 * @returns {string} the objection text.
 */
export function deliverObjection ({ openRequirements, openNotes, background, blocked, cap } = {}) {
  const lines = ['▎ 这一轮还不能收。']
  const rows = Array.isArray(openRequirements) ? openRequirements : []
  const own = Array.isArray(openNotes) ? openNotes : []
  const bg = Array.isArray(background) ? background : []

  if (rows.length > 0) {
    const shown = rows.slice(0, 8)
    lines.push(`需求清单还有 ${rows.length} 条没结束：`)
    for (const row of shown) lines.push(`- ${row}`)
    if (rows.length > shown.length) lines.push(`（还有 ${rows.length - shown.length} 条，用 team_requirement action=list 看全）`)
    // 清清单不只是把做过的划掉：用户改了主意之后，一条作废的约束或方向留在清单里，
    // 下一轮还会被当成「用户说过的」重新注入，模型就照着一条不成立的前提干活。
    lines.push('做完一条就 team_requirement action=done id=<条目 id>；'
      + '过时的、写错了的约束和方向用 team_requirement action=delete id=<条目 id> 删掉。'
      + '清单没清空之前不许说「都做完了」。')
    // 卡在用户身上的那条不是「再使劲就能做完」的活。不说这一句，模型只会
    // 反复重试同一件它根本推不动的事，然后被同一段文案再顶回来一次。
    lines.push('要用户动手才能往下走的（登录、装依赖、把设备接上、拍板选一个），'
      + '标成等人：team_requirement action=wait id=<条目 id>。标完它就不再挡这一轮结束，'
      + '但会留在清单上，用户操作完还能接着做。')
    // 标了「在办」的那些不用再催开工：它们缺的是收尾。
    lines.push('标了「在办」的是已经接手没交的——要么把它做完标 done，要么说清楚卡在哪；'
      + '没标的才需要先 start 再动手。')
  }

  // 主代理自己那份也挡交付：一条想错的判断留在账上，下一轮就会被当成前提继续推。
  // 但它挡的是「还没落定」，不是「用户要求没满足」——文案里得说清这个区别，
  // 否则模型会以为用户又提了新东西。
  if (own.length > 0) {
    const shown = own.slice(0, 6)
    lines.push(`主代理总结的清单还有 ${own.length} 条没清：`)
    for (const row of shown) lines.push(`- ${row}`)
    if (own.length > shown.length) lines.push(`（还有 ${own.length - shown.length} 条，用 team_requirement action=list list="notes" 看全）`)
    lines.push('这些不是用户要求，是你自己梳理出来的——做掉的标 done、想错的删掉，'
      + '都带上 list="notes"（team_requirement action=delete list="notes" id=<条目 id>），清到零为止。')
  }

  // 约束与方向不参与判定，但它们就摆在清单里，模型很容易顺手去「做完」一条
  // 永远不会完的条目。这里明说一遍，省得它把精力花在改不了的东西上。
  // 但也别让「不用管」被读成「可以忘」：忘一条约束，前面干的活全部返工（req-181）。
  if (bg.length > 0) {
    lines.push(`（清单里还有 ${bg.length} 条约束与方向：它们没有「做完」这一档，不用去完成；`
      + '但动手续做之前先回头对一遍，忘一条就得返工。过时或写错了才删。）')
  }

  // The ceiling is not permission, it is a deadlock breaker, and saying so is
  // what keeps it from reading as "keep trying and eventually you get through".
  if (Number.isFinite(blocked) && Number.isFinite(cap) && cap > 0 && blocked >= cap) {
    lines.push(`（这一轮已经拦了 ${blocked} 次，到上限了。这次放行，但没做完的事不会因为放行就消失。）`)
  }

  // 被拦住的这一刻才是它最需要知道出口的时候：写在这里，它下一句就能照做。
  // 只在协议段说一遍不够——协议段是常驻背景，被顶回来时眼前只有这段驳回文本。
  lines.push('（如果你这一轮其实是在等用户——等他登录、装依赖、把设备接上、确认一个选择——'
    + '那就先 ask_user_question 把要他做的事问出来；问过之后这一轮就可以停，'
    + '不用为了凑进度去调没用的工具。）')
  return lines.join('\n')
}

/**
 * Whether this turn may close.
 *
 * `blocked` is the count already spent this turn; `cap` is the ceiling that
 * keeps a stuck turn from looping forever. A cap of 0 means "no ceiling", which
 * is what `maxBlockedPerTurn: 0` already means on the tool gates — one config
 * key, one meaning, so a user who turned the ceiling off does not have to learn
 * a second one.
 *
 * 子代理还在跑不参与判定「要不要拦」——这一轮结束就是「等它」，宿主会把它的
 * 结果作为一条新消息送进来。但它在跑的时候，这一轮就不算最终回复，所以判定顺序
 * 是：先看有没有人在跑，有人在跑就放行；没人跑才是真的要说完了。
 *
 * 拦不拦只看两件事：用户提的活、主代理自己记的活。约束与方向不参与（req-149）——
 * 一句「只能离线」永远不会做完，把它算进欠账，模型就只有两个选择：撒谎标 done，
 * 或者永远收不了尾。它该在过时的时候被删掉，不该在这里被催着「完成」。
 *
 * @param {object} input
 * @param {string[]} [input.openRequirements] - 用户提的、还没做完的活（只要 need）。
 * @param {string[]} [input.openNotes] - 主代理自己那份里还没清完的活。
 * @param {string[]} [input.running] - 还在跑的子代理名字。
 * @param {number} [input.blocked] - blocks already spent this turn.
 * @param {number} [input.cap] - per-turn ceiling; 0 or missing means no ceiling.
 * @returns {{block: boolean, reason: string}} the decision.
 */
export function decideDeliver ({ openRequirements, openNotes, running, blocked, cap, awaitingUser, lastRows } = {}) {
  const rows = Array.isArray(openRequirements) ? openRequirements : []
  const own = Array.isArray(openNotes) ? openNotes : []
  if (rows.length === 0 && own.length === 0) return { block: false, reason: '' }
  // 子代理还在跑：这一轮结束就是「等它」，不是最终回复。拦下来只会逼模型去调
  // 没用的工具凑步数——它手里没有结果，也变不出结果来。
  // 注意这不是把 0.4.25 那个 bug 放回来：那时候拦的是「有子代理在跑」，现在
  // 拦的是「没在跑、但活没做完」。两者的区别就是这一行。
  // 需要用户回复或者需要用户动手（登录、装依赖、把设备接上）才能往下走：这一轮
  // 停在这里就是交代清楚了，不是没做完。硬顶着不让停，模型只能去调没用的工具凑
  // 步数——它手里没有用户的答案，也变不出答案来。
  if (awaitingUser === true) return { block: false, reason: 'waiting on user' }

  const waiting = Array.isArray(running) ? running.filter((name) => typeof name === 'string' && name !== '') : []
  if (waiting.length > 0) return { block: false, reason: `waiting on ${waiting.length}` }

  const spent = Number.isFinite(blocked) ? blocked : 0
  const ceiling = Number.isFinite(cap) ? Math.max(0, Math.floor(cap)) : 0
  if (ceiling > 0 && spent >= ceiling) {
    return { block: false, reason: `ceiling reached after ${spent}` }
  }

  // 同一份清单不重复念第二遍。清单还是那一份，说明模型已经被告知过、也没有新
  // 信息可以拿它怎么办——再拦一次只会换来一轮工具空转，用户看到的就是「怎么
  // 一直收不了」。真要它动的是清单本身，那就得清单变了才拦。
  const signature = [...rows, ...own].join('\u0001')
  if (spent >= 1 && typeof lastRows === 'string' && lastRows === signature) {
    return { block: false, reason: 'same rows as last objection' }
  }

  return { block: true, reason: `openRequirements=${rows.length} openNotes=${own.length}` }
}

/**
 * 这一次驳回念的是哪份清单。存下来给下一次比对：清单没变就不再念。
 *
 * @param {string[]} rows - the rendered requirement rows.
 * @param {string[]} own - the rendered note rows.
 * @returns {string} the signature.
 */
export function deliverSignature (rows, own) {
  const a = Array.isArray(rows) ? rows : []
  const b = Array.isArray(own) ? own : []
  return [...a, ...b].join('\u0001')
}

/**
 * One requirement row, in the shape the objection prints.
 *
 * Kept next to the decision so the id and the text stay in the same order
 * everywhere: a row printed as "text (id)" in one place and "id text" in another
 * is how the model ends up passing the wrong id to `action=done`.
 *
 * @param {{id: string, text: string}} item - one open requirement.
 * @returns {string}
 */
export function requirementRow (item) {
  if (!item || typeof item !== 'object') return ''
  const id = typeof item.id === 'string' ? item.id : ''
  const text = typeof item.text === 'string' ? item.text : ''
  if (id === '' && text === '') return ''
  // 在办的标出来。两种没做完的原因不一样：一条没动过，一条已经接手了却没交，
  // 收尾时该催的事也不同——前者要开工，后者要收尾。糊成一样，模型只会重读一遍。
  const tag = item.status === 'in_progress' ? '［在办］' : ''
  return `${tag}${id} ${text}`.trim()
}
