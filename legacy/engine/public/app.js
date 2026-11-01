/* ============================================================================
   WizDeck Studio · 前端工作台
   ----------------------------------------------------------------------------
   输入主题与 AI 配置 → /api/generate 拿回 deck + 每页 SVG → 网格预览；
   点开任意一页就地改内容 → /api/render 只刷新预览；
   最后 /api/export 让引擎编译成原生可编辑 .pptx。

   约定：
     · state.deck 是编辑中的唯一真相；预览 SVG 来自服务端但不会回写表单；
     · API Key 只放在内存/localStorage（用户勾选「记住」时），从不写进日志。
   ========================================================================== */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const AI_STORE = 'wizdeck.engine.ai';
const LAYOUT_LABEL = {
  cover: '封面', section: '章节', bullets: '要点', cards: '卡片',
  stats: '数字', table: '表格', chart: '图表', quote: '引用', closing: '结尾',
};

const state = {
  health: null,
  deck: null,
  theme: 'ink',
  slides: [],
  selected: -1,
  genBusy: false,
  exportBusy: false,
  renderSeq: 0,
  renderTimer: null,
  model: '',
  topic: '',
};

class ApiError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code || '';
  }
}

/* ── 初始化 ───────────────────────────────────────────────────────────── */

init();

async function init() {
  loadAiSettings();
  buildThemePicker(null);
  bind();
  await checkHealth();
}

function bind() {
  $('#gen-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    generate();
  });
  $('#btn-export').addEventListener('click', exportPptx);
  $('#btn-close-inspector').addEventListener('click', () => closeInspector());

  $('#slides').addEventListener('click', (ev) => {
    const card = ev.target.closest('.slide-card');
    if (card) selectSlide(Number(card.dataset.index));
  });

  $$('.samples button').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('#topic').value = btn.dataset.topic || '';
      generate();
    });
  });

  $('#ai-settings').addEventListener('toggle', persistAiSettings);
  $('#ai-key').addEventListener('input', updateAiHint);
  $('#ai-base').addEventListener('input', persistAiSettings);
  $('#ai-model').addEventListener('input', persistAiSettings);
  $('#ai-remember').addEventListener('change', persistAiSettings);
  $('#toggle-key').addEventListener('click', () => {
    const input = $('#ai-key');
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    $('#toggle-key').textContent = showing ? '显示' : '隐藏';
  });

  const body = $('#inspector-body');
  body.addEventListener('input', (ev) => {
    const el = ev.target.closest('[data-field]');
    if (el) updateField(el);
  });
  body.addEventListener('change', (ev) => {
    const el = ev.target.closest('[data-field]');
    if (el) updateField(el);
  });
  body.addEventListener('click', (ev) => {
    const action = ev.target.closest('[data-action]');
    if (!action) return;
    const kind = action.dataset.action;
    if (kind === 'add-card') changeCard('add');
    else if (kind === 'remove-card') changeCard('remove', Number(action.dataset.idx));
    else if (kind === 'add-stat') changeStat('add');
    else if (kind === 'remove-stat') changeStat('remove', Number(action.dataset.idx));
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && state.selected >= 0) closeInspector();
  });
}

/* ── 健康检查 / 主题 ──────────────────────────────────────────────────── */

async function checkHealth() {
  try {
    const res = await fetch('/api/health');
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error('health failed');
    state.health = data;
    setStatus(
      data.features.nativeExport ? 'is-ok' : 'is-warn',
      data.features.nativeExport ? '原生导出就绪' : '缺少 Python，导出不可用',
    );
    buildThemePicker(data.themes);
    updateAiHint();
    syncExportButton();
  } catch {
    setStatus('is-bad', '引擎连接失败');
  }
}

function setStatus(mod, text) {
  const el = $('#engine-status');
  el.className = `status ${mod}`;
  el.querySelector('span').textContent = text;
}

