"""示例策略 3：均线乖离过滤 + 2N 海龟移动止损（深度贴合三库方法论纪律）。"""

STRATEGY_NAME = "均线乖离过滤 + 2N 海龟止损（三库纪律版）"
CARD_REFS = ["053", "054", "061", "196"]


def init(ctx):
    ctx.params.setdefault("ma_trend", 20)
    ctx.params.setdefault("ma5_bias_max", 8.0)
    ctx.params.setdefault("ma5_bias_take_profit", 15.0)
    ctx.params.setdefault("atr_mult", 2.0)


def _stop_loss_price_triggered(ctx, sym, pos, cur_c, cur_atr, atr_mult):
    """Compare raw execution price against pos.highest_price - atr_mult * (cur_atr * raw_px / cur_c)."""
    np_mod = ctx.ind.np
    if cur_atr <= 0 or not np_mod.isfinite(cur_atr) or not np_mod.isfinite(cur_c) or cur_c <= 0:
        return None
    raw_px = ctx.current_price(sym)
    if raw_px is None or not np_mod.isfinite(raw_px) or raw_px <= 0:
        return None
    raw_px = float(raw_px)
    scale = raw_px / cur_c
    stop_px = pos.highest_price - atr_mult * (cur_atr * scale)
    if raw_px <= stop_px:
        return stop_px
    return None


