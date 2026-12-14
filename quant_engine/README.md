# quant_engine — 多市场本地 DuckDB 历史仓与原创事件驱动回测内核

本目录为 `三库工作台` 的独立 Python 量化回测子项目（100% 原创实现，全部采用 MIT / BSD / Apache 2.0 商业友好依赖）。

## 独立隔离环境安装（不污染全局 Python）

```powershell
cd quant_engine
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e ".[dev]"
```

## 常用 CLI 命令

```powershell
# 环境诊断
.\.venv\Scripts\python.exe -m quant_engine doctor --data-dir ..\quant_data

# 同步多市场日 K 数据（支持增量补缺，自动防重复）
.\.venv\Scripts\python.exe -m quant_engine sync --data-dir ..\quant_data --symbols 000300.SH,300308.SZ,002384.SZ --market CN --start 2024-01-01
.\.venv\Scripts\python.exe -m quant_engine sync --data-dir ..\quant_data --symbols SPY.US,NVDA.US --market US --start 2024-01-01
.\.venv\Scripts\python.exe -m quant_engine sync --data-dir ..\quant_data --symbols 00700.HK,02800.HK --market HK --start 2024-01-01

# 查看数据仓统计
.\.venv\Scripts\python.exe -m quant_engine summary --data-dir ..\quant_data

# 运行回测
.\.venv\Scripts\python.exe -m quant_engine backtest --spec path\to\spec.json --out path\to\run_dir

# 运行单元测试
.\.venv\Scripts\pytest.exe -v
```

## 策略读取历史行情

`ctx.history(symbol, 20)` 返回当前回测周期最近 20 根可见 K 线。`ctx.history(symbol, 20, "1d", ["dt", "close"])` 从同一份本地行情库读取日线。可指定 `1d`、`1m`、`5m`、`15m`、`30m`、`60m` 或 `4h`。缺少所选周期时返回空表，无法核对价格口径的跨周期报价会在运行日志中提示。

盘中调用只能看到此前交易日的日线。跨周期读取分钟线时，网关时间戳可能代表开盘，系统统一在该时间戳再经过一个对应周期后计入。日频回调读取分钟线时，沪深以 15:00 为截止，全天连续交易市场以该日结束为截止。其他市场的本地日历只记录开市日期，缺少当日准确收市时间，取数截止于该日开始。

## 导入历史指数成分

多因子选股、组合回测和滚动验证会自动使用相同的历史成分。支持沪深 300、中证 500、中证 1000、标普 500 和纳斯达克 100。以 UTF-8 CSV 提供同一指数的完整历史名册。每段成员资格从 `valid_from` 生效，`valid_to` 为首个调出日，仍在池内时留空。股票重新调入时另列一行。行情需另行同步。

```csv
symbol,valid_from,valid_to
600000.SH,2024-01-02,2024-06-17
600001.SH,2024-06-17,
```

在工作台「本地数据仓管理」展开「导入历史指数成分 CSV」，选择指数和文件并填写来源。也可在量化引擎目录使用已安装依赖的解释器运行：

```powershell
python -m quant_engine import-constituents --universe cn_hs300 --data-dir ../quant_data --file hs300-history.csv --source "原始名单名称及版本"
```

上述两行仅演示文件格式。导入会事务替换选定指数此前导入的成分区间，来源随区间保存。缺少区间时，研究引擎优先用交易日当时已记录的整池快照，明确提示快照间的日期误差；仅有当前名册时，报告标出静态快照偏差。