function buildThemePicker(themes) {
  const list = (themes && themes.length) ? themes : [
    { name: 'ink', label: '墨蓝', colors: { bg: '#0A111E', surface: '#131E31', accent: '#5B8CFF', accent2: '#6FE3C1' } },
    { name: 'dusk', label: '暮紫', colors: { bg: '#150F24', surface: '#211936', accent: '#F0A35E', accent2: '#C0A8FF' } },
    { name: 'paper', label: '纸墨', colors: { bg: '#F7F2E8', surface: '#FFFDF8', accent: '#C4472F', accent2: '#1F6F63' } },
  ];
  const wrap = $('#theme-picker');
  wrap.innerHTML = list.map((t) => {
    const c = t.colors || {};
    return `<button type="button" class="theme-chip${t.name === state.theme ? ' is-active' : ''}" data-theme="${t.name}" title="${t.label}">
      <span class="swatch"><i style="background:${c.bg || '#000'}"></i><i style="background:${c.surface || '#222'}"></i><i style="background:${c.accent || '#888'}"></i><i style="background:${c.accent2 || '#aaa'}"></i></span>
      <span>${t.label}</span>
    </button>`;
  }).join('');
  $$('.theme-chip', wrap).forEach((chip) => {
    chip.addEventListener('click', () => setTheme(chip.dataset.theme));
  });
}

function themeLabel(name) {
  const t = state.health && state.health.themes
    ? state.health.themes.find((item) => item.name === name) : null;
  return t ? t.label : name;
}

function setTheme(name) {
  if (!name || name === state.theme) return;
  state.theme = name;
  if (state.deck) state.deck.theme = name;
  $$('.theme-chip').forEach((chip) => chip.classList.toggle('is-active', chip.dataset.theme === name));
  if (state.deck) {
    scheduleRender(0);
    updateDeckMeta();
  }
}

/* ── AI 配置 ──────────────────────────────────────────────────────────── */

function loadAiSettings() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(AI_STORE) || 'null'); } catch { saved = null; }
  if (saved && typeof saved === 'object') {
    $('#ai-base').value = saved.baseUrl || '';
    $('#ai-model').value = saved.model || '';
    $('#ai-key').value = saved.apiKey || '';
    $('#ai-remember').checked = saved.remember !== false;
  }
  updateAiHint();
}

function readAiConfig() {
  const cfg = {};
  const baseUrl = $('#ai-base').value.trim();
  const model = $('#ai-model').value.trim();
  const apiKey = $('#ai-key').value.trim();
  if (baseUrl) cfg.baseUrl = baseUrl;
  if (model) cfg.model = model;
  if (apiKey) cfg.apiKey = apiKey;
  return cfg;
}

function persistAiSettings() {
  if (!$('#ai-remember').checked) {
    localStorage.removeItem(AI_STORE);
    updateAiHint();
    return;
  }
  const cfg = {
    baseUrl: $('#ai-base').value.trim(),
    model: $('#ai-model').value.trim(),
    apiKey: $('#ai-key').value.trim(),
    remember: true,
  };
  try { localStorage.setItem(AI_STORE, JSON.stringify(cfg)); } catch { /* quota/private mode */ }
  updateAiHint();
}

function updateAiHint() {
  const hint = $('#ai-hint');
  const localKey = $('#ai-key').value.trim();
  const env = state.health && state.health.ai && state.health.ai.envConfigured;
  if (localKey) {
    hint.textContent = '已配置';
    hint.className = 'hint is-ok';
  } else if (env) {
    hint.textContent = '使用环境变量';
    hint.className = 'hint is-ok';
  } else {
    hint.textContent = '未配置';
    hint.className = 'hint';
  }
}

/* ── 生成 ─────────────────────────────────────────────────────────────── */

async function generate() {
  const topic = $('#topic').value.trim();
  if (!topic) {
    $('#topic').focus();
    toast('先写一个演示主题', 'error');
    return;
  }
  if (state.genBusy) return;

  persistAiSettings();
  const payload = {
    topic,
    audience: $('#audience').value.trim(),
    slides: Number($('#count').value) || 10,
    tone: $('#tone').value,
    language: $('#language').value,
    theme: state.theme,
    ai: readAiConfig(),
  };

  state.genBusy = true;
  state.topic = topic;
  const btn = $('#btn-generate');
  btn.disabled = true;
  setBusy(true);

  try {
    const res = await fetch('/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      throw new ApiError(data.detail || `生成失败（HTTP ${res.status}）`, data.error);
    }
    applyGenerated(data);
    toast(`已生成 ${data.slides.length} 页 · ${(data.ms / 1000).toFixed(1)}s`, 'ok');
  } catch (err) {
    if (err.code === 'no-api-key') $('#ai-settings').open = true;
    showError('生成失败', err);
  } finally {
    state.genBusy = false;
    btn.disabled = false;
    setBusy(false);
  }
}

