/* ==========================================================================
   浏览器直连实时采集与多源融合引擎 (live-fetcher.js)
   --------------------------------------------------------------------------
   - 同花顺人气 1h / 24h / 热门概念 Top 20：原生 CORS 直连实时拉取
   - 东方财富人气榜 Top 100：原生 CORS POST 直连 + JSONP/腾讯行情批量补全
   - 雪球热股榜（8 只，权重 10%）：受 Cookie 限制无法浏览器直连，自动融合
     data.json 中的最新快照，并用实时行情补全其最新涨跌幅
   - 若某源临时失败，自动回退至 data.json 对应源快照，保障页面零白屏
   ========================================================================== */

(function (global) {
  'use strict';

  const SOURCES = [
    { id: 'ths_1h', name: '同花顺人气·1小时', short: '同花顺1h', platform: '同花顺', weight: 0.10 },
    { id: 'ths_24h', name: '同花顺人气·24小时', short: '同花顺24h', platform: '同花顺', weight: 0.40 },
    { id: 'em', name: '东方财富人气榜', short: '东财人气', platform: '东方财富', weight: 0.40 },
    { id: 'xq', name: '雪球热股榜', short: '雪球热股', platform: '雪球', weight: 0.10 },
  ];

  const WEIGHTS = Object.fromEntries(SOURCES.map((s) => [s.id, s.weight]));
  const EASTMONEY_UT = '7eea3edcaed734bea9cbfc24409ed989';
  let jsonpSeq = 0;

  /* ------------------------------------------------------------------------
     基础工具函数
     ------------------------------------------------------------------------ */
  function getBeijingDate() {
    const now = new Date();
    const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
    return new Date(utcMs + 8 * 3600000);
  }

  function formatBjDateTime(d) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function normalizeACode(raw) {
    if (!raw) return null;
    const s = String(raw).trim().toUpperCase();
    let prefix = '';
    let digits = '';

    if (/^(SH|SZ|BJ)\d{6}/.test(s)) {
      prefix = s.slice(0, 2);
      digits = s.slice(2, 8);
    } else if (/^\d{6}$/.test(s)) {
      digits = s;
    } else if (s.includes('.')) {
      const [a, b] = s.split('.');
      if (/^\d{6}$/.test(a)) {
        digits = a;
        if (b === 'SH' || b === 'SS') prefix = 'SH';
        else if (b === 'SZ') prefix = 'SZ';
        else if (b === 'BJ') prefix = 'BJ';
      } else if (/^\d{6}$/.test(b)) {
        digits = b;
        if (a === '1') prefix = 'SH';
        else if (a === '0') prefix = 'SZ';
      }
    }

    if (!digits || digits.length !== 6 || digits.startsWith('399')) return null;

    if (!prefix) {
      if (/^(60|68|90)/.test(digits)) prefix = 'SH';
      else if (/^(00|30|20)/.test(digits)) prefix = 'SZ';
      else if (/^(43|83|87|88|92)/.test(digits)) prefix = 'BJ';
      else return null;
    }
    return `${prefix}${digits}`;
  }

  function toFloat(val) {
    if (val === null || val === undefined || val === '' || val === '-') return null;
    const num = Number(String(val).replace(/%|,/g, '').trim());
    return Number.isFinite(num) ? Math.round(num * 100) / 100 : null;
  }

  function toInt(val) {
    const f = toFloat(val);
    return f !== null ? Math.round(f) : null;
  }

  function median(arr) {
    if (!arr.length) return null;
    const sorted = [...arr].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const val = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    return Math.round(val * 100) / 100;
  }

  function pstdev(arr) {
    if (arr.length < 2) return 0;
    const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
    const variance = arr.reduce((sum, x) => sum + (x - mean) ** 2, 0) / arr.length;
    return Math.sqrt(variance);
  }

  function rankPositionScore(rank) {
    return 1.0 / (1.0 + Math.max(0, rank - 1) / 25.0);
  }

  async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 10000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        mode: 'cors',
        cache: 'no-store',
        ...options,
        signal: controller.signal,
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return await resp.json();
    } finally {
      clearTimeout(timer);
    }
  }

  /* ------------------------------------------------------------------------
     批量实时行情补全（东财 JSONP 优先 + 腾讯行情脚本自动兜底）
     ------------------------------------------------------------------------ */
  function fetchJsonp(url, callbackParam = 'cb', timeoutMs = 6000) {
    return new Promise((resolve, reject) => {
      const cbName = `__hot_jsonp_${Date.now()}_${++jsonpSeq}`;
      const sep = url.includes('?') ? '&' : '?';
      const script = document.createElement('script');
      script.async = true;
      script.referrerPolicy = 'no-referrer';
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        try {
          delete global[cbName];
        } catch {
          global[cbName] = undefined;
        }
        if (script.parentNode) script.parentNode.removeChild(script);
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('JSONP timeout'));
      }, timeoutMs);

      global[cbName] = (payload) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(payload);
      };

      script.onerror = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('JSONP script error'));
      };

      script.src = `${url}${sep}${callbackParam}=${cbName}&_=${Date.now()}`;
      document.head.appendChild(script);
    });
  }

  function fetchTencentQuotesChunk(codes, timeoutMs = 6000) {
    return new Promise((resolve) => {
      if (!codes.length) {
        resolve({});
        return;
      }
      const query = codes.map((c) => c.toLowerCase()).join(',');
      const script = document.createElement('script');
      script.async = true;
      script.charset = 'gbk';
      script.referrerPolicy = 'no-referrer';
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        if (script.parentNode) script.parentNode.removeChild(script);
      };

      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const out = {};
        for (const code of codes) {
          const varName = `v_${code.toLowerCase()}`;
          const raw = global[varName];
          if (typeof raw === 'string' && raw.includes('~')) {
            const parts = raw.split('~');
            const name = (parts[1] || '').trim();
            const pct = toFloat(parts[32]);
            if (name || pct !== null) {
              out[code] = { name, pct };
            }
          }
          try {
            delete global[varName];
          } catch {
            // ignore
          }
        }
        resolve(out);
      };

      const timer = setTimeout(finish, timeoutMs);
      script.onload = finish;
      script.onerror = finish;
      script.src = `https://qt.gtimg.cn/q=${encodeURIComponent(query)}&_=${Date.now()}`;
      document.head.appendChild(script);
    });
  }

  async function fetchEastmoneyQuotesChunk(codes) {
    const secids = codes
      .map((code) => {
        if (code.startsWith('SH')) return `1.${code.slice(2)}`;
        if (code.startsWith('SZ') || code.startsWith('BJ')) return `0.${code.slice(2)}`;
        return null;
      })
      .filter(Boolean);
    if (!secids.length) return {};

    const url =
      `https://push2.eastmoney.com/api/qt/ulist.np/get` +
      `?fltt=2&invt=2&fields=f2,f3,f12,f13,f14&ut=${EASTMONEY_UT}&secids=${secids.join(',')}`;
    const payload = await fetchJsonp(url, 'cb', 5000);
    const diff = payload?.data?.diff || [];
    const out = {};
    for (const row of diff) {
      const rawCode = String(row.f12 || '');
      const prefix =
        row.f13 === 1
          ? 'SH'
          : /^(43|83|87|88|92)/.test(rawCode)
            ? 'BJ'
            : 'SZ';
      const norm = normalizeACode(`${prefix}${rawCode}`);
      if (!norm) continue;
      out[norm] = {
        name: String(row.f14 || '').trim(),
        pct: toFloat(row.f3),
      };
    }
    return out;
  }

  async function fetchBatchQuotes(codes) {
    const unique = Array.from(new Set(codes.filter(Boolean)));
    if (!unique.length) return {};

    const result = {};
    const chunkSize = 55;
    const chunks = [];
    for (let i = 0; i < unique.length; i += chunkSize) {
      chunks.push(unique.slice(i, i + chunkSize));
    }

    // 优先使用腾讯行情脚本（HTTPS 毫秒级响应、极少断连）；缺失标的再用东财 JSONP 补全
    const tencentChunks = await Promise.all(chunks.map((ch) => fetchTencentQuotesChunk(ch)));
    for (const map of tencentChunks) {
      Object.assign(result, map);
    }

    const missing = unique.filter((c) => !result[c] || result[c].pct === null);
    if (missing.length > 0) {
      const emChunks = [];
      for (let i = 0; i < missing.length; i += chunkSize) {
        emChunks.push(missing.slice(i, i + chunkSize));
      }
      const emResults = await Promise.all(
        emChunks.map((ch) => fetchEastmoneyQuotesChunk(ch).catch(() => ({})))
      );
      for (const map of emResults) {
        for (const [k, v] of Object.entries(map)) {
          if (!result[k] || result[k].pct === null) {
            result[k] = v;
          }
        }
      }
    }
    return result;
  }

  /* ------------------------------------------------------------------------
     各数据源直连采集器
     ------------------------------------------------------------------------ */
  async function fetchThsStocks(period) {
    const url =
      `https://dq.10jqka.com.cn/fuyao/hot_list_data/out/hot_list/v1/stock` +
      `?stock_type=a&type=${encodeURIComponent(period)}&list_type=normal`;
    const payload = await fetchJsonWithTimeout(url);
    const rawList = payload?.data?.stock_list || [];
    const items = [];

    rawList.forEach((row, idx) => {
      const code = normalizeACode(row.code || '');
      if (!code) return;
      const name = String(row.name || '').trim();
      const rank = toInt(row.order) || idx + 1;
      let pct = toFloat(row.rise_and_fall);
      if (pct === null) pct = toFloat(row.changePercent);
      if (pct === null) pct = toFloat(row.rate);

      let heat = row.rise_and_fall !== undefined && row.rise_and_fall !== null ? toInt(row.rate) : toInt(row.heat);
      if (heat === null) heat = toInt(row.hot_value) ?? toInt(row.heat);

      const tagObj = row.tag && typeof row.tag === 'object' ? row.tag : {};
      const concepts = [];
      const rawConcepts = tagObj.concept_tag || tagObj.concept || [];
      if (Array.isArray(rawConcepts)) {
        for (const c of rawConcepts) {
          const s = String(c).trim();
          if (s && !concepts.includes(s)) concepts.push(s);
        }
      }

      const tags = [];
      for (const k of ['popularity_tag', 'continuous_tag', 'limit_tag']) {
        const v = tagObj[k];
        if (typeof v === 'string' && v.trim()) tags.push(v.trim());
        else if (Array.isArray(v)) {
          v.forEach((x) => {
            const s = String(x).trim();
            if (s) tags.push(s);
          });
        }
      }

      let topic = '';
      if (row.topic && typeof row.topic === 'object') {
        topic = String(row.topic.title || '').trim();
      } else if (typeof row.analyse_title === 'string') {
        topic = row.analyse_title.trim();
      }

      items.push({ rank, code, name, pct, heat, tags, concepts, topic });
    });

    items.sort((a, b) => a.rank - b.rank);
    return items.slice(0, 100);
  }

  async function fetchThsConcepts() {
    const url = 'https://dq.10jqka.com.cn/fuyao/hot_list_data/out/hot_list/v1/plate?type=concept';
    const payload = await fetchJsonWithTimeout(url);
    const rawList = payload?.data?.plate_list || [];
    const concepts = [];

    rawList.forEach((row, idx) => {
      const name = String(row.name || '').trim();
      if (!name) return;
      const rank = toInt(row.order) || idx + 1;
      let pct = toFloat(row.rise_and_fall);
      if (pct === null) pct = toFloat(row.rate);
      const heat = row.rise_and_fall !== undefined && row.rise_and_fall !== null ? toInt(row.rate) : toInt(row.heat);
      const tagObj = row.tag && typeof row.tag === 'object' ? row.tag : {};
      const heatTag =
        String(tagObj.continuous_tag || '').trim() ||
        String(tagObj.popularity_tag || '').trim() ||
        String(row.hot_tag || '').trim();

      concepts.push({
        rank,
        code: String(row.code || '').trim(),
        name,
        pct,
        heat,
        heat_tag: heatTag,
      });
    });

    concepts.sort((a, b) => a.rank - b.rank);
    const top20 = concepts.slice(0, 20);
    const byPct = top20.filter((c) => c.pct !== null).sort((a, b) => b.pct - a.pct);
    const pctRankMap = new Map(byPct.map((c, i) => [c.name, i + 1]));
    top20.forEach((c) => {
      c.pct_rank = pctRankMap.get(c.name) ?? null;
    });
    return top20;
  }

  async function fetchEastmoneyRankRaw() {
    const url = 'https://emappdata.eastmoney.com/stockrank/getAllCurrentList';
    const payload = await fetchJsonWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        appId: 'appId01',
        globalId: '786e4c21-70dc-435a-93bb-38',
        marketType: '',
        pageNo: 1,
        pageSize: 100,
      }),
    });
    const rawList = payload?.data || [];
    const ranked = [];
    rawList.forEach((row, idx) => {
      const code = normalizeACode(row.sc || '');
      if (!code) return;
      const rank = toInt(row.rk) || idx + 1;
      const diffRank = toInt(row.hisRcDiff);
      ranked.push({ rank, code, diffRank });
    });
    ranked.sort((a, b) => a.rank - b.rank);
    return ranked.slice(0, 100);
  }

  function rebuildSourceFromSnapshot(snapshot, sid) {
    if (!snapshot) return [];
    const byCode = new Map((snapshot.stocks || []).map((s) => [s.code, s]));
    return (snapshot.lists?.[sid] || []).map((entry) => {
      const st = byCode.get(entry.code) || {};
      const srcDetail = st.sources?.[sid] || {};
      return {
        rank: entry.rank,
        code: entry.code,
        name: st.name || entry.code,
        pct: entry.pct,
        heat: entry.heat,
        tags: srcDetail.tags || [],
        concepts: st.concepts || [],
        topic: st.topic || '',
      };
    });
  }

  /* ------------------------------------------------------------------------
     融合计算（与 fetch_hots.py 口径 100% 一致）
     ------------------------------------------------------------------------ */
  function mergeAndScore(sourceLists, concepts, sourceStatus) {
    const pool = new Map();

    for (const src of SOURCES) {
      const sid = src.id;
      for (const item of sourceLists[sid] || []) {
        const code = item.code;
        if (!pool.has(code)) {
          pool.set(code, {
            code,
            name: item.name || code,
            concepts: [],
            tags: [],
            topic: '',
            sources: {},
          });
        }
        const rec = pool.get(code);
        if (item.name && (!rec.name || rec.name === code)) {
          rec.name = item.name;
        }
        for (const c of item.concepts || []) {
          if (!rec.concepts.includes(c)) rec.concepts.push(c);
        }
        for (const t of item.tags || []) {
          if (!rec.tags.includes(t)) rec.tags.push(t);
        }
        if (item.topic && !rec.topic) {
          rec.topic = item.topic;
        }
        rec.sources[sid] = {
          rank: item.rank,
          pct: item.pct,
          heat: item.heat,
          tags: item.tags || [],
        };
      }
    }

    const stocks = [];
    let maxRawHeat = 0;

    for (const rec of pool.values()) {
      const entries = Object.entries(rec.sources);
      const ranks = entries.map(([, v]) => v.rank).filter((r) => r !== null && r !== undefined);
      const pcts = entries.map(([, v]) => v.pct).filter((p) => p !== null && p !== undefined);

      const listCount = ranks.length;
      const bestRank = listCount ? Math.min(...ranks) : 999;
      const avgRank = listCount ? Math.round((ranks.reduce((a, b) => a + b, 0) / listCount) * 10) / 10 : 999;

      let rawHeat = 0;
      for (const [sid, sdata] of entries) {
        if (sdata.rank !== null && sdata.rank !== undefined) {
          rawHeat += (WEIGHTS[sid] || 0) * rankPositionScore(sdata.rank);
        }
      }
      if (rawHeat > maxRawHeat) maxRawHeat = rawHeat;

      const consensus = listCount >= 2 ? Math.round(100 / (1 + pstdev(ranks) / 7)) : null;
      const pctMedian = median(pcts);
      const pctMin = pcts.length ? Math.min(...pcts) : null;
      const pctMax = pcts.length ? Math.max(...pcts) : null;

      stocks.push({
        code: rec.code,
        name: rec.name,
        _rawHeat: rawHeat,
        heat_score: 0,
        list_count: listCount,
        best_rank: bestRank,
        avg_rank: avgRank,
        consensus,
        pct: pctMedian,
        pct_min: pctMin,
        pct_max: pctMax,
        is_limit_up: pcts.some((p) => p >= 9.8),
        is_limit_down: pcts.some((p) => p <= -9.8),
        concepts: rec.concepts.slice(0, 6),
        tags: rec.tags.slice(0, 4),
        topic: rec.topic,
        sources: rec.sources,
      });
    }

    for (const st of stocks) {
      st.heat_score = maxRawHeat > 0 ? Math.round((st._rawHeat / maxRawHeat) * 1000) / 10 : 0;
      delete st._rawHeat;
    }

    stocks.sort(
      (a, b) =>
        b.heat_score - a.heat_score ||
        b.list_count - a.list_count ||
        a.best_rank - b.best_rank ||
        a.code.localeCompare(b.code)
    );

    const total = stocks.length;
    const limitUp = stocks.filter((s) => s.is_limit_up).length;
    const limitDown = stocks.filter((s) => s.is_limit_down).length;
    const up = stocks.filter((s) => s.pct !== null && s.pct > 0).length;
    const down = stocks.filter((s) => s.pct !== null && s.pct < 0).length;
    const flat = stocks.filter((s) => s.pct === null || s.pct === 0).length;
    const validPcts = stocks.map((s) => s.pct).filter((p) => p !== null);
    const avgPct = validPcts.length
      ? Math.round((validPcts.reduce((a, b) => a + b, 0) / validPcts.length) * 100) / 100
      : 0;
    const allLists = stocks.filter((s) => s.list_count === SOURCES.length).length;
    const resonance = stocks.filter((s) => s.list_count >= 3).length;

    const bjNow = getBeijingDate();
    const day = bjNow.getDay(); // 0=Sun, 6=Sat
    const nowStr = formatBjDateTime(bjNow);

    const notes = [];
    if (day === 6) notes.push('周六休市');
    else if (day === 0) notes.push('周日休市');

    const liveDirect = ['ths_1h', 'ths_24h', 'em'].filter((id) => sourceStatus[id]?.live);
    if (liveDirect.length === 3) {
      notes.push('同花顺/东财浏览器直连实时刷新');
    } else if (liveDirect.length > 0) {
      const names = liveDirect.map((id) => SOURCES.find((s) => s.id === id)?.short).join('/');
      notes.push(`${names} 浏览器直连刷新`);
    }

    const xqMeta = sourceStatus.xq;
    if (xqMeta && xqMeta.count > 0) {
      const xqTime = xqMeta.updated_at ? xqMeta.updated_at.slice(5) : '最新';
      notes.push(`雪球沿用 ${xqTime} 快照`);
    }

    const perList = {};
    for (const src of SOURCES) {
      const sid = src.id;
      perList[sid] = (sourceLists[sid] || []).map((item) => ({
        rank: item.rank,
        code: item.code,
        pct: item.pct,
        heat: item.heat,
      }));
    }

    return {
      meta: {
        generated_at: nowStr,
        generated_ts: Math.floor(Date.now() / 1000),
        note: notes.join(' · '),
        mode: liveDirect.length > 0 ? 'browser-live' : 'snapshot',
        source_count: SOURCES.filter((s) => (sourceLists[s.id] || []).length > 0).length,
        stock_count: total,
        sources: SOURCES.map((s) => ({
          ...s,
          count: (sourceLists[s.id] || []).length,
          live: Boolean(sourceStatus[s.id]?.live),
          updated_at: sourceStatus[s.id]?.updated_at || '',
        })),
      },
      kpi: {
        total,
        limit_up: limitUp,
        limit_down: limitDown,
        up,
        down,
        flat,
        avg_pct: avgPct,
        all_lists: allLists,
        resonance,
      },
      stocks,
      concepts,
      lists: perList,
    };
  }

  /* ------------------------------------------------------------------------
     主入口：并行直连 3 源 + 概念 + 批量实时行情，并自动融合雪球快照
     ------------------------------------------------------------------------ */
  async function fetchLiveMerged(snapshot) {
    const nowStr = formatBjDateTime(getBeijingDate());
    const [ths1hRes, ths24hRes, emRawRes, conceptsRes] = await Promise.allSettled([
      fetchThsStocks('hour'),
      fetchThsStocks('day'),
      fetchEastmoneyRankRaw(),
      fetchThsConcepts(),
    ]);

    const sourceLists = {};
    const sourceStatus = {};
    let directSuccessCount = 0;

    // 1. 同花顺 1h
    if (ths1hRes.status === 'fulfilled' && ths1hRes.value.length > 0) {
      sourceLists.ths_1h = ths1hRes.value;
      sourceStatus.ths_1h = { live: true, count: ths1hRes.value.length, updated_at: nowStr };
      directSuccessCount += 1;
    } else {
      const cached = rebuildSourceFromSnapshot(snapshot, 'ths_1h');
      const prevMeta = snapshot?.meta?.sources?.find((x) => x.id === 'ths_1h');
      sourceLists.ths_1h = cached;
      sourceStatus.ths_1h = { live: false, count: cached.length, updated_at: prevMeta?.updated_at || snapshot?.meta?.generated_at || '' };
    }

    // 2. 同花顺 24h
    if (ths24hRes.status === 'fulfilled' && ths24hRes.value.length > 0) {
      sourceLists.ths_24h = ths24hRes.value;
      sourceStatus.ths_24h = { live: true, count: ths24hRes.value.length, updated_at: nowStr };
      directSuccessCount += 1;
    } else {
      const cached = rebuildSourceFromSnapshot(snapshot, 'ths_24h');
      const prevMeta = snapshot?.meta?.sources?.find((x) => x.id === 'ths_24h');
      sourceLists.ths_24h = cached;
      sourceStatus.ths_24h = { live: false, count: cached.length, updated_at: prevMeta?.updated_at || snapshot?.meta?.generated_at || '' };
    }

    // 3. 准备雪球快照（用于融合，同时可顺带刷新其涨跌幅）
    const xqCached = rebuildSourceFromSnapshot(snapshot, 'xq');
    const prevXqMeta = snapshot?.meta?.sources?.find((x) => x.id === 'xq');
    const xqUpdatedAt = prevXqMeta?.updated_at || snapshot?.meta?.generated_at || '';

    // 4. 东方财富人气榜 + 批量行情补全（顺便刷新雪球标的实时涨跌幅）
    const emRaw = emRawRes.status === 'fulfilled' && emRawRes.value.length > 0 ? emRawRes.value : null;
    if (emRaw) {
      directSuccessCount += 1;
      const quoteCodes = [
        ...emRaw.map((x) => x.code),
        ...xqCached.map((x) => x.code),
      ];
      const quotes = await fetchBatchQuotes(quoteCodes);

      // 补全同花顺里已有名称，避免极个别未返回行情的标的只显示代码
      const thsNameMap = new Map();
      for (const item of [...(sourceLists.ths_24h || []), ...(sourceLists.ths_1h || [])]) {
        if (item.name) thsNameMap.set(item.code, item.name);
      }

      sourceLists.em = emRaw.map((entry) => {
        const q = quotes[entry.code] || {};
        const tags = [];
        if (entry.diffRank !== null && entry.diffRank !== 0) {
          tags.push(`排名${entry.diffRank > 0 ? '↑' : '↓'}${Math.abs(entry.diffRank)}`);
        }
        return {
          rank: entry.rank,
          code: entry.code,
          name: q.name || thsNameMap.get(entry.code) || entry.code,
          pct: q.pct ?? null,
          heat: null,
          tags,
          concepts: [],
          topic: '',
        };
      });
      sourceStatus.em = { live: true, count: sourceLists.em.length, updated_at: nowStr };

      // 顺带把雪球快照标的的涨跌幅也刷新到实时值
      for (const item of xqCached) {
        const q = quotes[item.code];
        if (q && q.pct !== null && q.pct !== undefined) {
          item.pct = q.pct;
        }
      }
    } else {
      const cached = rebuildSourceFromSnapshot(snapshot, 'em');
      const prevMeta = snapshot?.meta?.sources?.find((x) => x.id === 'em');
      sourceLists.em = cached;
      sourceStatus.em = { live: false, count: cached.length, updated_at: prevMeta?.updated_at || snapshot?.meta?.generated_at || '' };
    }

    sourceLists.xq = xqCached;
    sourceStatus.xq = { live: false, count: xqCached.length, updated_at: xqUpdatedAt };

    // 5. 同花顺热门概念 Top 20
    let concepts = snapshot?.concepts || [];
    if (conceptsRes.status === 'fulfilled' && conceptsRes.value.length > 0) {
      concepts = conceptsRes.value;
    }

    // 如果浏览器直连 3 源全部失败，直接返回原快照
    if (directSuccessCount === 0) {
      return null;
    }

    return mergeAndScore(sourceLists, concepts, sourceStatus);
  }

  global.HotRanksLiveFetcher = {
    fetchLiveMerged,
  };
})(window);
