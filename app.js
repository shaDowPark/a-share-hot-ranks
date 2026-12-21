/* ==========================================================================
   A股人气榜多源汇总 · 核心前端逻辑 (零外部依赖)
   ========================================================================== */

(function () {
  'use strict';

  const REFRESH_INTERVAL_SEC = 300; // 5 分钟自动刷新
  const THEME_KEY = 'ashare_hot_theme';
  const FAV_KEY = 'ashare_hot_favs';

  const SOURCE_META = [
    { id: 'ths_1h', name: '同花顺人气·1小时', short: '同花顺1h', weightLabel: '权重 10%' },
    { id: 'ths_24h', name: '同花顺人气·24小时', short: '同花顺24h', weightLabel: '权重 40%' },
    { id: 'em', name: '东方财富人气榜', short: '东财人气', weightLabel: '权重 40%' },
    { id: 'xq', name: '雪球热股榜', short: '雪球热股', weightLabel: '权重 10%' },
  ];

  const TOOLTIPS = {
    heat:
      '热度分 = Σ（该榜权重 × 名次位置系数），再对全池归一化到 0–100（最高 100.0）。\n' +
      '权重：同花顺24h 40%、东财 40%、同花顺1h 10%、雪球 10%；\n' +
      '位置系数 = 1 / (1 + (名次 - 1) / 25)。',
    consensus:
      '共识度 = 100 /（1 + 名次标准差 / 7）。\n' +
      '100 表示各平台给出的位次几乎一致（真热度）；数值越低说明平台间分歧越大。仅上榜 ≥ 2 个榜单时计算。',
    pct:
      '取各上榜数据源涨跌幅的中位数。\n' +
      '任一源 ≥ 9.8%（≤ -9.8%）即标记涨停/跌停，避免中位数抹平封板状态。',
  };

  const state = {
    data: null,
    dataMode: 'live', // 'live' | 'fallback'
    tab: 'composite', // composite | resonance | divergence | concepts | lists | docs
    subSource: 'ths_1h',
    filter: 'all', // all | limit_up | limit_down | up | down | resonance | all_lists | cold_hot | fav
    search: '',
    activeConcept: '',
    expandedCode: null,
    sort: {
      composite: { key: 'heat_score', dir: 'desc' },
      resonance: { key: 'list_count', dir: 'desc' },
      divergence: { key: 'consensus', dir: 'asc' },
      concepts: { key: 'rank', dir: 'asc' },
      lists: { key: 'source_rank', dir: 'asc' },
    },
    autoRefresh: true,
    countdown: REFRESH_INTERVAL_SEC,
    favs: loadFavs(),
  };

  let timerId = null;
  let toastTimer = null;

  /* ------------------------------------------------------------------------
     DOM Helpers & Utils
     ------------------------------------------------------------------------ */
  const $ = (id) => document.getElementById(id);

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function loadFavs() {
    try {
      const raw = localStorage.getItem(FAV_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(arr) ? arr : []);
    } catch {
      return new Set();
    }
  }

  function saveFavs() {
    try {
      localStorage.setItem(FAV_KEY, JSON.stringify(Array.from(state.favs)));
    } catch {
      // ignore storage errors
    }
  }

  function formatPct(val) {
    if (val === null || val === undefined || Number.isNaN(val)) return '—';
    const num = Number(val);
    const sign = num > 0 ? '+' : '';
    return `${sign}${num.toFixed(2)}%`;
  }

  function pctClass(val) {
    if (val === null || val === undefined) return 'text-muted';
    if (val > 0) return 'text-up';
    if (val < 0) return 'text-down';
    return 'text-muted';
  }

  function formatHeat(val) {
    if (val === null || val === undefined) return '—';
    const n = Number(val);
    if (n >= 100000000) return (n / 100000000).toFixed(2) + '亿';
    if (n >= 10000) return (n / 10000).toFixed(1) + '万';
    return String(n);
  }

  function formatClock(date) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function formatCountdown(sec) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.remove('show');
    }, 3200);
  }

  function buildExternalLinks(code) {
    const digits = code.slice(2);
    const lower = code.toLowerCase();
    return {
      em: `https://quote.eastmoney.com/${lower}.html`,
      ths: `https://stockpage.10jqka.com.cn/${digits}/`,
      xq: `https://xueqiu.com/S/${code}`,
    };
  }

  /* ------------------------------------------------------------------------
     Theme Management (Light / Dark)
     ------------------------------------------------------------------------ */
  function getCurrentTheme() {
    return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  }

  function setTheme(theme, notify) {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      // ignore
    }
    if (notify) {
      showToast(theme === 'dark' ? '已切换至深色模式' : '已切换至浅色模式');
    }
  }

  /* ------------------------------------------------------------------------
     Data Loading & Auto-Refresh (浏览器直连实时采集 + data.json 兜底融合)
     ------------------------------------------------------------------------ */
  async function loadSnapshotOnly() {
    try {
      const resp = await fetch(`./data.json?t=${Date.now()}`, { cache: 'no-store' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return { data: await resp.json(), mode: 'snapshot' };
    } catch {
      if (window.__FALLBACK_DATA__) {
        return { data: window.__FALLBACK_DATA__, mode: 'fallback' };
      }
      return { data: null, mode: 'none' };
    }
  }

  async function loadData(isManual) {
    const btn = $('refreshBtn');
    btn.classList.add('is-loading');

    try {
      // 1. 先拿到最新的 data.json 快照（用于首屏秒开 + 提取雪球 8 只快照）
      const snap = await loadSnapshotOnly();

      // 首屏尚未渲染过数据时，先立即把快照渲染出来避免白屏等待
      if (!state.data && snap.data) {
        state.data = snap.data;
        state.dataMode = snap.mode;
        $('pageRefreshTime').textContent = `页面刷新 ${formatClock(new Date())}`;
        renderAll();
      }

      // 2. 并行浏览器直连实时拉取（同花顺 1h/24h/概念 + 东财人气榜 + 实时行情）
      let liveMerged = null;
      if (window.HotRanksLiveFetcher && typeof window.HotRanksLiveFetcher.fetchLiveMerged === 'function') {
        try {
          liveMerged = await window.HotRanksLiveFetcher.fetchLiveMerged(snap.data || state.data);
        } catch (err) {
          console.warn('浏览器直连采集异常，自动降级为快照:', err);
        }
      }

      if (liveMerged) {
        state.data = liveMerged;
        state.dataMode = 'browser-live';
      } else if (snap.data) {
        state.data = snap.data;
        state.dataMode = snap.mode;
      }

      if (!state.data) {
        $('tableWrap').innerHTML =
          '<div class="empty-state">未能获取实时数据或 <code>data.json</code>，请检查网络后重试。</div>';
        return;
      }

      $('pageRefreshTime').textContent = `页面刷新 ${formatClock(new Date())}`;
      renderAll();

      if (isManual) {
        const gen = state.data.meta?.generated_at || '--';
        const note = state.data.meta?.note ? ` · ${state.data.meta.note}` : '';
        const prefix = state.dataMode === 'browser-live' ? '已实时刷新' : '已加载快照';
        showToast(`${prefix}（${gen}${note}）`);
      }
    } finally {
      setTimeout(() => btn.classList.remove('is-loading'), 300);
    }
  }

  function startAutoRefreshTimer() {
    clearInterval(timerId);
    timerId = setInterval(() => {
      if (!state.autoRefresh) return;
      state.countdown -= 1;
      if (state.countdown <= 0) {
        state.countdown = REFRESH_INTERVAL_SEC;
        loadData(false);
      }
      updateAutoBtnUI();
    }, 1000);
    updateAutoBtnUI();
  }

  function updateAutoBtnUI() {
    const btn = $('autoBtn');
    const label = $('autoBtnLabel');
    if (state.autoRefresh) {
      btn.classList.add('is-active');
      label.textContent = `自动刷新 · ${formatCountdown(state.countdown)}`;
    } else {
      btn.classList.remove('is-active');
      label.textContent = '自动刷新 · 已暂停';
    }
  }

  /* ------------------------------------------------------------------------
     Filtering & Sorting Logic
     ------------------------------------------------------------------------ */
  function stockMatchesToolbar(st) {
    // 概念精确过滤（来自概念板块点击或概念标签点击）
    if (state.activeConcept) {
      const target = state.activeConcept.toLowerCase();
      const hitConcept = (st.concepts || []).some((c) => c.toLowerCase().includes(target));
      const hitTopic = (st.topic || '').toLowerCase().includes(target);
      if (!hitConcept && !hitTopic) return false;
    }

    // 快捷筛选按钮
    switch (state.filter) {
      case 'limit_up':
        if (!st.is_limit_up) return false;
        break;
      case 'limit_down':
        if (!st.is_limit_down) return false;
        break;
      case 'up':
        if (st.pct === null || st.pct <= 0) return false;
        break;
      case 'down':
        if (st.pct === null || st.pct >= 0) return false;
        break;
      case 'resonance':
        if (st.list_count < 3) return false;
        break;
      case 'all_lists':
        if (st.list_count < 4) return false;
        break;
      case 'cold_hot':
        if (!(st.list_count === 1 && st.pct !== null && st.pct >= 5)) return false;
        break;
      case 'fav':
        if (!state.favs.has(st.code)) return false;
        break;
      default:
        break;
    }

    // 搜索关键词
    if (state.search) {
      const q = state.search.toLowerCase();
      const hay = [
        st.code,
        st.name,
        ...(st.concepts || []),
        ...(st.tags || []),
        st.topic || '',
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }

    return true;
  }

  function compareValues(a, b, dir) {
    const aNil = a === null || a === undefined;
    const bNil = b === null || b === undefined;
    if (aNil && bNil) return 0;
    if (aNil) return 1;
    if (bNil) return -1;
    if (typeof a === 'string' && typeof b === 'string') {
      return dir === 'asc' ? a.localeCompare(b, 'zh-CN') : b.localeCompare(a, 'zh-CN');
    }
    return dir === 'asc' ? a - b : b - a;
  }

  function getStockRowsForTab(tab) {
    const all = state.data?.stocks || [];
    let rows = [];

    if (tab === 'composite') {
      rows = all.filter(stockMatchesToolbar);
    } else if (tab === 'resonance') {
      rows = all.filter((s) => s.list_count >= 3 && stockMatchesToolbar(s));
    } else if (tab === 'divergence') {
      rows = all.filter((s) => s.list_count >= 2 && s.consensus !== null && stockMatchesToolbar(s));
    } else if (tab === 'lists') {
      const sid = state.subSource;
      const byCode = new Map(all.map((s) => [s.code, s]));
      const rawList = state.data?.lists?.[sid] || [];
      rows = rawList
        .map((entry) => {
          const base = byCode.get(entry.code);
          if (!base) return null;
          return {
            ...base,
            source_rank: entry.rank,
            source_pct: entry.pct !== null && entry.pct !== undefined ? entry.pct : base.pct,
            source_heat: entry.heat,
          };
        })
        .filter((s) => s && stockMatchesToolbar(s));
    }

    const sortCfg = state.sort[tab];
    if (sortCfg) {
      rows.sort((a, b) => {
        const primary = compareValues(a[sortCfg.key], b[sortCfg.key], sortCfg.dir);
        if (primary !== 0) return primary;
        // 二级稳定排序
        if (tab === 'lists') return (a.source_rank || 999) - (b.source_rank || 999);
        return (b.heat_score || 0) - (a.heat_score || 0);
      });
    }
    return rows;
  }

  function getConceptRows() {
    let rows = [...(state.data?.concepts || [])];
    if (state.search) {
      const q = state.search.toLowerCase();
      rows = rows.filter(
        (c) =>
          (c.name || '').toLowerCase().includes(q) ||
          (c.heat_tag || '').toLowerCase().includes(q) ||
          (c.code || '').toLowerCase().includes(q)
      );
    }
    const sortCfg = state.sort.concepts;
    rows.sort((a, b) => compareValues(a[sortCfg.key], b[sortCfg.key], sortCfg.dir));
    return rows;
  }

  /* ------------------------------------------------------------------------
     Rendering: Header Meta, KPIs, Toolbar State
     ------------------------------------------------------------------------ */
  function renderHeaderAndKpi() {
    const { meta, kpi, stocks, concepts } = state.data;

    // Status pill
    const pill = $('liveBadge');
    if (state.dataMode === 'browser-live') {
      pill.textContent = (meta.note || '').includes('休市') ? '休市 · 直连' : '实时直连';
      pill.classList.toggle('is-fallback', (meta.note || '').includes('休市'));
    } else if (state.dataMode === 'fallback') {
      pill.textContent = '本地快照';
      pill.classList.add('is-fallback');
    } else if ((meta.note || '').includes('休市')) {
      pill.textContent = '休市快照';
      pill.classList.add('is-fallback');
    } else {
      pill.textContent = '快照同步';
      pill.classList.remove('is-fallback');
    }

    $('metaGenerated').textContent = `数据生成 ${meta.generated_at || '--'}`;
    $('metaNote').textContent = meta.note || '4 源采集正常';
    $('metaCounts').textContent = `${meta.source_count || 4} 个榜单 / ${meta.stock_count || stocks.length} 只`;

    // Tab counts
    const divergenceCount = stocks.filter((s) => s.list_count >= 2 && s.consensus !== null).length;
    $('badgeComposite').textContent = stocks.length;
    $('badgeResonance').textContent = kpi.resonance;
    $('badgeDivergence').textContent = divergenceCount;
    $('badgeConcepts').textContent = (concepts || []).length;

    // KPI values
    $('kpiTotal').textContent = kpi.total;
    $('kpiLimitUp').textContent = kpi.limit_up;
    $('kpiLimitDown').textContent = kpi.limit_down;
    $('kpiUpDown').innerHTML = `<span class="text-up">${kpi.up}</span> <span class="text-muted">/</span> <span class="text-down">${kpi.down}</span>`;
    $('kpiFlat').textContent = `平盘 ${kpi.flat} 只`;
    const avgEl = $('kpiAvgPct');
    avgEl.textContent = formatPct(kpi.avg_pct);
    avgEl.className = `kpi-value ${pctClass(kpi.avg_pct)}`;
    $('kpiAllLists').textContent = kpi.all_lists;
    $('kpiResonance').textContent = kpi.resonance;

    // Subtab counts & status dots
    (meta.sources || []).forEach((s) => {
      const cntEl = $(`cnt-${s.id}`);
      if (cntEl) cntEl.textContent = s.count;
      const dot = document.querySelector(`[data-src-dot="${s.id}"]`);
      if (dot) dot.classList.toggle('is-cached', !s.live);
    });

    // Fav count
    $('favCount').textContent = state.favs.size;
  }

  function syncToolbarVisibility() {
    const isDocs = state.tab === 'docs';
    const isConcepts = state.tab === 'concepts';
    const isLists = state.tab === 'lists';

    $('toolbar').hidden = isDocs;
    $('filterGroup').hidden = isConcepts;
    $('subtabsBar').hidden = !isLists;
    $('activeChipBar').hidden = !state.activeConcept || isDocs || isConcepts;
    $('activeConceptLabel').textContent = state.activeConcept || '';

    $('tableWrap').hidden = isDocs;
    $('docsWrap').hidden = !isDocs;

    // Highlight active filter button
    document.querySelectorAll('#filterGroup .pill-btn').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.filter === state.filter);
    });

    // Highlight active main tab
    document.querySelectorAll('#mainTabs .tab-btn').forEach((btn) => {
      const active = btn.dataset.tab === state.tab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    });

    // Highlight active subtab
    document.querySelectorAll('#subtabsBar .subtab-btn').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.source === state.subSource);
    });
  }

  /* ------------------------------------------------------------------------
     Rendering: Tables & Expanded Detail Drawer
     ------------------------------------------------------------------------ */
  function renderSortHeader(tab, key, label, opts = {}) {
    const sortCfg = state.sort[tab];
    const isSorted = sortCfg && sortCfg.key === key;
    const arrow = isSorted ? (sortCfg.dir === 'asc' ? '▲' : '▼') : '⇅';
    const cls = [
      'sortable',
      isSorted ? 'is-sorted' : '',
      opts.align === 'right' ? 'num-col' : '',
      opts.align === 'center' ? 'center-col' : '',
      opts.hideSm ? 'hide-sm' : '',
    ]
      .filter(Boolean)
      .join(' ');
    const tipHtml = opts.tip
      ? `<span class="tip-trigger" data-tip="${opts.tip}" tabindex="0" aria-label="指标说明">?</span>`
      : '';
    return `<th class="${cls}" data-sort-key="${key}"><span class="th-inner">${esc(label)}${tipHtml}<span class="sort-ind">${arrow}</span></span></th>`;
  }

  function renderRankCell(num) {
    const topCls = num === 1 ? 'top-1' : num === 2 ? 'top-2' : num === 3 ? 'top-3' : '';
    return `<span class="rank-num ${topCls}">${num}</span>`;
  }

  function renderDots(count) {
    let dots = '';
    for (let i = 1; i <= 4; i++) {
      dots += `<i class="${i <= count ? 'on' : ''}"></i>`;
    }
    return `<span class="dots-cell"><span class="dot-grid" aria-hidden="true">${dots}</span><strong>${count}</strong></span>`;
  }

  function renderConsensus(val) {
    if (val === null || val === undefined) return '<span class="text-muted">—</span>';
    const cls = val >= 70 ? 'consensus-high' : val >= 45 ? 'consensus-mid' : 'consensus-low';
    return `<span class="consensus-pill ${cls}">${val}</span>`;
  }

  function renderStockIdentityCell(st) {
    const isFav = state.favs.has(st.code);
    const rangeTip =
      st.pct_min !== null && st.pct_max !== null && st.pct_min !== st.pct_max
        ? `多源涨幅区间：${formatPct(st.pct_min)} ~ ${formatPct(st.pct_max)}`
        : '点击展开各榜单明细';

    const badges = [];
    if (st.is_limit_up) badges.push('<span class="badge badge-up">涨停</span>');
    if (st.is_limit_down) badges.push('<span class="badge badge-down">跌停</span>');
    // 展示最具代表性的连板/趋势标签（排除纯排名变化）
    const boardTag = (st.tags || []).find((t) => t.includes('板') || t.includes('天'));
    if (boardTag) badges.push(`<span class="badge badge-streak hide-sm">${esc(boardTag)}</span>`);

    return `
      <div class="stock-cell" title="${esc(rangeTip)}">
        <button class="fav-btn ${isFav ? 'is-fav' : ''}" type="button" data-fav-code="${esc(st.code)}" title="${isFav ? '取消自选' : '加入自选'}">${isFav ? '★' : '☆'}</button>
        <span class="expand-chevron" aria-hidden="true">▸</span>
        <span class="stock-code hide-sm">${esc(st.code)}</span>
        <span class="stock-name">${esc(st.name)}</span>
        ${badges.join('')}
      </div>
    `;
  }

  function renderDetailRow(st, colSpan) {
    const links = buildExternalLinks(st.code);
    const cardsHtml = SOURCE_META.map((src) => {
      const info = st.sources?.[src.id];
      if (!info) {
        return `
          <div class="src-card is-missing">
            <div class="src-card-head">
              <span>${esc(src.name)}</span>
              <span class="src-weight">${src.weightLabel}</span>
            </div>
            <div class="src-card-main">
              <span class="text-muted">未上榜</span>
            </div>
          </div>
        `;
      }
      const metaParts = [];
      if (info.heat !== null && info.heat !== undefined) {
        metaParts.push(`<span>热度 ${formatHeat(info.heat)}</span>`);
      }
      (info.tags || []).forEach((t) => {
        metaParts.push(`<span class="badge badge-streak">${esc(t)}</span>`);
      });

      return `
        <div class="src-card">
          <div class="src-card-head">
            <span>${esc(src.name)}</span>
            <span class="src-weight">${src.weightLabel}</span>
          </div>
          <div class="src-card-main">
            <span class="src-rank">#${info.rank}</span>
            <span class="pct-val ${pctClass(info.pct)}">${formatPct(info.pct)}</span>
          </div>
          ${metaParts.length ? `<div class="src-meta">${metaParts.join('')}</div>` : ''}
        </div>
      `;
    }).join('');

    const conceptChips = (st.concepts || [])
      .map((c) => `<button class="concept-chip" type="button" data-concept-jump="${esc(c)}">${esc(c)}</button>`)
      .join('');

    const rangeInfo =
      st.pct_min !== null && st.pct_max !== null && st.pct_min !== st.pct_max
        ? `<span class="badge badge-neutral">多源涨幅区间 ${formatPct(st.pct_min)} ~ ${formatPct(st.pct_max)}</span>`
        : '';

    return `
      <tr class="detail-row">
        <td colspan="${colSpan}">
          <div class="detail-card">
            <div class="detail-sources-grid">${cardsHtml}</div>
            <div class="detail-bottom">
              <div class="detail-meta-left">
                ${st.topic ? `<span class="topic-note">题材：${esc(st.topic)}</span>` : ''}
                ${rangeInfo}
                ${conceptChips ? `<div class="concept-chips">${conceptChips}</div>` : ''}
              </div>
              <div class="ext-links">
                <a class="ext-link" href="${links.em}" target="_blank" rel="noopener noreferrer">东财行情 ↗</a>
                <a class="ext-link" href="${links.ths}" target="_blank" rel="noopener noreferrer">同花顺 F10 ↗</a>
                <a class="ext-link" href="${links.xq}" target="_blank" rel="noopener noreferrer">雪球讨论 ↗</a>
              </div>
            </div>
          </div>
        </td>
      </tr>
    `;
  }

  function renderCompositeLikeTable(tab) {
    const rows = getStockRowsForTab(tab);
    $('resultHint').textContent = `共 ${rows.length} 只`;

    if (rows.length === 0) {
      $('tableWrap').innerHTML = '<div class="empty-state">当前筛选条件下暂无匹配标的，试试切换筛选标签或清空搜索词。</div>';
      return;
    }

    const thead = `
      <thead>
        <tr>
          <th style="width:52px">#</th>
          ${renderSortHeader(tab, 'name', '代码 / 名称')}
          ${renderSortHeader(tab, 'heat_score', '热度分', { tip: 'heat' })}
          ${renderSortHeader(tab, 'list_count', '上榜数')}
          ${renderSortHeader(tab, 'best_rank', '最佳', { align: 'right' })}
          ${renderSortHeader(tab, 'avg_rank', '均位', { align: 'right' })}
          ${renderSortHeader(tab, 'consensus', '共识度', { align: 'center', tip: 'consensus' })}
          ${renderSortHeader(tab, 'pct', '涨跌幅', { align: 'right', tip: 'pct' })}
          <th class="hide-sm">概念</th>
        </tr>
      </thead>
    `;

    const tbody = rows
      .map((st, idx) => {
        const expanded = state.expandedCode === st.code;
        const chips = (st.concepts || [])
          .slice(0, 2)
          .map((c) => `<button class="concept-chip" type="button" data-concept-jump="${esc(c)}">${esc(c)}</button>`)
          .join('');
        const mainRow = `
          <tr class="stock-row ${expanded ? 'is-expanded' : ''}" data-code="${esc(st.code)}">
            <td>${renderRankCell(idx + 1)}</td>
            <td>${renderStockIdentityCell(st)}</td>
            <td>
              <div class="heat-cell">
                <div class="heat-track"><div class="heat-fill" style="width:${Math.max(4, Math.min(100, st.heat_score))}%"></div></div>
                <span class="heat-val">${st.heat_score.toFixed(1)}</span>
              </div>
            </td>
            <td>${renderDots(st.list_count)}</td>
            <td class="num-col">${st.best_rank}</td>
            <td class="num-col">${st.avg_rank.toFixed(1)}</td>
            <td class="center-col">${renderConsensus(st.consensus)}</td>
            <td class="num-col"><span class="pct-val ${pctClass(st.pct)}">${formatPct(st.pct)}</span></td>
            <td class="hide-sm"><div class="concept-chips">${chips || '<span class="text-muted">—</span>'}</div></td>
          </tr>
        `;
        return expanded ? mainRow + renderDetailRow(st, 9) : mainRow;
      })
      .join('');

    $('tableWrap').innerHTML = `<table class="data-table">${thead}<tbody>${tbody}</tbody></table>`;
  }

  function renderConceptsTable() {
    const rows = getConceptRows();
    $('resultHint').textContent = `共 ${rows.length} 个概念`;

    if (rows.length === 0) {
      $('tableWrap').innerHTML = '<div class="empty-state">暂无匹配的热门概念板块。</div>';
      return;
    }

    const totalConcepts = Math.max(1, (state.data?.concepts || []).length);
    const thead = `
      <thead>
        <tr>
          ${renderSortHeader('concepts', 'rank', '热榜名次')}
          ${renderSortHeader('concepts', 'name', '概念板块（点击筛个股）')}
          ${renderSortHeader('concepts', 'pct', '板块涨幅', { align: 'right' })}
          <th class="hide-sm">热度标记</th>
          ${renderSortHeader('concepts', 'pct_rank', '涨幅强度')}
        </tr>
      </thead>
    `;

    const tbody = rows
      .map((c) => {
        const tag = c.heat_tag || '';
        let tagBadge = '<span class="text-muted">—</span>';
        if (tag) {
          const isFirst = tag.includes('首次') || tag.includes('新');
          tagBadge = `<span class="badge ${isFirst ? 'badge-first' : 'badge-streak'}">${esc(tag)}</span>`;
        }
        const pctRank = c.pct_rank || totalConcepts;
        const barWidth = Math.max(8, Math.round(((totalConcepts - pctRank + 1) / totalConcepts) * 100));

        return `
          <tr class="stock-row" data-concept-row="${esc(c.name)}">
            <td>${renderRankCell(c.rank)}</td>
            <td>
              <span class="concept-link" data-concept-jump="${esc(c.name)}">
                <span>${esc(c.name)}</span>
                <span class="go-arrow">→</span>
              </span>
            </td>
            <td class="num-col"><span class="pct-val ${pctClass(c.pct)}">${formatPct(c.pct)}</span></td>
            <td class="hide-sm">${tagBadge}</td>
            <td>
              <div class="heat-cell">
                <div class="heat-track"><div class="heat-fill" style="width:${barWidth}%"></div></div>
                <span class="text-muted" style="font-size:12px">涨幅第 ${pctRank}</span>
              </div>
            </td>
          </tr>
        `;
      })
      .join('');

    $('tableWrap').innerHTML = `<table class="data-table">${thead}<tbody>${tbody}</tbody></table>`;
  }

  function renderPerListTable() {
    const rows = getStockRowsForTab('lists');
    $('resultHint').textContent = `共 ${rows.length} 只`;

    if (rows.length === 0) {
      $('tableWrap').innerHTML = '<div class="empty-state">当前分榜在筛选条件下暂无匹配标的。</div>';
      return;
    }

    const thead = `
      <thead>
        <tr>
          ${renderSortHeader('lists', 'source_rank', '名次')}
          ${renderSortHeader('lists', 'name', '代码 / 名称')}
          ${renderSortHeader('lists', 'source_pct', '涨跌幅', { align: 'right' })}
          ${renderSortHeader('lists', 'source_heat', '源热度', { align: 'right', hideSm: true })}
          ${renderSortHeader('lists', 'list_count', '多榜覆盖')}
          ${renderSortHeader('lists', 'best_rank', '最佳', { align: 'right' })}
          ${renderSortHeader('lists', 'avg_rank', '均位', { align: 'right', hideSm: true })}
          ${renderSortHeader('lists', 'heat_score', '综合热度', { align: 'right' })}
        </tr>
      </thead>
    `;

    const tbody = rows
      .map((st) => {
        const expanded = state.expandedCode === st.code;
        const mainRow = `
          <tr class="stock-row ${expanded ? 'is-expanded' : ''}" data-code="${esc(st.code)}">
            <td>${renderRankCell(st.source_rank)}</td>
            <td>${renderStockIdentityCell(st)}</td>
            <td class="num-col"><span class="pct-val ${pctClass(st.source_pct)}">${formatPct(st.source_pct)}</span></td>
            <td class="num-col hide-sm text-muted">${formatHeat(st.source_heat)}</td>
            <td>${renderDots(st.list_count)}</td>
            <td class="num-col">${st.best_rank}</td>
            <td class="num-col hide-sm">${st.avg_rank.toFixed(1)}</td>
            <td class="num-col"><strong>${st.heat_score.toFixed(1)}</strong></td>
          </tr>
        `;
        return expanded ? mainRow + renderDetailRow(st, 8) : mainRow;
      })
      .join('');

    $('tableWrap').innerHTML = `<table class="data-table">${thead}<tbody>${tbody}</tbody></table>`;
  }

  function renderDocs() {
    const sources = state.data?.meta?.sources || [];
    const srcCards = sources
      .map((s) => {
        const timeStr = s.updated_at ? ` · ${s.updated_at.slice(5)}` : '';
        return `
          <div class="source-status-item">
            <div>
              <strong>${esc(s.name)}</strong>
              <span class="text-muted" style="font-size:12px;margin-left:6px">权重 ${Math.round(s.weight * 100)}%</span>
            </div>
            <div>
              <span class="badge ${s.live ? 'badge-down' : 'badge-streak'}">${s.live ? '浏览器直连' : '快照'} · ${s.count} 只${esc(timeStr)}</span>
            </div>
          </div>
        `;
      })
      .join('');

    $('docsWrap').innerHTML = `
      <div class="docs-grid">
        <div class="doc-section is-wide">
          <h2>数据来源：浏览器直连实时采集 + 快照融合</h2>
          <div class="source-status-grid">${srcCards}</div>
          <p>
            <strong>同花顺人气（1h / 24h）、东方财富人气榜（100 只 + 实时行情）与同花顺热门概念（Top 20）</strong>均支持浏览器端实时直连拉取（占总热度权重 90%），打开页面或点击右上角「刷新」即可在 1 秒内实时重算最新榜单。
            <strong>雪球热股榜</strong>（8 只，权重 10%）因接口需要 Cookie 无法浏览器直连，自动融合仓库 <span class="doc-code">data.json</span> 中最近一次 GitHub Actions 采集的快照，并用实时行情同步刷新其最新涨跌幅；在仓库 Secrets 配置 <span class="doc-code">XUEQIU_COOKIE</span> 可解锁更多雪球条数。
          </p>
        </div>

        <div class="doc-section">
          <h2>指标口径与计算公式</h2>
          <ul class="doc-list">
            <li><strong>上榜数</strong>：标的在 4 个榜单中出现的总次数，点阵图直观展示跨平台覆盖广度。</li>
            <li><strong>热度分（0–100）</strong>：按权重（同花顺 24h 40%、东方财富 40%、同花顺 1h 10%、雪球 10%）与名次位置系数 <span class="doc-code">1 / (1 + (rank - 1) / 25)</span> 加权求和后，对全池最大值归一化。</li>
            <li><strong>共识度（0–100）</strong>：由各榜名次标准差反推 <span class="doc-code">100 / (1 + σ / 7)</span>；100 表示各站位次高度一致，数值低说明平台间分歧大。</li>
            <li><strong>涨停 / 跌停</strong>：任一源涨幅 ≥ 9.8%（或 ≤ -9.8%）即标记，避免中位数把刚封板或炸板状态抹平。</li>
          </ul>
        </div>

        <div class="doc-section">
          <h2>刷新机制与雪球快照更新节奏</h2>
          <p>
            <strong>前端秒级刷新</strong>：每 5 分钟自动轮询或点击「刷新」时，浏览器直接实时拉取同花顺 1h/24h、东财人气榜与概念板块，同时检查 <span class="doc-code">data.json</span> 是否有更新的雪球快照。
          </p>
          <p>
            <strong>雪球快照与离线兜底</strong>：由仓库内置的 <span class="doc-code">.github/workflows/deploy.yml</span> 定时运行 <span class="doc-code">fetch_hots.py</span> 更新（交易日 09:13–15:43 每半小时错峰触发 + 盘后/晚间补抓），也可在 GitHub Actions 页面随时点击 <em>Run workflow</em> 手动立即刷新雪球快照。
          </p>
        </div>

        <div class="doc-section is-wide">
          <h2>几个可以直接用的实战看法</h2>
          <ul class="doc-list">
            <li><strong>多榜共振</strong>：上榜数接近满格且共识度高 —— 说明多个平台资金与散户同时聚焦，不是单一站点的孤立情绪。</li>
            <li><strong>榜单分歧</strong>：上榜数不少但共识度偏低 —— 平台间排名方差大，有人猛推、有人不认，博弈空间大但也最容易剧烈波动。</li>
            <li><strong>冷榜高涨</strong>：涨幅靠前（≥ 5%）但仅上 1 个榜 —— 工具栏已内置「冷榜高涨」快捷筛选，用于发现刚启动、情绪尚未全网扩散的标的。</li>
            <li><strong>概念板块联动</strong>：个股热度前列若密集落在同一概念，那个方向往往就是当天主线；在「概念板块」中点击任意概念名称即可一键联动筛选对应个股。</li>
          </ul>
        </div>
      </div>
    `;
  }

  function renderAll() {
    if (!state.data) return;
    renderHeaderAndKpi();
    syncToolbarVisibility();

    if (state.tab === 'docs') {
      renderDocs();
    } else if (state.tab === 'concepts') {
      renderConceptsTable();
    } else if (state.tab === 'lists') {
      renderPerListTable();
    } else {
      renderCompositeLikeTable(state.tab);
    }
  }

  /* ------------------------------------------------------------------------
     CSV Export (UTF-8 with BOM for Excel compatibility)
     ------------------------------------------------------------------------ */
  function exportCurrentCsv() {
    if (!state.data) return;
    const today = new Date().toISOString().slice(0, 10);
    let headers = [];
    let lines = [];
    let filename = `ashare_hot_${state.tab}_${today}.csv`;

    const csvCell = (v) => {
      const s = v === null || v === undefined ? '' : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };

    if (state.tab === 'concepts') {
      headers = ['热榜名次', '概念板块', '板块涨幅(%)', '热度标记', '涨幅排名'];
      const rows = getConceptRows();
      lines = rows.map((c) => [c.rank, c.name, c.pct ?? '', c.heat_tag || '', c.pct_rank ?? '']);
    } else {
      const tabKey = state.tab === 'docs' ? 'composite' : state.tab;
      headers = ['排名', '代码', '名称', '热度分', '上榜数', '最佳名次', '平均名次', '共识度', '涨跌幅(%)', '概念'];
      const rows = getStockRowsForTab(tabKey);
      lines = rows.map((st, i) => [
        tabKey === 'lists' ? st.source_rank : i + 1,
        st.code,
        st.name,
        st.heat_score,
        st.list_count,
        st.best_rank,
        st.avg_rank,
        st.consensus ?? '',
        st.pct ?? '',
        (st.concepts || []).join(' / '),
      ]);
      filename = `${tabKey === 'lists' ? state.subSource : tabKey}_${today}.csv`;
    }

    const csvContent =
      '\uFEFF' + [headers, ...lines].map((row) => row.map(csvCell).join(',')).join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast(`已导出 ${filename}（${lines.length} 条记录）`);
  }

  /* ------------------------------------------------------------------------
     Tooltip Positioning
     ------------------------------------------------------------------------ */
  function showTooltip(target, key) {
    const text = TOOLTIPS[key];
    if (!text) return;
    const tip = $('tip');
    tip.textContent = text;
    tip.style.whiteSpace = 'pre-line';
    tip.hidden = false;

    const rect = target.getBoundingClientRect();
    const tipRect = tip.getBoundingClientRect();
    let left = rect.left + rect.width / 2 - tipRect.width / 2;
    left = Math.max(12, Math.min(window.innerWidth - tipRect.width - 12, left));
    let top = rect.bottom + 8;
    if (top + tipRect.height > window.innerHeight - 12) {
      top = rect.top - tipRect.height - 8;
    }
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  }

  function hideTooltip() {
    $('tip').hidden = true;
  }

  /* ------------------------------------------------------------------------
     Event Listeners
     ------------------------------------------------------------------------ */
  function bindEvents() {
    // Manual refresh
    $('refreshBtn').addEventListener('click', () => {
      state.countdown = REFRESH_INTERVAL_SEC;
      updateAutoBtnUI();
      loadData(true);
    });

    // Auto refresh toggle
    $('autoBtn').addEventListener('click', () => {
      state.autoRefresh = !state.autoRefresh;
      if (state.autoRefresh) {
        state.countdown = REFRESH_INTERVAL_SEC;
        showToast('已开启自动刷新：每 5 分钟轮询 data.json');
      } else {
        showToast('已暂停自动刷新');
      }
      updateAutoBtnUI();
    });

    // Theme toggle
    $('themeBtn').addEventListener('click', () => {
      const next = getCurrentTheme() === 'dark' ? 'light' : 'dark';
      setTheme(next, true);
    });

    // Main tabs
    $('mainTabs').addEventListener('click', (e) => {
      const btn = e.target.closest('.tab-btn');
      if (!btn) return;
      state.tab = btn.dataset.tab;
      state.expandedCode = null;
      renderAll();
    });

    // Subtabs (per-list)
    $('subtabsBar').addEventListener('click', (e) => {
      const btn = e.target.closest('.subtab-btn');
      if (!btn) return;
      state.subSource = btn.dataset.source;
      state.expandedCode = null;
      renderAll();
    });

    // KPI quick filter shortcuts
    $('kpiGrid').addEventListener('click', (e) => {
      const card = e.target.closest('[data-kpi-action]');
      if (!card) return;
      const action = card.dataset.kpiAction;
      state.activeConcept = '';
      if (action === 'resonance') {
        state.tab = 'resonance';
        state.filter = 'all';
      } else {
        state.tab = 'composite';
        state.filter = action;
      }
      state.expandedCode = null;
      renderAll();
    });

    // Filter pills
    $('filterGroup').addEventListener('click', (e) => {
      const btn = e.target.closest('.pill-btn');
      if (!btn) return;
      state.filter = btn.dataset.filter;
      state.expandedCode = null;
      renderAll();
    });

    // Search input
    const searchEl = $('searchInput');
    const clearBtn = $('clearSearchBtn');
    searchEl.addEventListener('input', () => {
      state.search = searchEl.value.trim();
      clearBtn.hidden = !state.search;
      renderAll();
    });
    clearBtn.addEventListener('click', () => {
      searchEl.value = '';
      state.search = '';
      clearBtn.hidden = true;
      searchEl.focus();
      renderAll();
    });

    // Clear active concept filter
    $('clearConceptBtn').addEventListener('click', () => {
      state.activeConcept = '';
      renderAll();
    });

    // CSV export
    $('exportCsvBtn').addEventListener('click', exportCurrentCsv);

    // Table delegated clicks: sort, fav, concept jump, row expand
    $('tableWrap').addEventListener('click', (e) => {
      // Tooltip trigger click
      const tipEl = e.target.closest('.tip-trigger');
      if (tipEl) {
        e.stopPropagation();
        showTooltip(tipEl, tipEl.dataset.tip);
        return;
      }

      // Column sort
      const th = e.target.closest('th.sortable');
      if (th) {
        const key = th.dataset.sortKey;
        const tabKey = state.tab;
        const cur = state.sort[tabKey];
        if (cur.key === key) {
          cur.dir = cur.dir === 'asc' ? 'desc' : 'asc';
        } else {
          cur.key = key;
          cur.dir = key === 'rank' || key === 'source_rank' || key === 'best_rank' || key === 'avg_rank' || key === 'pct_rank' ? 'asc' : 'desc';
        }
        renderAll();
        return;
      }

      // Favorite toggle
      const favBtn = e.target.closest('[data-fav-code]');
      if (favBtn) {
        e.stopPropagation();
        const code = favBtn.dataset.favCode;
        if (state.favs.has(code)) {
          state.favs.delete(code);
          showToast(`已将 ${code} 移出自选`);
        } else {
          state.favs.add(code);
          showToast(`已将 ${code} 加入自选`);
        }
        saveFavs();
        renderAll();
        return;
      }

      // Concept jump (works from Concepts tab AND stock concept chips)
      const conceptBtn = e.target.closest('[data-concept-jump]');
      if (conceptBtn) {
        e.stopPropagation();
        const cname = conceptBtn.dataset.conceptJump;
        state.activeConcept = cname;
        state.tab = 'composite';
        state.filter = 'all';
        state.expandedCode = null;
        renderAll();
        showToast(`已筛选概念：${cname}`);
        return;
      }

      // Concept row click
      const conceptRow = e.target.closest('tr[data-concept-row]');
      if (conceptRow) {
        const cname = conceptRow.dataset.conceptRow;
        state.activeConcept = cname;
        state.tab = 'composite';
        state.filter = 'all';
        state.expandedCode = null;
        renderAll();
        showToast(`已筛选概念：${cname}`);
        return;
      }

      // External links inside detail panel shouldn't collapse row
      if (e.target.closest('a.ext-link')) return;

      // Expand / collapse stock detail row
      const row = e.target.closest('tr.stock-row[data-code]');
      if (row) {
        const code = row.dataset.code;
        state.expandedCode = state.expandedCode === code ? null : code;
        renderAll();
      }
    });

    // Tooltip hover handling
    document.addEventListener('mouseover', (e) => {
      const tipEl = e.target.closest('.tip-trigger');
      if (tipEl) showTooltip(tipEl, tipEl.dataset.tip);
    });
    document.addEventListener('mouseout', (e) => {
      if (e.target.closest('.tip-trigger')) hideTooltip();
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.tip-trigger')) hideTooltip();
    });

    // Keyboard shortcuts: '/' focuses search, 'Escape' clears search/tooltip
    document.addEventListener('keydown', (e) => {
      if (e.key === '/' && document.activeElement !== searchEl && state.tab !== 'docs') {
        e.preventDefault();
        searchEl.focus();
      } else if (e.key === 'Escape') {
        hideTooltip();
        if (document.activeElement === searchEl && searchEl.value) {
          searchEl.value = '';
          state.search = '';
          clearBtn.hidden = true;
          renderAll();
        }
      }
    });
  }

  /* ------------------------------------------------------------------------
     Init
     ------------------------------------------------------------------------ */
  function init() {
    bindEvents();
    startAutoRefreshTimer();
    loadData(false);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
