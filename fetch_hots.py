#!/usr/bin/env python3
"""
A股人气榜多源采集与融合脚本 (fetch_hots.py)
数据源：
  1. 同花顺人气·1小时 (100只)
  2. 同花顺人气·24小时 (100只)
  3. 东方财富人气榜 (100只 + 实时行情)
  4. 雪球热股榜 (免登录8只 / 配置 XUEQIU_COOKIE 可拉取更多)
  5. 同花顺热门概念板块 (20个)

运行方式：
  python3 fetch_hots.py
  python3 fetch_hots.py --out data.json --fallback-js data-fallback.js

特点：
  - 仅依赖 Python 3 标准库，无需 pip install，适合本地 Cron 或 GitHub Actions 直接运行。
  - 若某个源站临时抓取失败，自动沿用上次 data.json 中该源的快照，并在 meta.note 中标注。
"""

from __future__ import annotations

import argparse
import gzip
import http.cookiejar
import json
import math
import os
import statistics
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone, timedelta
from pathlib import Path
from typing import Any

BEIJING_TZ = timezone(timedelta(hours=8))

DEFAULT_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/131.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Accept-Encoding": "gzip",
}

SOURCES = [
    {"id": "ths_1h", "name": "同花顺人气·1小时", "short": "同花顺1h", "platform": "同花顺", "weight": 0.10},
    {"id": "ths_24h", "name": "同花顺人气·24小时", "short": "同花顺24h", "platform": "同花顺", "weight": 0.40},
    {"id": "em", "name": "东方财富人气榜", "short": "东财人气", "platform": "东方财富", "weight": 0.40},
    {"id": "xq", "name": "雪球热股榜", "short": "雪球热股", "platform": "雪球", "weight": 0.10},
]

WEIGHTS = {s["id"]: s["weight"] for s in SOURCES}


def now_bj() -> datetime:
    return datetime.now(BEIJING_TZ)


def http_request(
    url: str,
    *,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    json_body: dict[str, Any] | None = None,
    opener: urllib.request.OpenerDirector | None = None,
    timeout: int = 15,
    retries: int = 2,
) -> bytes:
    req_headers = dict(DEFAULT_HEADERS)
    if headers:
        req_headers.update(headers)
    data = None
    if json_body is not None:
        data = json.dumps(json_body).encode("utf-8")
        req_headers["Content-Type"] = "application/json; charset=utf-8"

    last_err: Exception | None = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
            if opener is not None:
                resp = opener.open(req, timeout=timeout)
            else:
                resp = urllib.request.urlopen(req, timeout=timeout)
            with resp:
                raw = resp.read()
                if resp.headers.get("Content-Encoding", "").lower() == "gzip":
                    raw = gzip.decompress(raw)
                return raw
        except Exception as exc:
            last_err = exc
            if attempt < retries:
                time.sleep(1.0 + attempt * 0.8)
    raise RuntimeError(f"HTTP {method} {url} failed: {last_err}")


def http_json(
    url: str,
    *,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    json_body: dict[str, Any] | None = None,
    opener: urllib.request.OpenerDirector | None = None,
    timeout: int = 15,
) -> Any:
    raw = http_request(
        url,
        method=method,
        headers=headers,
        json_body=json_body,
        opener=opener,
        timeout=timeout,
    )
    return json.loads(raw.decode("utf-8", errors="replace"))