function applyGenerated(data) {
  state.deck = data.deck;
  state.theme = data.theme || 'ink';
  state.slides = data.slides || [];
  state.model = data.model || '';
  state.selected = -1;

  $('#empty').hidden = true;
  $('#deck-title').textContent = state.deck.title || '未命名演示';
  $('#deck-sub').textContent = state.deck.subtitle || state.topic || '';
  $$('.theme-chip').forEach((chip) => chip.classList.toggle('is-active', chip.dataset.theme === state.theme));

  buildGrid();
  closeInspector();
  updateDeckMeta();
  syncExportButton();
  $('#stage').scrollTop = 0;
}

function updateDeckMeta(text) {
  const bits = [];
  if (state.slides.length) bits.push(`${state.slides.length} 页`);
  bits.push(themeLabel(state.theme));
  if (state.model) bits.push(state.model);
  $('#deck-meta').textContent = text || bits.join(' · ');
}

function setBusy(on, text) {
  const el = $('#busy');
  el.hidden = !on;
  if (!on) {
    if (setBusy.timer) clearInterval(setBusy.timer);
    setBusy.timer = null;
    return;
  }
  const steps = ['正在生成大纲…', '模型还在写…', '正在排版页面…'];
  let step = 0;
  $('#busy-text').textContent = text || steps[0];
  if (setBusy.timer) clearInterval(setBusy.timer);
  setBusy.timer = setInterval(() => {
    step = Math.min(steps.length - 1, step + 1);
    $('#busy-text').textContent = steps[step];
  }, 8000);
}

/* ── 幻灯片网格 ───────────────────────────────────────────────────────── */

function slideTitle(slide) {
  if (!slide) return '';
  if (slide.title) return slide.title;
  if (slide.text) return slide.text;
  if (slide.cards && slide.cards[0]) return slide.cards[0].title || '';
  if (slide.layout === 'bullets' && slide.bullets && slide.bullets[0]) return slide.bullets[0];
  return '';
}

function buildGrid() {
  const wrap = $('#slides');
  wrap.innerHTML = state.slides.map((slide, i) => {
    const no = String(i + 1).padStart(2, '0');
    return `<article class="slide-card" data-index="${i}">
      <div class="slide-frame">
        <div class="slide-preview">${slide.svg}</div>
        <span class="slide-index">${no}</span>
      </div>
      <div class="slide-info">
        <span class="layout-tag">${LAYOUT_LABEL[slide.layout] || slide.layout}</span>
        <h3>${escapeHtml(slideTitle(slide) || '（无标题）')}</h3>
      </div>
    </article>`;
  }).join('');
  applySelection();
}

function updatePreviews() {
  const cards = $$('.slide-card');
  if (cards.length !== state.slides.length) {
    buildGrid();
    return;
  }
  cards.forEach((card, i) => {
    const slide = state.slides[i];
    const preview = card.querySelector('.slide-preview');
    if (preview && slide) preview.innerHTML = slide.svg;
    const title = card.querySelector('.slide-info h3');
    if (title && slide) title.textContent = slideTitle(slide) || '（无标题）';
  });
  applySelection();
}

function applySelection() {
  $$('.slide-card').forEach((card) => {
    card.classList.toggle('is-selected', Number(card.dataset.index) === state.selected);
  });
}

/* ── 检查器 ───────────────────────────────────────────────────────────── */

function selectSlide(index) {
  if (!state.deck || !state.deck.slides[index]) return;
  state.selected = index;
  const slide = state.deck.slides[index];
  const panel = $('#inspector');
  panel.hidden = false;
  $('#workspace').classList.add('has-inspector');
  $('#inspector-tag').textContent = LAYOUT_LABEL[slide.layout] || slide.layout;
  $('#inspector-title').textContent = `第 ${index + 1} 页 · ${slideTitle(slide) || '未命名'}`;
  $('#inspector-body').innerHTML = inspectorHTML(slide);
  applySelection();
}

function closeInspector() {
  state.selected = -1;
  $('#inspector').hidden = true;
  $('#workspace').classList.remove('has-inspector');
  applySelection();
}

function refreshInspectorHeading() {
  if (state.selected < 0) return;
  const slide = state.deck.slides[state.selected];
  $('#inspector-title').textContent = `第 ${state.selected + 1} 页 · ${slideTitle(slide) || '未命名'}`;
}

