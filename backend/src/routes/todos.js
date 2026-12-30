import { Router } from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import db from '../db.js';
import { archiveSingleTodoNow, unarchiveSingleTodo } from '../diaryArchive.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const uploadsDir = path.resolve(__dirname, '..', '..', 'data', 'uploads');

const router = Router();

const VALID_PRIORITIES = [1, 2, 3];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NOTE_IMG_RE = /!\[todo-img:(\d+)\]\([^)]*\)/g;

/**
 * 从 note 里抽出所有 todo-img 引用的 ID（去重、保留顺序）。
 * 例如 "hello ![todo-img:3](x) world ![todo-img:5](y) ![todo-img:3](z)" → [3, 5]
 */
function extractTodoImgIds(note) {
  if (!note || typeof note !== 'string') return [];
  const ids = [];
  const seen = new Set();
  let m;
  NOTE_IMG_RE.lastIndex = 0;
  while ((m = NOTE_IMG_RE.exec(note)) !== null) {
    const id = Number(m[1]);
    if (Number.isInteger(id) && id > 0 && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

/**
 * 给定一组 ID，返回这些图片的元数据。
 * 没命中（已被删除）的 ID 会被忽略，前端在渲染时会显示为失效 token。
 */
function fetchNoteImages(ids, userId) {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT id, filename, mime, size, original_name, created_at
       FROM todo_attachments WHERE user_id = ? AND id IN (${placeholders})`
    )
    .all(userId, ...ids);
  return rows
    .map((r) => ({ ...r, url: `/api/todo-attachments/${r.filename}` }))
    .sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
}

/**
 * 把数据库行（done 0/1）转成前端友好的形状
 */
function rowToTodo(row) {
  if (!row) return null;
  const noteImages = extractTodoImgIds(row.note).map((id) => id); // 先抽 ID，下面再批量 fetch
  const base = {
    id: row.id,
    title: row.title,
    priority: row.priority,
    note: row.note ?? '',
    done: !!row.done,
    due_date: row.due_date ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    completed_at: row.completed_at ?? null,
    parent_id: row.parent_id ?? null,
  };
  // 优化：用单独函数注入 note_images
  base._noteImgIds = noteImages;
  return base;
}

/**
 * 给定 rowToTodo 输出的对象，附上 note_images（前端渲染用）。
 */
function withNoteImages(todo, userId) {
  if (!todo) return todo;
  const ids = todo._noteImgIds || [];
  const { _noteImgIds, ...rest } = todo;
  return { ...rest, note_images: fetchNoteImages(ids, userId) };
}

/**
 * 校验新建 / 更新的 todo body；返回 { errors, value }
 */
function validateTodoBody(body, userId, partial = false) {
  const errors = [];
  const value = {};

  if (!partial || body.title !== undefined) {
    if (!body.title || typeof body.title !== 'string' || !body.title.trim()) {
      if (!partial) errors.push('title 不能为空');
    } else {
      value.title = body.title.trim().slice(0, 80);
    }
  }

  if (!partial || body.priority !== undefined) {
    const p = Number(body.priority);
    if (!VALID_PRIORITIES.includes(p)) errors.push('priority 必须是 1/2/3');
    else value.priority = p;
  }

  if (body.note !== undefined) {
    if (typeof body.note !== 'string') errors.push('note 应为字符串');
    else value.note = body.note.slice(0, 500);
  } else if (!partial) {
    value.note = '';
  }

  if (body.done !== undefined) {
    if (![0, 1, true, false].includes(body.done)) {
      errors.push('done 应为布尔值');
    } else {
      value.done = body.done ? 1 : 0;
    }
  } else if (!partial) {
    value.done = 0;
  }

  if (body.due_date !== undefined) {
    if (body.due_date === null || body.due_date === '') {
      value.due_date = null;
    } else if (typeof body.due_date === 'string' && DATE_RE.test(body.due_date)) {
      value.due_date = body.due_date;
    } else {
      errors.push('due_date 格式应为 YYYY-MM-DD 或 null');
    }
  } else if (!partial) {
    value.due_date = null;
  }

  if (body.parent_id !== undefined) {
    if (body.parent_id === null || body.parent_id === 0 || body.parent_id === '') {
      value.parent_id = null;
    } else {
      const pid = Number(body.parent_id);
      if (!Number.isInteger(pid) || pid <= 0) {
        errors.push('parent_id 应为正整数或 null');
      } else {
// 校验：父 todo 必须存在、自身必须是顶级（parent_id IS NULL），且尚未完成。
      // - 防止二级以上嵌套
      // - 防止指向自己
      // - 已完成的父 todo 不允许再添加/迁移子项（业务规则：父项完成后冻结子项）
      const parent = db
        .prepare('SELECT id, parent_id, done FROM todos WHERE id = ? AND user_id = ?')
        .get(pid, userId);
      if (!parent) {
        errors.push('parent_id 引用的父 todo 不存在');
      } else if (parent.parent_id != null) {
        errors.push('parent_id 必须是顶级 todo（不允许孙代）');
      } else if (parent.done) {
        errors.push('已完成的事项不能再添加/挂入子待做');
      }
      value.parent_id = pid;
      }
    }
  } else if (!partial) {
    value.parent_id = null;
  }

  return { errors, value };
}

// 列表：支持 ?done=0|1&q=keyword&priority=1|2|3
router.get('/', (req, res) => {
  const { done, q, priority } = req.query;
  const where = [];
  const params = [];

  if (done !== undefined) {
    if (!['0', '1', 'true', 'false'].includes(String(done))) {
      return res.status(400).json({ error: 'done 应为 0/1' });
    }
    where.push('done = ?');
    params.push(done === '1' || done === 'true' ? 1 : 0);
  }

  if (priority !== undefined) {
    const p = Number(priority);
    if (!VALID_PRIORITIES.includes(p)) {
      return res.status(400).json({ error: 'priority 应为 1/2/3' });
    }
    where.push('priority = ?');
    params.push(p);
  }

  if (q !== undefined && String(q).trim() !== '') {
    where.push('(title LIKE ? OR note LIKE ?)');
    const like = `%${String(q).trim()}%`;
    params.push(like, like);
  }

  const sql = `SELECT * FROM todos WHERE user_id = ? ${
    where.length ? 'AND ' + where.join(' AND ') : ''
  } ORDER BY done ASC, priority ASC, COALESCE(due_date, '9999-99-99') ASC, created_at DESC`;
  const rows = db.prepare(sql).all(req.userId, ...params);
  res.json(rows.map(rowToTodo).map((t) => withNoteImages(t, req.userId)));
});

router.get('/:id', (req, res) => {
  const row = db
    .prepare('SELECT * FROM todos WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.userId);
  const todo = withNoteImages(rowToTodo(row), req.userId);
  if (!todo) return res.status(404).json({ error: 'todo 不存在' });
  res.json(todo);
});

router.post('/', (req, res) => {
  const { errors, value } = validateTodoBody(req.body, req.userId, false);
  if (errors.length) return res.status(400).json({ error: errors.join('；') });

  const stmt = db.prepare(`
    INSERT INTO todos (title, priority, note, done, due_date, parent_id, user_id)
    VALUES (@title, @priority, @note, @done, @due_date, @parent_id, @user_id)
  `);
  const result = stmt.run({ ...value, user_id: req.userId });
  const row = db
    .prepare('SELECT * FROM todos WHERE id = ? AND user_id = ?')
    .get(result.lastInsertRowid, req.userId);
  res.status(201).json(withNoteImages(rowToTodo(row), req.userId));
});

router.put('/:id', (req, res) => {
  const existing = db
    .prepare('SELECT * FROM todos WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.userId);
  if (!existing) return res.status(404).json({ error: 'todo 不存在' });

  const { errors, value } = validateTodoBody(req.body, req.userId, true);
  if (errors.length) return res.status(400).json({ error: errors.join('；') });

  // 合并：未传字段保留旧值
  const merged = {
    title: value.title ?? existing.title,
    priority: value.priority ?? existing.priority,
    note: value.note ?? existing.note,
    done: value.done ?? existing.done,
    due_date: value.due_date !== undefined ? value.due_date : existing.due_date,
    parent_id: value.parent_id !== undefined ? value.parent_id : existing.parent_id,
  };

  // completed_at 自动维护：
  // - done 0→1：记录当下时间
  // - done 1→0：清空
  // - 保持不变：保留原值
  let completedAtExpr;
  if (value.done === undefined) {
    completedAtExpr = 'completed_at';
  } else if (merged.done === 1) {
    completedAtExpr = "datetime('now','localtime')";
  } else {
    completedAtExpr = 'NULL';
  }

  db.prepare(`
    UPDATE todos
    SET title=@title, priority=@priority, note=@note,
        done=@done, due_date=@due_date, parent_id=@parent_id,
        completed_at=${completedAtExpr},
        updated_at=datetime('now','localtime')
    WHERE id=@id AND user_id=@user_id
  `).run({ id: req.params.id, user_id: req.userId, ...merged });

  // done 0→1 那一刻立刻把这一项归档到"完成日"对应日记末尾（顶级）
  // 顶级判定由 archiveSingleTodoNow 内部 WHERE parent_id IS NULL 处理
  if (!existing.done && merged.done === 1) {
    try {
      archiveSingleTodoNow(Number(req.params.id));
    } catch (err) {
      console.warn('[diary-archive] 即时归档 todo 失败（不影响主流程）', err);
    }
  }
  // done 1→0：撤回对应归档
  if (existing.done && merged.done === 0) {
    try {
      unarchiveSingleTodo(Number(req.params.id));
    } catch (err) {
      console.warn('[diary-archive] 反归档 todo 失败（不影响主流程）', err);
    }
  }

  // 回收孤儿图片：编辑前后，本 todo 不再引用的图片，且其他 todo 也不再引用 → 删除
  try {
    const oldIds = new Set(extractTodoImgIds(existing.note ?? ''));
    const newIds = new Set(extractTodoImgIds(merged.note ?? ''));
    const orphans = [...oldIds].filter((id) => !newIds.has(id));
    if (orphans.length > 0) {
      const stmtCountRefs = db.prepare(
        `SELECT COUNT(*) AS n FROM todos
         WHERE user_id = ? AND id != ? AND note LIKE ?`
      );
      const stmtDel = db.prepare('DELETE FROM todo_attachments WHERE id = ? AND user_id = ?');
      const stmtGetFilename = db.prepare('SELECT filename FROM todo_attachments WHERE id = ? AND user_id = ?');
      const stmtGetAllRefs = db.prepare(
        `SELECT id FROM todos WHERE user_id = ? AND note LIKE ?`
      );
      for (const id of orphans) {
        const like = `%todo-img:${id}%`;
        // 还要排除自己刚被改的 merged.note（即当前 row）—— 但 merged.note 已经被写回 DB，
        // 所以 COUNT(*) 应该是"其他 todo 是否还在引用"。
        const refs = stmtGetAllRefs.all(req.userId, like).filter((r) => r.id !== Number(req.params.id));
        if (refs.length === 0) {
          const row = stmtGetFilename.get(id, req.userId);
          stmtDel.run(id, req.userId);
          if (row?.filename) {
            // 删除文件（异步、忽略错误）
            const fp = path.join(uploadsDir, row.filename);
            fs.unlink(fp, () => undefined);
          }
        }
      }
    }
  } catch {
    /* 清理失败不影响主流程 */
  }

  const row = db
    .prepare('SELECT * FROM todos WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.userId);
  res.json(withNoteImages(rowToTodo(row), req.userId));
});

router.delete('/:id', (req, res) => {
  const existing = db
    .prepare('SELECT * FROM todos WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.userId);
  if (!existing) return res.status(404).json({ error: 'todo 不存在' });

  // 无论 done 状态，删除前先把日记里的归档行清掉
  // - done=1 刚归档的：清理用户当前期望的"删除该任务"不留痕迹
  // - done=0 但之前 done 过又取消的：清理 log + 残留归档行
  // - 从未 done 过的：无 log 记录，unarchiveSingleTodo 返回 0，无副作用
  try {
    unarchiveSingleTodo(Number(req.params.id));
  } catch (err) {
    console.warn('[diary-archive] 删除 todo 前清理归档失败（不影响主流程）', err);
  }

  const result = db
    .prepare('DELETE FROM todos WHERE id = ? AND user_id = ?')
    .run(req.params.id, req.userId);
  if (result.changes === 0) return res.status(404).json({ error: 'todo 不存在' });
  res.status(204).end();
});

// 便捷 toggle
router.patch('/:id/toggle', (req, res) => {
  const existing = db
    .prepare('SELECT * FROM todos WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.userId);
  if (!existing) return res.status(404).json({ error: 'todo 不存在' });

  const next = existing.done ? 0 : 1;
  // 切到已完成时记录时间，切回未完成时清空
  const completedAtExpr = next === 1
    ? "datetime('now','localtime')"
    : 'NULL';
  db.prepare(
    `UPDATE todos SET done=?, completed_at=${completedAtExpr}, updated_at=datetime('now','localtime') WHERE id=? AND user_id=?`
  ).run(next, req.params.id, req.userId);

  // 父项联动（仅当被切换的是子项时检查）：
  // - 子项切到 done 后，若所有兄弟都 done → 把父项标 done
  // - 子项切到 not done → 若父项当前 done，把父项标 not done
  // 单项 done 状态被解锁/重锁都同步刷新 completed_at。
  if (existing.parent_id != null) {
    const parentId = existing.parent_id;
    const sibStats = db
      .prepare(
        `SELECT
            SUM(CASE WHEN done=1 THEN 1 ELSE 0 END) AS doneCount,
            COUNT(*) AS total
         FROM todos WHERE user_id = ? AND parent_id = ?`
      )
      .get(req.userId, parentId);
    const total = sibStats?.total ?? 0;
    const doneCount = sibStats?.doneCount ?? 0;

    let parentShouldDone = null; // 不变 / true / false
    if (total > 0 && doneCount === total) parentShouldDone = true;
    else if (next === 0) parentShouldDone = false;

const parentNow = db.prepare('SELECT done, completed_at FROM todos WHERE id=? AND user_id=?').get(parentId, req.userId);
  if (parentNow && parentShouldDone !== null && !!parentNow.done !== parentShouldDone) {
    const parentExpr = parentShouldDone
      ? "datetime('now','localtime')"
      : 'NULL';
    db.prepare(
      `UPDATE todos SET done=?, completed_at=${parentExpr}, updated_at=datetime('now','localtime') WHERE id=? AND user_id=?`
    ).run(parentShouldDone ? 1 : 0, parentId, req.userId);
  }
}

const row = db.prepare('SELECT * FROM todos WHERE id = ? AND user_id = ?').get(req.params.id, req.userId);
  // 即时归档：完成动作发生瞬间把这一项 / 联动的父项追加到日记末尾
  // - 子项切到 done：归档子项本身（archiveSingleTodoNow 内 parent_id IS NULL 会跳过子项，符合预期）
  // - 父项被联动标 done：归档父项
  try {
    if (!existing.done && next === 1) {
      archiveSingleTodoNow(Number(req.params.id));
    }
    // done 1→0：撤回归档
    if (existing.done && next === 0) {
      unarchiveSingleTodo(Number(req.params.id));
    }
    if (existing.parent_id != null) {
      const parentId = existing.parent_id;
      const parentNow = db
        .prepare('SELECT done FROM todos WHERE id=? AND user_id=?')
        .get(parentId, req.userId);
      if (parentNow && parentNow.done === 1) {
        archiveSingleTodoNow(parentId);
      }
    }
  } catch (err) {
    console.warn('[diary-archive] 即时归档 todo（toggle）失败（不影响主流程）', err);
  }
  res.json(withNoteImages(rowToTodo(row), req.userId));
});

export default router;