def normalize_a_code(raw: str) -> str | None:
    """将各种股票代码标准化为 SH/SZ/BJ + 6位数字；非A股返回 None。"""
    if not raw:
        return None
    s = str(raw).strip().upper()
    prefix = ""
    digits = ""
    if s.startswith(("SH", "SZ", "BJ")) and len(s) >= 8 and s[2:8].isdigit():
        prefix, digits = s[:2], s[2:8]
    elif "." in s:
        parts = s.split(".")
        if len(parts) == 2 and parts[0].isdigit() and len(parts[0]) == 6:
            digits = parts[0]
            suf = parts[1]
            if suf in ("SH", "SS"):
                prefix = "SH"
            elif suf == "SZ":
                prefix = "SZ"
            elif suf == "BJ":
                prefix = "BJ"
        elif len(parts) == 2 and parts[1].isdigit() and len(parts[1]) == 6:
            digits = parts[1]
            if parts[0] == "1":
                prefix = "SH"
            elif parts[0] == "0":
                prefix = "SZ"
    elif s.isdigit() and len(s) == 6:
        digits = s

    if not digits or len(digits) != 6:
        return None

    # 排除明显指数代码（如 000001 上证指数通常不会出现在个股榜，但 399xxx 为深证指数）
    if digits.startswith("399"):
        return None

    if not prefix:
        if digits.startswith(("60", "68", "90")):
            prefix = "SH"
        elif digits.startswith(("00", "30", "20")):
            prefix = "SZ"
        elif digits.startswith(("43", "83", "87", "88", "92")):
            prefix = "BJ"
        else:
            return None

    return f"{prefix}{digits}"


def to_float(val: Any) -> float | None:
    if val is None or val == "" or val == "-":
        return None
    try:
        if isinstance(val, str):
            val = val.replace("%", "").replace(",", "").strip()
        num = float(val)
        if math.isnan(num) or math.isinf(num):
            return None
        return round(num, 2)
    except (ValueError, TypeError):
        return None


def to_int(val: Any) -> int | None:
    f = to_float(val)
    return int(round(f)) if f is not None else None


# ---------------------------------------------------------------------------
# 数据源 1 & 2：同花顺人气榜 (1小时 / 24小时)
# ---------------------------------------------------------------------------
def fetch_ths_stocks(period: str) -> list[dict[str, Any]]:
    """period: 'hour' (1小时) 或 'day' (24小时)"""
    url = (
        "https://dq.10jqka.com.cn/fuyao/hot_list_data/out/hot_list/v1/stock"
        f"?stock_type=a&type={urllib.parse.quote(period)}&list_type=normal"
    )
    payload = http_json(
        url,
        headers={"Referer": "https://eq.10jqka.com.cn/"},
    )
    raw_list = (payload.get("data") or {}).get("stock_list") or []
    items: list[dict[str, Any]] = []
    for idx, row in enumerate(raw_list, start=1):
        code = normalize_a_code(row.get("code") or "")
        if not code:
            continue
        name = str(row.get("name") or "").strip()
        rank = to_int(row.get("order")) or idx
        pct = to_float(row.get("rise_and_fall"))
        if pct is None:
            pct = to_float(row.get("changePercent"))
        if pct is None:
            pct = to_float(row.get("rate"))

        heat = to_int(row.get("rate")) if row.get("rise_and_fall") is not None else to_int(row.get("heat"))
        if heat is None:
            heat = to_int(row.get("hot_value")) or to_int(row.get("heat"))

        tag_obj = row.get("tag") if isinstance(row.get("tag"), dict) else {}
        concepts: list[str] = []
        raw_concepts = tag_obj.get("concept_tag") or tag_obj.get("concept") or []
        if isinstance(raw_concepts, list):
            for c in raw_concepts:
                c_str = str(c).strip()
                if c_str and c_str not in concepts:
                    concepts.append(c_str)

        streak_tags: list[str] = []
        for k in ("popularity_tag", "continuous_tag", "limit_tag"):
            v = tag_obj.get(k)
            if isinstance(v, str) and v.strip():
                streak_tags.append(v.strip())
            elif isinstance(v, list):
                for x in v:
                    if str(x).strip():
                        streak_tags.append(str(x).strip())

        # 同花顺 topic / analyse 简评（若有）
        topic = ""
        if isinstance(row.get("topic"), dict):
            topic = str(row["topic"].get("title") or "").strip()
        elif isinstance(row.get("analyse_title"), str):
            topic = row["analyse_title"].strip()

        items.append({
            "rank": rank,
            "code": code,
            "name": name,
            "pct": pct,
            "heat": heat,
            "tags": streak_tags,
            "concepts": concepts,
            "topic": topic,
        })
    items.sort(key=lambda x: x["rank"])
    return items[:100]