function inspectorHTML(slide) {
  const notes = textArea('演讲备注（写入 PPTX 备注页）', 'notes', slide.notes, 4);
  switch (slide.layout) {
    case 'cover':
      return [
        input('眉标（可选）', 'eyebrow', slide.eyebrow),
        input('主标题', 'title', slide.title),
        textArea('副标题', 'subtitle', slide.subtitle, 2),
        notes,
      ].join('');
    case 'section':
      return [
        input('章节序号', 'index', slide.index, 'maxlength="8"'),
        input('章节标题', 'title', slide.title),
        textArea('章节说明', 'subtitle', slide.subtitle, 2),
        notes,
      ].join('');
    case 'bullets':
      return [
        input('标题', 'title', slide.title),
        textArea('副标题', 'subtitle', slide.subtitle, 2),
        `<label class="field"><span>要点（每行一条）</span><textarea data-field="bullets" rows="6">${escapeHtml((slide.bullets || []).join('\n'))}</textarea></label>`,
        notes,
      ].join('');
    case 'cards': {
      const rows = (slide.cards || []).map((card, i) => `<div class="mini-row">
        <div class="stack">
          <input data-field="card-title" data-idx="${i}" value="${escapeHtml(card.title)}" placeholder="卡片标题">
          <textarea data-field="card-body" data-idx="${i}" rows="2" placeholder="卡片正文">${escapeHtml(card.body)}</textarea>
        </div>
        <button type="button" class="del-btn" data-action="remove-card" data-idx="${i}" title="删除这张卡片"><svg class="ic"><use href="#ic-trash"/></svg></button>
      </div>`).join('');
      return [
        input('标题', 'title', slide.title),
        textArea('副标题', 'subtitle', slide.subtitle, 2),
        `<div class="mini-group">
          <div class="mini-group-head"><span>卡片 · ${(slide.cards || []).length}/4</span>
            <button type="button" class="add-btn" data-action="add-card" style="width:auto;height:26px;padding:0 10px"><svg class="ic"><use href="#ic-plus"/></svg> 添加</button>
          </div>${rows}
        </div>`,
        notes,
      ].join('');
    }
    case 'stats': {
      const rows = (slide.stats || []).map((stat, i) => `<div class="mini-row">
        <div class="stack">
          <div class="row2">
            <input data-field="stat-value" data-idx="${i}" value="${escapeHtml(stat.value)}" placeholder="38%">
            <input data-field="stat-label" data-idx="${i}" value="${escapeHtml(stat.label)}" placeholder="说明">
          </div>
        </div>
        <button type="button" class="del-btn" data-action="remove-stat" data-idx="${i}" title="删除这个数字"><svg class="ic"><use href="#ic-trash"/></svg></button>
      </div>`).join('');
      return [
        input('标题', 'title', slide.title),
        textArea('副标题', 'subtitle', slide.subtitle, 2),
        `<div class="mini-group">
          <div class="mini-group-head"><span>关键数字 · ${(slide.stats || []).length}/4</span>
            <button type="button" class="add-btn" data-action="add-stat" style="width:auto;height:26px;padding:0 10px"><svg class="ic"><use href="#ic-plus"/></svg> 添加</button>
          </div>${rows}
        </div>`,
        textArea('结论（可选）', 'insight', slide.insight, 3),
        notes,
      ].join('');
    }
    case 'table':
      return [
        input('标题', 'title', slide.title),
        textArea('副标题', 'subtitle', slide.subtitle, 2),
        `<label class="field"><span>表头（用 | 分隔）</span><input data-field="columns" value="${escapeHtml((slide.columns || []).join(' | '))}"></label>`,
        `<label class="field"><span>数据行（每行一条，单元格用 | 分隔）</span><textarea data-field="rows" class="mono-area" rows="7">${escapeHtml((slide.rows || []).map((r) => r.join(' | ')).join('\n'))}</textarea></label>`,
        '<p class="note">第一行作为表头；单元格里可以写数字、百分比或短句。导出后是真正的 PowerPoint 表格。</p>',
        notes,
      ].join('');
    case 'chart':
      return [
        input('标题', 'title', slide.title),
        textArea('副标题', 'subtitle', slide.subtitle, 2),
        `<label class="field"><span>图表类型</span><select data-field="chart-type">
          <option value="column"${slide.chartType === 'column' ? ' selected' : ''}>柱状图</option>
          <option value="line"${slide.chartType === 'line' ? ' selected' : ''}>折线图</option>
          <option value="pie"${slide.chartType === 'pie' ? ' selected' : ''}>饼图</option>
        </select></label>`,
        `<label class="field"><span>分类（用逗号分隔）</span><input data-field="categories" value="${escapeHtml((slide.categories || []).join(', '))}"></label>`,
        `<label class="field"><span>数据系列（每行：名称: 数值, 数值…）</span><textarea data-field="series" class="mono-area" rows="4">${escapeHtml((slide.series || []).map((s) => `${s.name}: ${s.values.join(', ')}`).join('\n'))}</textarea></label>`,
        textArea('结论（可选）', 'insight', slide.insight, 3),
        '<p class="note">数值必须与分类数量一致；导出后是带内置工作簿的原生 PowerPoint 图表。</p>',
        notes,
      ].join('');
    case 'quote':
      return [
        textArea('引用内容', 'text', slide.text, 4),
        input('出处 / 作者', 'attribution', slide.attribution),
        notes,
      ].join('');
    case 'closing':
      return [
        input('标题', 'title', slide.title),
        textArea('副标题', 'subtitle', slide.subtitle, 2),
        notes,
      ].join('');
    default:
      return notes;
  }
}