def on_bar(ctx, bar_dt):
    ma_n = int(ctx.params.get("ma_trend", 20))
    bias_max = float(ctx.params.get("ma5_bias_max", 8.0))
    bias_tp = float(ctx.params.get("ma5_bias_take_profit", 15.0))
    atr_mult = float(ctx.params.get("atr_mult", 2.0))
    per_weight = ctx.equal_slot_weight(float(ctx.params.get("weight", 0.40)))
    min_bars = ma_n + 5
    if hasattr(ctx, "causal_bias_2n_candidates") and len(ctx.symbols) >= 16:
        if hasattr(ctx, "queue_causal_bias_2n_batch") and ctx.queue_causal_bias_2n_batch(ma_n, bias_max, min_bars, per_weight):
            for _, sym, pos in ctx.ordered_held_positions():
                stop, cur_c, _ = ctx.causal_indicator_at(sym, "CLOSE", 0, min_bars=min_bars)
                if stop < min_bars:
                    continue
                _, cur_ma20, _ = ctx.causal_indicator_at(sym, "MA", ma_n, min_bars=min_bars)
                _, cur_bias5, _ = ctx.causal_indicator_at(sym, "BIAS", 5, min_bars=min_bars)
                h_arrs = ctx.history_arrays(sym, ma_n + 20, ("high", "low", "close"))
                atr14 = ctx.ind.atr(h_arrs["high"], h_arrs["low"], h_arrs["close"], 14)
                cur_atr = float(atr14[-1]) if not ctx.ind.np.isnan(atr14[-1]) else 0.0
                stop_px = _stop_loss_price_triggered(ctx, sym, pos, cur_c, cur_atr, atr_mult)
                if stop_px is not None:
                    ctx.close_position(sym, reason=f"跌破 {atr_mult}N 海龟止损线 ({stop_px:.2f})")
                elif cur_bias5 >= bias_tp:
                    ctx.close_position(sym, reason=f"MA5 乖离率达 +{cur_bias5:.1f}% 触发高位止盈")
                elif cur_c < cur_ma20:
                    ctx.close_position(sym, reason=f"跌破 MA{ma_n} 生命线纪律离场")
            return
        cands = ctx.causal_bias_2n_candidates(ma_n, bias_max, min_bars)
        if cands is not None:
            held_actions = []
            for idx_s, sym, pos in ctx.ordered_held_positions():
                stop, cur_c, _ = ctx.causal_indicator_at(sym, "CLOSE", 0, min_bars=min_bars)
                if stop < min_bars:
                    continue
                _, cur_ma20, _ = ctx.causal_indicator_at(sym, "MA", ma_n, min_bars=min_bars)
                _, cur_bias5, _ = ctx.causal_indicator_at(sym, "BIAS", 5, min_bars=min_bars)
                h_arrs = ctx.history_arrays(sym, ma_n + 20, ("high", "low", "close"))
                atr14 = ctx.ind.atr(h_arrs["high"], h_arrs["low"], h_arrs["close"], 14)
                cur_atr = float(atr14[-1]) if not ctx.ind.np.isnan(atr14[-1]) else 0.0
                stop_px = _stop_loss_price_triggered(ctx, sym, pos, cur_c, cur_atr, atr_mult)
                if stop_px is not None:
                    held_actions.append((idx_s, sym, f"跌破 {atr_mult}N 海龟止损线 ({stop_px:.2f})"))
                elif cur_bias5 >= bias_tp:
                    held_actions.append((idx_s, sym, f"MA5 乖离率达 +{cur_bias5:.1f}% 触发高位止盈"))
                elif cur_c < cur_ma20:
                    held_actions.append((idx_s, sym, f"跌破 MA{ma_n} 生命线纪律离场"))
            if not held_actions:
                for _, sym, cur_bias5 in cands:
                    ctx.order_target_percent(sym, per_weight, reason=f"站稳MA{ma_n}且MA5乖离={cur_bias5:.1f}%可控，右侧入场")
            else:
                held_actions.sort(key=lambda x: x[0])
                hi, ci = 0, 0
                nh, nc = len(held_actions), len(cands)
                while hi < nh and ci < nc:
                    if held_actions[hi][0] < cands[ci][0]:
                        _, sym, rsn = held_actions[hi]
                        ctx.close_position(sym, reason=rsn)
                        hi += 1
                    else:
                        _, sym, cur_bias5 = cands[ci]
                        ctx.order_target_percent(sym, per_weight, reason=f"站稳MA{ma_n}且MA5乖离={cur_bias5:.1f}%可控，右侧入场")
                        ci += 1
                while hi < nh:
                    _, sym, rsn = held_actions[hi]
                    ctx.close_position(sym, reason=rsn)
                    hi += 1
                while ci < nc:
                    _, sym, cur_bias5 = cands[ci]
                    ctx.order_target_percent(sym, per_weight, reason=f"站稳MA{ma_n}且MA5乖离={cur_bias5:.1f}%可控，右侧入场")
                    ci += 1
            return

    use_fast = hasattr(ctx, "causal_indicator_at")

    for sym in ctx.symbols:
        pos = ctx.position(sym)
        if use_fast:
            stop, cur_c, _ = ctx.causal_indicator_at(sym, "CLOSE", 0, min_bars=min_bars)
            if stop < min_bars:
                continue
            _, cur_ma5, _ = ctx.causal_indicator_at(sym, "MA", 5, min_bars=min_bars)
            _, cur_ma20, prev_ma20 = ctx.causal_indicator_at(sym, "MA", ma_n, min_bars=min_bars)
            _, cur_bias5, _ = ctx.causal_indicator_at(sym, "BIAS", 5, min_bars=min_bars)
            if pos is None or pos.quantity <= 0:
                if cur_c > cur_ma20 and cur_ma20 >= prev_ma20 and cur_c >= cur_ma5 and cur_bias5 <= bias_max:
                    ctx.order_target_percent(sym, per_weight, reason=f"站稳MA{ma_n}且MA5乖离={cur_bias5:.1f}%可控，右侧入场")
            else:
                h_arrs = ctx.history_arrays(sym, ma_n + 20, ("high", "low", "close"))
                atr14 = ctx.ind.atr(h_arrs["high"], h_arrs["low"], h_arrs["close"], 14)
                cur_atr = float(atr14[-1]) if not ctx.ind.np.isnan(atr14[-1]) else 0.0
                stop_px = _stop_loss_price_triggered(ctx, sym, pos, cur_c, cur_atr, atr_mult)
                if stop_px is not None:
                    ctx.close_position(sym, reason=f"跌破 {atr_mult}N 海龟止损线 ({stop_px:.2f})")
                elif cur_bias5 >= bias_tp:
                    ctx.close_position(sym, reason=f"MA5 乖离率达 +{cur_bias5:.1f}% 触发高位止盈")
                elif cur_c < cur_ma20:
                    ctx.close_position(sym, reason=f"跌破 MA{ma_n} 生命线纪律离场")
            continue

        hist = ctx.history(sym, ma_n + 20)
        if hist is None or len(hist) < min_bars:
            continue
        closes = hist["close"].to_numpy()
        ma5 = ctx.ind.sma(closes, 5)
        ma20 = ctx.ind.sma(closes, ma_n)
        bias5 = ctx.ind.bias(closes, 5)

        cur_c = float(closes[-1])
        cur_ma5 = float(ma5[-1])
        cur_ma20 = float(ma20[-1])
        prev_ma20 = float(ma20[-2])
        cur_bias5 = float(bias5[-1])

        if pos is None or pos.quantity <= 0:
            # 站稳 MA20 且均线拐头向上，同时拒绝 MA5 过度乖离追高
            if cur_c > cur_ma20 and cur_ma20 >= prev_ma20 and cur_c >= cur_ma5 and cur_bias5 <= bias_max:
                ctx.order_target_percent(sym, per_weight, reason=f"站稳MA{ma_n}且MA5乖离={cur_bias5:.1f}%可控，右侧入场")
        else:
            highs = hist["high"].to_numpy()
            lows = hist["low"].to_numpy()
            atr14 = ctx.ind.atr(highs, lows, closes, 14)
            cur_atr = float(atr14[-1]) if not ctx.ind.np.isnan(atr14[-1]) else 0.0
            stop_px = _stop_loss_price_triggered(ctx, sym, pos, cur_c, cur_atr, atr_mult)
            if stop_px is not None:
                ctx.close_position(sym, reason=f"跌破 {atr_mult}N 海龟止损线 ({stop_px:.2f})")
            elif cur_bias5 >= bias_tp:
                ctx.close_position(sym, reason=f"MA5 乖离率达 +{cur_bias5:.1f}% 触发高位止盈")
            elif cur_c < cur_ma20:
                ctx.close_position(sym, reason=f"跌破 MA{ma_n} 生命线纪律离场")