# ---------------------------------------------------------------------------
# 数据源 3：东方财富人气榜 (100只 + 批量行情)
# ---------------------------------------------------------------------------
def fetch_eastmoney_quotes(codes: list[str]) -> dict[str, dict[str, Any]]:
    """批量通过东方财富 push2 接口补全名称、现价、涨跌幅。"""
    secids: list[str] = []
    for code in codes:
        if code.startswith("SH"):
            secids.append(f"1.{code[2:]}")
        elif code.startswith(("SZ", "BJ")):
            secids.append(f"0.{code[2:]}")
    if not secids:
        return {}

    quotes: dict[str, dict[str, Any]] = {}
    batch_size = 50
    for start in range(0, len(secids), batch_size):
        chunk = secids[start : start + batch_size]
        params = urllib.parse.urlencode({
            "secids": ",".join(chunk),
            "fields": "f2,f3,f12,f13,f14",
            "fltt": "2",
        })
        url = f"https://push2.eastmoney.com/api/qt/ulist.np/get?{params}"
        try:
            payload = http_json(url, headers={"Referer": "https://quote.eastmoney.com/"})
            diff = (payload.get("data") or {}).get("diff") or []
            for row in diff:
                raw_code = str(row.get("f12") or "")
                mkt = row.get("f13")
                prefix = "SH" if mkt == 1 else ("BJ" if raw_code.startswith(("43", "83", "87", "88", "92")) else "SZ")
                norm = normalize_a_code(f"{prefix}{raw_code}")
                if not norm:
                    continue
                quotes[norm] = {
                    "name": str(row.get("f14") or "").strip(),
                    "price": to_float(row.get("f2")),
                    "pct": to_float(row.get("f3")),
                }
        except Exception as exc:
            print(f"[WARN] Eastmoney batch quote chunk failed: {exc}", file=sys.stderr)
    return quotes


def fetch_eastmoney_stocks() -> list[dict[str, Any]]:
    url = "https://emappdata.eastmoney.com/stockrank/getAllCurrentList"
    payload = http_json(
        url,
        method="POST",
        headers={
            "Referer": "https://vipmoney.eastmoney.com/",
            "Origin": "https://vipmoney.eastmoney.com",
        },
        json_body={
            "appId": "appId01",
            "globalId": "786e4c21-70dc-435a-93bb-38",
            "marketType": "",
            "pageNo": 1,
            "pageSize": 100,
        },
    )
    raw_list = payload.get("data") or []
    ranked: list[tuple[int, str, int | None]] = []
    for idx, row in enumerate(raw_list, start=1):
        code = normalize_a_code(row.get("sc") or "")
        if not code:
            continue
        rank = to_int(row.get("rk")) or idx
        # hisRcDiff 等变化字段如存在可记录
        diff_rank = to_int(row.get("hisRcDiff"))
        ranked.append((rank, code, diff_rank))

    quotes = fetch_eastmoney_quotes([c for _, c, _ in ranked])
    items: list[dict[str, Any]] = []
    for rank, code, diff_rank in ranked:
        q = quotes.get(code, {})
        tags = []
        if diff_rank is not None and diff_rank != 0:
            tags.append(f"排名{'↑' if diff_rank > 0 else '↓'}{abs(diff_rank)}")
        items.append({
            "rank": rank,
            "code": code,
            "name": q.get("name") or "",
            "pct": q.get("pct"),
            "heat": None,
            "tags": tags,
            "concepts": [],
            "topic": "",
        })
    items.sort(key=lambda x: x["rank"])
    return items[:100]