function input(label, field, value, extra = '') {
  return `<label class="field"><span>${label}</span><input data-field="${field}" value="${escapeHtml(value || '')}" ${extra}></label>`;
}

function textArea(label, field, value, rows = 2) {
  return `<label class="field"><span>${label}</span><textarea data-field="${field}" rows="${rows}">${escapeHtml(value || '')}</textarea></label>`;
}

function rebuildInspector() {
  if (state.selected < 0) return;
  const slide = state.deck.slides[state.selected];
  $('#inspector-body').innerHTML = inspectorHTML(slide);
  refreshInspectorHeading();
}

/* ── 字段更新 ─────────────────────────────────────────────────────────── */

function updateField(el) {
  if (state.selected < 0 || !state.deck) return;
  const slide = state.deck.slides[state.selected];
  const field = el.dataset.field;
  const value = el.value;
  const idx = Number(el.dataset.idx || 0);

  switch (field) {
    case 'title': slide.title = value; break;
    case 'subtitle': slide.subtitle = value; break;
    case 'eyebrow': slide.eyebrow = value; break;
    case 'index': slide.index = value; break;
    case 'notes': slide.notes = value; break;
    case 'text': slide.text = value; break;
    case 'attribution': slide.attribution = value; break;
    case 'insight': slide.insight = value; break;
    case 'bullets':
      slide.bullets = value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      break;
    case 'columns':
      slide.columns = splitCells(value);
      break;
    case 'rows':
      slide.rows = value.split(/\r?\n/)
        .map((line) => splitCells(line))
        .filter((row) => row.some((cell) => cell.trim()));
      break;
    case 'categories':
      slide.categories = splitList(value);
      break;
    case 'series':
      slide.series = parseSeries(value);
      break;
    case 'chart-type':
      slide.chartType = value;
      break;
    case 'card-title':
      if (slide.cards && slide.cards[idx]) slide.cards[idx].title = value;
      break;
    case 'card-body':
      if (slide.cards && slide.cards[idx]) slide.cards[idx].body = value;
      break;
    case 'stat-value':
      if (slide.stats && slide.stats[idx]) slide.stats[idx].value = value;
      break;
    case 'stat-label':
      if (slide.stats && slide.stats[idx]) slide.stats[idx].label = value;
      break;
    default:
      return;
  }

  refreshInspectorHeading();
  const card = $(`.slide-card[data-index="${state.selected}"]`);
  if (card) {
    const title = card.querySelector('.slide-info h3');
    if (title) title.textContent = slideTitle(slide) || '（无标题）';
  }
  scheduleRender();
}

function splitCells(value) {
  return String(value || '').split(/[|｜]/).map((cell) => cell.trim());
}

function splitList(value) {
  return String(value || '').split(/[,，、]/).map((item) => item.trim()).filter(Boolean);
}

