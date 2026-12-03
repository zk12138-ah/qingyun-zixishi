/**
 * 安全预警后台页面逻辑（四栏看板版）
 * 挂载位置：现有管理后台新增 /admin/safety 页面，或独立 safety.html
 * 接口：/api/safety/overview、/api/safety/events、/api/safety/events/action、/api/safety/rules、/api/safety/export
 * 身份：沿用现有后台令牌（localStorage.adminToken），后端校验角色
 */
(function () {
  'use strict';

  const API = '/api/safety';
  const LEVEL_CN = { red: '红', orange: '橙', yellow: '黄' };
  const STATUS_CN = { open: '待确认', ack: '已确认', resolved: '已处置', closed: '已归档' };
  const STATUS_ORDER = ['open', 'ack', 'resolved', 'closed'];
  const CODE_CN = {
    I_OVERLOAD: '回路过流', I_HIGH: '电流接近额定', TEMP_RISE: '插座温升',
    CO2_ALARM: 'CO₂超限', CO2_WARN: 'CO₂偏高', RH_LOW: '空气干燥',
    LUX_LOW: '照度不足', CHARGE_UNATTENDED: '离座充电', SMOKE: '烟感',
  };

  const state = {
    overview: null,
    events: [],
    filters: { room: '', level: '' },
    current: null,
  };

  const $ = (sel) => document.querySelector(sel);
  const token = () => localStorage.getItem('adminToken') || '';

  async function api(path, opts) {
    const res = await fetch(`${API}${path}`, {
      ...opts,
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${token()}`,
        ...(opts && opts.headers),
      },
    });
    const body = await res.json();
    if (body.code !== 0) throw new Error(body.msg || '请求失败');
    return body.data;
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  // ---------------- 渲染 ----------------
  function renderBanner(source) {
    const el = $('#sim-banner');
    if (el) el.hidden = source !== 'simulation';
  }

  function renderOverview() {
    const o = state.overview;
    if (!o) return;
    $('#stat-red').textContent = o.by_level.red || 0;
    $('#stat-orange').textContent = o.by_level.orange || 0;
    $('#stat-yellow').textContent = o.by_level.yellow || 0;
    $('#stat-open').textContent = o.open || 0;
    $('#stat-ack').textContent = o.avg_ack_min == null ? '—' : `${o.avg_ack_min} 分钟`;

    const rooms = ['A区自习室', 'B区自习室', '大厅'];
    $('#room-cards').innerHTML = rooms.map((r) => {
      const d = o.by_room[r] || { red: 0, orange: 0, yellow: 0, open: 0 };
      return `<div class="room-card ${d.red ? 'danger' : ''}">
        <div class="room-name">${esc(r)}</div>
        <div class="room-nums">
          <span class="chip red">红 ${d.red}</span>
          <span class="chip orange">橙 ${d.orange}</span>
          <span class="chip yellow">黄 ${d.yellow}</span>
          <span class="chip open">未处置 ${d.open}</span>
        </div>
      </div>`;
    }).join('');

    renderBanner(o.data_source);
  }

  /** 单张告警卡片 */
  function ticket(e) {
    const level = esc(e.level);
    const lvlCn = LEVEL_CN[e.level] || e.level;
    const time = fmtTime(e.triggered_at);
    const seat = e.seat ? ` · ${esc(e.seat)}` : '';

    let actions = '';
    if (e.status === 'open') {
      actions = `<button class="primary" data-act="ack" data-id="${e.id}">确认</button>`;
    } else if (e.status === 'ack') {
      actions = `<button class="primary" data-act="resolve" data-id="${e.id}">处置</button>`;
    } else if (e.status === 'resolved') {
      actions = `<button class="primary" data-act="close" data-id="${e.id}">归档</button>`;
    }
    const note = e.action_taken
      ? `<div class="note" title="${esc(e.action_taken)}">${esc(e.action_taken)}</div>`
      : '';
    const ackInfo = e.acked_at
      ? `<span>确认 ${fmtTime(e.acked_at)}</span>`
      : '';
    const resolveInfo = e.resolved_at
      ? `<span>处置 ${fmtTime(e.resolved_at)}</span>`
      : '';

    return `<li class="ticket lvl-${level}">
      <div class="ticket-top">
        <span><span class="badge ${level}">${lvlCn}</span> ${esc(CODE_CN[e.code] || e.code)}</span>
        <span>${time}</span>
      </div>
      <div class="ticket-msg">${esc(e.msg)}</div>
      <div class="ticket-meta">
        <span class="seat">${esc(e.room)}${seat}</span>
        ${ackInfo}${resolveInfo}
      </div>
      ${note}
      ${actions ? `<div class="ticket-actions">${actions}</div>` : ''}
    </li>`;
  }

  function renderBoard() {
    const buckets = { open: [], ack: [], resolved: [], closed: [] };
    for (const e of state.events) {
      if (buckets[e.status]) buckets[e.status].push(e);
    }
    // 各栏内：红→橙→黄，同级按时间倒序
    const rank = { red: 0, orange: 1, yellow: 2 };
    for (const k of STATUS_ORDER) {
      buckets[k].sort((a, b) => {
        const r = (rank[a.level] ?? 9) - (rank[b.level] ?? 9);
        if (r) return r;
        return a.triggered_at < b.triggered_at ? 1 : -1;
      });
      const ul = $(`#col-${k}`);
      const count = $(`#count-${k}`);
      count.textContent = buckets[k].length;
      ul.innerHTML = buckets[k].length
        ? buckets[k].map(ticket).join('')
        : '<li class="empty-col">暂无告警</li>';
    }
  }

  // ---------------- 交互 ----------------
  function openDialog(kind, id) {
    state.current = { kind, id };
    const ev = state.events.find((x) => String(x.id) === String(id));
    $('#dialog-title').textContent =
      kind === 'resolve' ? '填写处置措施' : kind === 'ack' ? '确认告警' : '归档告警';
    $('#dialog-desc').textContent = ev
      ? `${ev.room}${ev.seat ? ' · ' + ev.seat : ''}｜${ev.msg}`
      : '';
    $('#dialog-note').value = '';
    $('#dialog-note').required = kind === 'resolve';
    $('#note-label').hidden = kind !== 'resolve';
    $('#dialog').showModal();
  }

  async function submitAction(kind, id) {
    const note = $('#dialog-note').value.trim();
    if (kind === 'resolve' && !note) {
      alert('处置措施为必填项');
      return;
    }
    const payloadId = /^\d+$/.test(String(id)) ? Number(id) : id;
    try {
      await api('/events/action', {
        method: 'POST',
        body: JSON.stringify({ id: payloadId, action: kind, note }),
      });
    } catch (e) {
      alert(e.message);
      return;
    }
    $('#dialog').close();
    await refresh();
  }

  async function refresh() {
    const qs = new URLSearchParams(Object.entries(state.filters).filter(([, v]) => v));
    const [ov, list] = await Promise.all([api('/overview'), api(`/events?${qs}`)]);
    state.overview = ov;
    state.events = list.list;
    renderOverview();
    renderBoard();
  }

  function bind() {
    // 四栏共用事件委托
    document.querySelector('.board').addEventListener('click', (ev) => {
      const btn = ev.target.closest('button[data-act]');
      if (!btn) return;
      openDialog(btn.dataset.act, btn.dataset.id);
    });
    $('#dialog-ok').addEventListener('click', async (ev) => {
      ev.preventDefault();
      const { kind, id } = state.current || {};
      try {
        await submitAction(kind, id);
      } catch (e) {
        alert(e.message);
      }
    });
    $('#dialog-cancel').addEventListener('click', () => $('#dialog').close());
    ['room', 'level'].forEach((k) => {
      const el = $(`#filter-${k}`);
      if (el) el.addEventListener('change', (e) => { state.filters[k] = e.target.value; refresh(); });
    });
    // 导出：必须带令牌。window.location 跳转无法附加 Authorization 头，
    // 所以改用 fetch 拿 blob，再生成下载链接。
    $('#btn-export').addEventListener('click', async () => {
      const btn = $('#btn-export');
      const oldText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '导出中...';
      try {
        const res = await fetch(`${API}/export`, {
          headers: { Authorization: `Bearer ${token()}` },
        });
        if (!res.ok) throw new Error(`导出失败（${res.status}）`);
        const ctype = res.headers.get('content-type') || '';
        if (ctype.includes('application/json')) {
          // 后端返回了错误 JSON（例如 401/403）
          const body = await res.json();
          throw new Error(body.msg || '导出失败');
        }
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `安全告警记录_${new Date().toISOString().slice(0, 10)}.csv`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 3000);
      } catch (err) {
        alert(err.message || '导出失败，请重新登录后再试');
      } finally {
        btn.disabled = false;
        btn.textContent = oldText;
      }
    });
    const ruleForm = $('#rule-form');
    if (ruleForm) {
      ruleForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const body = {
          code: ruleForm.code.value,
          threshold: Number(ruleForm.threshold.value),
          confirm_min: Number(ruleForm.confirm_min.value),
        };
        if (!confirm('修改阈值会改变后续告警灵敏度，确认保存？')) return;
        try {
          await api('/rules', { method: 'PATCH', body: JSON.stringify(body) });
          alert('已保存');
        } catch (err) {
          alert(err.message);
        }
      });
    }
    // 每 60 秒自动刷新一次
    setInterval(refresh, 60000);
    refresh().catch((e) => alert(e.message));
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bind);
  } else {
    bind();
  }
})();