# ---------------------------------------------------------------------------
# 数据源 4：雪球热股榜 (默认免登录 8 只；支持 XUEQIU_COOKIE 环境变量扩展)
# ---------------------------------------------------------------------------
def fetch_xueqiu_stocks() -> list[dict[str, Any]]:
    cj = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
    custom_cookie = os.environ.get("XUEQIU_COOKIE", "").strip()

    extra_headers = {"Referer": "https://xueqiu.com/"}
    if custom_cookie:
        extra_headers["Cookie"] = custom_cookie
    else:
        # 先访问雪球首页获取游客 xq_a_token
        try:
            http_request("https://xueqiu.com/", headers={"Referer": "https://xueqiu.com/"}, opener=opener, timeout=12)
        except Exception as exc:
            print(f"[WARN] Xueqiu cookie warmup failed: {exc}", file=sys.stderr)

    # type=12 为沪深 A 股热门，size 设 100（免登录时雪球自动截断返回前 8 只）
    url = "https://stock.xueqiu.com/v5/stock/hot_stock/list.json?size=100&_type=12&type=12"
    payload = http_json(url, headers=extra_headers, opener=opener, timeout=15)
    raw_list = (payload.get("data") or {}).get("items") or []

    items: list[dict[str, Any]] = []
    for idx, row in enumerate(raw_list, start=1):
        code = normalize_a_code(row.get("code") or row.get("symbol") or "")
        if not code:
            continue
        name = str(row.get("name") or "").strip()
        pct = to_float(row.get("percent"))
        if pct is None:
            pct = to_float(row.get("chg"))
        heat = to_int(row.get("value"))
        if heat is None:
            heat = to_int(row.get("increment"))
        tag_str = str(row.get("tag") or "").strip()
        tags = [tag_str] if tag_str else []
        items.append({
            "rank": idx,
            "code": code,
            "name": name,
            "pct": pct,
            "heat": heat,
            "tags": tags,
            "concepts": [],
            "topic": "",
        })
    return items


# ---------------------------------------------------------------------------
# 数据源 5：同花顺热门概念板块 (Top 20)
# ---------------------------------------------------------------------------
def fetch_ths_concepts() -> list[dict[str, Any]]:
    url = "https://dq.10jqka.com.cn/fuyao/hot_list_data/out/hot_list/v1/plate?type=concept"
    payload = http_json(url, headers={"Referer": "https://eq.10jqka.com.cn/"})
    raw_list = (payload.get("data") or {}).get("plate_list") or []
    concepts: list[dict[str, Any]] = []
    for idx, row in enumerate(raw_list, start=1):
        name = str(row.get("name") or "").strip()
        if not name:
            continue
        rank = to_int(row.get("order")) or idx
        pct = to_float(row.get("rise_and_fall"))
        if pct is None:
            pct = to_float(row.get("rate"))
        heat = to_int(row.get("rate")) if row.get("rise_and_fall") is not None else to_int(row.get("heat"))
        tag_obj = row.get("tag") if isinstance(row.get("tag"), dict) else {}
        heat_tag = (
            str(tag_obj.get("continuous_tag") or "").strip()
            or str(tag_obj.get("popularity_tag") or "").strip()
            or str(row.get("hot_tag") or "").strip()
        )
        concepts.append({
            "rank": rank,
            "code": str(row.get("code") or "").strip(),
            "name": name,
            "pct": pct,
            "heat": heat,
            "heat_tag": heat_tag,
        })

    concepts.sort(key=lambda x: x["rank"])
    concepts = concepts[:20]

    # 计算涨幅排名（涨幅第 1..N）
    valid_pct = sorted(
        [c for c in concepts if c["pct"] is not None],
        key=lambda x: x["pct"],
        reverse=True,
    )
    pct_rank_map = {c["name"]: i + 1 for i, c in enumerate(valid_pct)}
    for c in concepts:
        c["pct_rank"] = pct_rank_map.get(c["name"])
    return concepts


# ---------------------------------------------------------------------------
# 多源融合计算
# ---------------------------------------------------------------------------
def rank_position_score(rank: int) -> float:
    """名次位置系数：第 1 名为 1.0，平滑衰减，高排名区分度高。"""
    return 1.0 / (1.0 + max(0, rank - 1) / 25.0)