function parseSeries(value) {
  const out = [];
  for (const raw of String(value || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^([^:：]+)[:：](.*)$/.exec(line);
    const name = m ? m[1].trim() : '系列';
    const numbers = (m ? m[2] : line).split(/[,，\s]+/).map((v) => parseFloat(v)).filter((v) => Number.isFinite(v));
    if (numbers.length) out.push({ name: name || '系列', values: numbers });
  }
  return out;
}

function changeCard(action, idx = -1) {
  if (state.selected < 0) return;
  const slide = state.deck.slides[state.selected];
  slide.cards = slide.cards || [];
  if (action === 'add') {
    if (slide.cards.length >= 4) { toast('卡片版式最多 4 张', 'error'); return; }
    slide.cards.push({ title: '新卡片', body: '在这里写一句说明。' });
  } else if (idx >= 0 && slide.cards[idx]) {
    slide.cards.splice(idx, 1);
  }
  rebuildInspector();
  scheduleRender(0);
}

function changeStat(action, idx = -1) {
  if (state.selected < 0) return;
  const slide = state.deck.slides[state.selected];
  slide.stats = slide.stats || [];
  if (action === 'add') {
    if (slide.stats.length >= 4) { toast('数字版式最多 4 个', 'error'); return; }
    slide.stats.push({ value: '100%', label: '说明' });
  } else if (idx >= 0 && slide.stats[idx]) {
    slide.stats.splice(idx, 1);
  }
  rebuildInspector();
  scheduleRender(0);
}

/* ── 预览刷新 ─────────────────────────────────────────────────────────── */

function scheduleRender(delay = 420) {
  if (!state.deck) return;
  if (state.renderTimer) clearTimeout(state.renderTimer);
  state.renderTimer = setTimeout(pushRender, delay);
}

async function pushRender() {
  if (!state.deck) return;
  const seq = ++state.renderSeq;
  try {
    const res = await fetch('/api/render', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deck: state.deck, theme: state.theme }),
    });
    const data = await res.json().catch(() => ({}));
    if (seq !== state.renderSeq) return;
    if (!res.ok || !data.ok) throw new ApiError(data.detail || `HTTP ${res.status}`, data.error);
    state.slides = data.slides || [];
    updatePreviews();
    updateDeckMeta();
  } catch (err) {
    if (seq === state.renderSeq) toast(`预览刷新失败：${err.message}`, 'error');
  }
}

/* ── 导出 ─────────────────────────────────────────────────────────────── */

function syncExportButton() {
  const ready = !!(state.deck && state.health && state.health.features && state.health.features.nativeExport);
  $('#btn-export').disabled = !ready || state.exportBusy;
}

async function exportPptx() {
  if (!state.deck || state.exportBusy) return;
  state.exportBusy = true;
  syncExportButton();
  const label = $('#export-label');
  label.textContent = '编译中…';

  try {
    const res = await fetch('/api/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deck: state.deck,
        theme: state.theme,
        title: state.deck.title,
        nativeObjects: true,
      }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new ApiError(data.detail || `导出失败（HTTP ${res.status}）`, data.error);
    }
    const blob = await res.blob();
    const slides = res.headers.get('X-WizDeck-Slides') || String(state.slides.length);
    const ms = Number(res.headers.get('X-WizDeck-Ms') || 0);
    const name = filenameFromDisposition(res.headers.get('Content-Disposition'), `${state.deck.title || 'wizdeck'}.pptx`);
    downloadBlob(blob, name);
    toast(`已导出 ${slides} 页 · ${formatBytes(blob.size)} · ${(ms / 1000).toFixed(1)}s`, 'ok');
  } catch (err) {
    showError('导出失败', err);
  } finally {
    state.exportBusy = false;
    label.textContent = '导出 PPTX';
    syncExportButton();
  }
}

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function filenameFromDisposition(headers, fallback) {
  const value = headers || '';
  const star = /filename\*=UTF-8''([^;]+)/i.exec(value);
  if (star) {
    try { return decodeURIComponent(star[1]); } catch { /* fall through */ }
  }
  const quoted = /filename="([^"]+)"/i.exec(value);
  return quoted ? quoted[1] : fallback;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/* ── UI 小工具 ───────────────────────────────────────────────────────── */

function toast(message, kind = '') {
  const el = document.createElement('div');
  el.className = `toast${kind === 'error' ? ' is-error' : kind === 'ok' ? ' is-ok' : ''}`;
  el.textContent = message;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), kind === 'error' ? 5200 : 3600);
}

function showError(title, err) {
  $('#err-title').textContent = title;
  $('#err-detail').textContent = (err && err.message) || String(err);
  const dialog = $('#err-dialog');
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else toast(`${title}：${(err && err.message) || err}`, 'error');
}

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}