def merge_and_score(
    source_lists: dict[str, list[dict[str, Any]]],
    concepts: list[dict[str, Any]],
    source_status: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    pool: dict[str, dict[str, Any]] = {}

    for src in SOURCES:
        sid = src["id"]
        for item in source_lists.get(sid, []):
            code = item["code"]
            if code not in pool:
                pool[code] = {
                    "code": code,
                    "name": item["name"] or code,
                    "concepts": [],
                    "tags": [],
                    "topic": "",
                    "sources": {},
                }
            rec = pool[code]
            if item["name"] and (rec["name"] == code or len(rec["name"]) == 0):
                rec["name"] = item["name"]
            for c in item.get("concepts") or []:
                if c not in rec["concepts"]:
                    rec["concepts"].append(c)
            for t in item.get("tags") or []:
                if t not in rec["tags"]:
                    rec["tags"].append(t)
            if item.get("topic") and not rec["topic"]:
                rec["topic"] = item["topic"]

            rec["sources"][sid] = {
                "rank": item["rank"],
                "pct": item["pct"],
                "heat": item["heat"],
                "tags": item.get("tags") or [],
            }

    # 若东财或雪球缺失名称，做一次东财行情兜底补全
    missing_name_codes = [c for c, r in pool.items() if not r["name"] or r["name"] == c]
    if missing_name_codes:
        fallback_q = fetch_eastmoney_quotes(missing_name_codes)
        for c, q in fallback_q.items():
            if q.get("name"):
                pool[c]["name"] = q["name"]

    # 计算各项综合指标
    stocks: list[dict[str, Any]] = []
    max_raw_heat = 0.0

    for code, rec in pool.items():
        ranks = [s["rank"] for s in rec["sources"].values() if s.get("rank") is not None]
        pcts = [s["pct"] for s in rec["sources"].values() if s.get("pct") is not None]

        list_count = len(ranks)
        best_rank = min(ranks) if ranks else 999
        avg_rank = round(sum(ranks) / list_count, 1) if list_count else 999.0

        # 热度分原始加权和
        raw_heat = 0.0
        for sid, sdata in rec["sources"].items():
            if sdata.get("rank") is not None:
                raw_heat += WEIGHTS.get(sid, 0.0) * rank_position_score(sdata["rank"])
        if raw_heat > max_raw_heat:
            max_raw_heat = raw_heat

        # 共识度 = 100 / (1 + stdev / 7)，仅当上榜数 >= 2 时计算
        if list_count >= 2:
            stdev = statistics.pstdev(ranks)
            consensus = int(round(100.0 / (1.0 + stdev / 7.0)))
        else:
            consensus = None

        pct_median = round(statistics.median(pcts), 2) if pcts else None
        pct_min = min(pcts) if pcts else None
        pct_max = max(pcts) if pcts else None

        is_limit_up = any(p >= 9.8 for p in pcts)
        is_limit_down = any(p <= -9.8 for p in pcts)

        stocks.append({
            "code": code,
            "name": rec["name"],
            "raw_heat": raw_heat,
            "heat_score": 0.0,
            "list_count": list_count,
            "best_rank": best_rank,
            "avg_rank": avg_rank,
            "consensus": consensus,
            "pct": pct_median,
            "pct_min": pct_min,
            "pct_max": pct_max,
            "is_limit_up": is_limit_up,
            "is_limit_down": is_limit_down,
            "concepts": rec["concepts"][:6],
            "tags": rec["tags"][:4],
            "topic": rec["topic"],
            "sources": rec["sources"],
        })

    # 归一化热度分到 0–100
    for st in stocks:
        if max_raw_heat > 0:
            st["heat_score"] = round(st["raw_heat"] / max_raw_heat * 100.0, 1)
        else:
            st["heat_score"] = 0.0
        del st["raw_heat"]

    # 默认按热度分降序、上榜数降序、最佳名次升序
    stocks.sort(key=lambda x: (-x["heat_score"], -x["list_count"], x["best_rank"], x["code"]))

    # KPI 统计
    total = len(stocks)
    limit_up_cnt = sum(1 for s in stocks if s["is_limit_up"])
    limit_down_cnt = sum(1 for s in stocks if s["is_limit_down"])
    up_cnt = sum(1 for s in stocks if s["pct"] is not None and s["pct"] > 0)
    down_cnt = sum(1 for s in stocks if s["pct"] is not None and s["pct"] < 0)
    flat_cnt = sum(1 for s in stocks if s["pct"] is None or s["pct"] == 0)
    valid_pcts = [s["pct"] for s in stocks if s["pct"] is not None]
    avg_pct = round(sum(valid_pcts) / len(valid_pcts), 2) if valid_pcts else 0.0
    all_list_cnt = sum(1 for s in stocks if s["list_count"] == len(SOURCES))
    resonance_cnt = sum(1 for s in stocks if s["list_count"] >= 3)

    # 汇总状态说明
    now = now_bj()
    weekday = now.weekday()  # 0=Mon .. 5=Sat, 6=Sun
    notes: list[str] = []
    if weekday == 5:
        notes.append("周六休市，行情沿用最近收盘")
    elif weekday == 6:
        notes.append("周日休市，行情沿用最近收盘")

    live_names = [s["short"] for s in SOURCES if source_status.get(s["id"], {}).get("live")]
    cached_names = [s["short"] for s in SOURCES if not source_status.get(s["id"], {}).get("live") and source_status.get(s["id"], {}).get("count", 0) > 0]
    failed_names = [s["short"] for s in SOURCES if source_status.get(s["id"], {}).get("count", 0) == 0]

    if cached_names:
        notes.append(f"{'/'.join(cached_names)} 沿用上次快照")
    if failed_names:
        notes.append(f"{'/'.join(failed_names)} 暂未获取到数据")
    if not notes and live_names:
        notes.append("4 源实时采集正常")

    # 构建分榜精简索引，前端分榜明细直接查 stocks 即可，减少体积
    per_list: dict[str, list[dict[str, Any]]] = {}
    for src in SOURCES:
        sid = src["id"]
        per_list[sid] = [
            {
                "rank": item["rank"],
                "code": item["code"],
                "pct": item["pct"],
                "heat": item["heat"],
            }
            for item in source_lists.get(sid, [])
        ]

    return {
        "meta": {
            "generated_at": now.strftime("%Y-%m-%d %H:%M"),
            "generated_ts": int(now.timestamp()),
            "note": "；".join(notes),
            "source_count": sum(1 for s in SOURCES if len(source_lists.get(s["id"], [])) > 0),
            "stock_count": total,
            "sources": [
                {
                    **src,
                    "count": len(source_lists.get(src["id"], [])),
                    "live": source_status.get(src["id"], {}).get("live", False),
                    "updated_at": source_status.get(src["id"], {}).get("updated_at", ""),
                }
                for src in SOURCES
            ],
        },
        "kpi": {
            "total": total,
            "limit_up": limit_up_cnt,
            "limit_down": limit_down_cnt,
            "up": up_cnt,
            "down": down_cnt,
            "flat": flat_cnt,
            "avg_pct": avg_pct,
            "all_lists": all_list_cnt,
            "resonance": resonance_cnt,
        },
        "stocks": stocks,
        "concepts": concepts,
        "lists": per_list,
    }


def load_previous_snapshot(path: Path) -> dict[str, Any] | None:
    if not path.exists():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None


def rebuild_source_list_from_prev(prev: dict[str, Any], sid: str) -> list[dict[str, Any]]:
    stocks_by_code = {s["code"]: s for s in prev.get("stocks", [])}
    out: list[dict[str, Any]] = []
    for entry in (prev.get("lists") or {}).get(sid, []):
        code = entry.get("code")
        st = stocks_by_code.get(code, {})
        src_detail = (st.get("sources") or {}).get(sid, {})
        out.append({
            "rank": entry.get("rank"),
            "code": code,
            "name": st.get("name", code),
            "pct": entry.get("pct"),
            "heat": entry.get("heat"),
            "tags": src_detail.get("tags") or [],
            "concepts": st.get("concepts") or [],
            "topic": st.get("topic") or "",
        })
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description="采集同花顺/东方财富/雪球 A股人气榜并生成 data.json")
    parser.add_argument("--out", default="data.json", help="输出 JSON 文件路径（默认 data.json）")
    parser.add_argument(
        "--fallback-js",
        default="data-fallback.js",
        help="同步输出本地 file:// 兜底 JS 文件路径（传空字符串则跳过）",
    )
    args = parser.parse_args()

    out_path = Path(args.out)
    prev = load_previous_snapshot(out_path)
    now_str = now_bj().strftime("%Y-%m-%d %H:%M")

    fetchers = {
        "ths_1h": lambda: fetch_ths_stocks("hour"),
        "ths_24h": lambda: fetch_ths_stocks("day"),
        "em": fetch_eastmoney_stocks,
        "xq": fetch_xueqiu_stocks,
    }

    source_lists: dict[str, list[dict[str, Any]]] = {}
    source_status: dict[str, dict[str, Any]] = {}

    for src in SOURCES:
        sid = src["id"]
        try:
            items = fetchers[sid]()
            if items:
                source_lists[sid] = items
                source_status[sid] = {"live": True, "count": len(items), "updated_at": now_str}
                print(f"[OK] {src['name']}: {len(items)} 只")
                time.sleep(0.5)
                continue
            raise RuntimeError("返回列表为空")
        except Exception as exc:
            print(f"[WARN] {src['name']} 抓取失败: {exc}", file=sys.stderr)
            cached = rebuild_source_list_from_prev(prev, sid) if prev else []
            source_lists[sid] = cached
            prev_meta = next((x for x in (prev or {}).get("meta", {}).get("sources", []) if x.get("id") == sid), {})
            source_status[sid] = {
                "live": False,
                "count": len(cached),
                "updated_at": prev_meta.get("updated_at") or "",
            }
            if cached:
                print(f"[FALLBACK] {src['name']}: 沿用上次快照 {len(cached)} 只")

    # 热门概念板块
    concepts: list[dict[str, Any]] = []
    try:
        concepts = fetch_ths_concepts()
        print(f"[OK] 同花顺热门概念: {len(concepts)} 个")
    except Exception as exc:
        print(f"[WARN] 同花顺热门概念抓取失败: {exc}", file=sys.stderr)
        if prev and prev.get("concepts"):
            concepts = prev["concepts"]
            print(f"[FALLBACK] 同花顺热门概念: 沿用上次快照 {len(concepts)} 个")

    # 至少有 1 个榜单抓到数据时才覆写，避免把已有有效快照清空
    total_fetched = sum(len(v) for v in source_lists.values())
    if total_fetched == 0:
        print("[ERROR] 所有数据源均获取失败，放弃写入以保护旧快照。", file=sys.stderr)
        return 1

    result = merge_and_score(source_lists, concepts, source_status)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    json_text = json.dumps(result, ensure_ascii=False, separators=(",", ":"))
    out_path.write_text(json_text, encoding="utf-8")
    print(
        f"[DONE] 已生成 {out_path} ({len(json_text) / 1024:.1f} KB) | "
        f"标的 {result['kpi']['total']} 只 | 涨停 {result['kpi']['limit_up']} | 共振 {result['kpi']['resonance']}"
    )

    if args.fallback_js:
        fb_path = Path(args.fallback_js)
        fb_path.write_text(f"window.__FALLBACK_DATA__ = {json_text};\n", encoding="utf-8")
        print(f"[DONE] 已同步生成兜底文件 {fb_path}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
