"""Full-document MD&A extraction and same-language, source-anchored keyword comparisons."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from collections import Counter
from dataclasses import dataclass
from pathlib import Path

from bs4 import BeautifulSoup

from ..fundamentals_store import WORKBENCH


GLOSSARY = (
    ("Advanced Packaging", "先进封装", r"advanced packaging", r"先进封装|先進封裝"),
    ("Wafer Foundry", "晶圆代工", r"wafer foundry|foundry services", r"晶[圆圓](?:制造|製造)?代工"),
    ("Capacity Utilization", "产能利用率", r"capacity utili[sz]ation", r"[产產]能利用率"),
    ("Wafer Capacity", "晶圆产能", r"wafer capacity", r"晶[圆圓][产產]能"),
    ("Data Center", "数据中心", r"data[\s-]?cent(?:er|re)s?", r"数据中心|數據中心|資料中心"),
    ("Blackwell", "Blackwell 架构", r"Blackwell", r"Blackwell"),
    ("Hopper", "Hopper 架构", r"Hopper", r"Hopper"),
    ("AI", "人工智能", r"AI|artificial intelligence", r"人工智能|人工智慧|(?<![A-Za-z])AI(?![A-Za-z])"),
    ("Generative AI", "生成式人工智能", r"generative (?:AI|artificial intelligence)", r"生成式(?:人工智能|人工智慧|AI)"),
    ("CUDA", "CUDA 并行计算平台", r"CUDA", r"CUDA"),
    ("Lithography", "光刻", r"lithography", r"光刻|微影"),
    ("CoWoS", "CoWoS 封装", r"CoWoS", r"CoWoS"),
    ("HBM", "高带宽内存", r"HBM(?:[234]E?)?|high bandwidth memory", r"HBM(?:[234]E?)?|高[带帶][宽寬](?:内存|記憶體)"),
    ("Cloud Services", "云业务", r"cloud (?:business|services|computing)", r"[云雲](?:[业業][务務]|服[务務]|[计計]算)"),
    ("Video Accounts", "视频号", r"video accounts", r"[视視][频頻][号號]"),
    ("Mini Games", "小游戏", r"mini[\s-]?games?", r"小[游遊][戏戲]"),
    ("Capital Expenditure", "资本开支", r"capital expenditures?", r"[资資]本(?:[开開]支|支出)"),
    ("Research and Development", "研发", r"research and development|R&D", r"[研硏][发發]"),
    ("Accelerated Computing", "加速计算", r"accelerated computing", r"加速[计計]算"),
    ("Supply Chain", "供应链", r"supply chains?", r"供[应應][链鏈]"),
    ("Gross Margin", "毛利率", r"gross margins?", r"毛利率"),
    ("Inference", "推理", r"inference", r"推理"),
    ("Gaming", "游戏", r"gaming|video games?", r"[游遊][戏戲]"),
    ("Advertising", "广告", r"advertising", r"[广廣]告"),
)


@dataclass(frozen=True)
class Block:
    text: str
    page: int | None = None
    anchor: str | None = None


@dataclass(frozen=True)
class Chapter:
    blocks: list[Block]
    language: str | None
    page_count: int | None
    unavailable_reason: str | None = None


OPEN_EN = re.compile(
    r"^(?:(?:part\s+ii\.?\s*)?item\s+7\s*[.:\u2013\-]?\s*)?"
    r"(?:management[’'ʼ]s?\s+discussion\s+and\s+analysis|management\s+discussion\s+(?:and|&)\s+analysis)"
    r"(?:\s+of\s+financial\s+condition\s+and\s+results\s+of\s+operations)?$|^item\s+7\.?$", re.I,
)
OPEN_ZH = re.compile(
    r"^(?:第[一二三四五六七八九十\d]+[节節章][、.．]?)?"
    r"(?:董事[会會])?(?:管理[层層]|[经經营營]{2}情[况況]|[经經营營]{2}情[况況]的|[经經营營]{2}回[顾顧])"
    r"(?:[讨论討論]{2}[与與及][分析]{2}|回[顾顧][与與及]分析)$"
)
CLOSE_EN = re.compile(
    r"^(?:item\s+(?:7a|8)\b|(?:report of )?the directors\b|directors[’']? report\b|"
    r"(?:corporate governance|consolidated financial statements|financial statements and supplementary data)\b)",
    re.I,
)
SECTION_ZH = re.compile(r"^第[一二三四五六七八九十\d]+[节節章]")
CLOSE_ZH = re.compile(r"^(?:公司治理|[财財][务務][报報]告|董事[会會][报報]告|企[业業]管治[报報]告|[环環]境[与與及]社[会會][责責]任)$")


def clean_heading(value):
    value = re.sub(r"\s*(?:[.·…]{2,}\s*)?\d{1,3}\s*$", "", value.strip()) if re.search(r"[.·…]{2,}\s*\d+\s*$", value) else value
    return value.strip(" .：:·")


def is_open(value):
    return bool(OPEN_EN.fullmatch(value) or OPEN_ZH.fullmatch(re.sub(r"\s+", "", value)))


def html_blocks(content):
    soup = BeautifulSoup(re.sub(rb"^<\?xml[^>]+>\s*", b"", content, count=1), "lxml")
    for node in soup.find_all(["script", "style", "nav", "header", "footer", "ix:hidden", "ix:header"]):
        node.decompose()
    blocks = []
    anchor = None
    names = {"div", "p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "tr"}
    for tag in soup.find_all(["a", "span", *sorted(names)]):
        if tag.get("id") and (tag.name == "a" or not re.match(r"^f[-_]\d", tag["id"])):
            anchor = tag["id"]
        if tag.name not in names or tag.find(list(names)) or tag.find_parent("tr") is not None:
            continue
        if tag.find_parent(["small", "sup"]) is not None:
            continue
        raw = tag.get_text("" if tag.name != "tr" else " ", strip=False)
        value = re.sub(r"\s+", " ", raw).strip()
        if value and not re.fullmatch(r"\d{1,4}", value):
            if is_open(clean_heading(value)):
                # SEC headings are sometimes anchored by a parent or an empty inline target.
                anchor = tag.get("id") or next((p["id"] for p in tag.parents if p.get("id")), None) or anchor
            blocks.append(Block(value, anchor=anchor))
    return blocks


def pdf_pages(path):
    try:
        import fitz
    except ImportError:
        fitz = None
    if fitz is not None:
        with fitz.open(path) as document:
            if document.is_encrypted:
                raise ValueError("PDF 已加密")
            return [page.get_text(sort=True) for page in document]
    try:
        import pdfplumber
    except ImportError:
        pdfplumber = None
    if pdfplumber is not None:
        with pdfplumber.open(path) as document:
            return [page.extract_text() or "" for page in document.pages]
    hlg = WORKBENCH.parent / "HLG工作台"
    configured = os.environ.get("SRW_COMPANY_PDF_PYTHON")
    candidates = ([Path(configured)] if configured else []) + [
        hlg / folder / "Scripts" / "python.exe" for folder in (".venv-pdf", ".venv", "pdf-venv")
    ]
    for interpreter in candidates:
        if interpreter.is_file():
            code = (
                "import fitz,json,sys; d=fitz.open(sys.argv[1]); "
                "print(json.dumps([p.get_text(sort=True) for p in d], ensure_ascii=True))"
            )
            proc = subprocess.run([str(interpreter), "-B", "-c", code, str(path)], stdin=subprocess.DEVNULL,
                                  capture_output=True, text=True, timeout=90, check=False)
            if proc.returncode == 0:
                return json.loads(proc.stdout)
    node = shutil.which("node")
    if not node:
        raise ValueError("本机缺少可用的 PDF 解析器")
    # Use the workbench's existing PDF.js runtime and retain page boundaries.
    code = """
const fs = require('node:fs');
const pdfjs = require('pdf-parse/lib/pdf.js/v2.0.550/build/pdf.js');
(async () => {
  const task = pdfjs.getDocument({
    data: new Uint8Array(fs.readFileSync(process.argv[1])),
    isEvalSupported: false,
    disableFontFace: true,
    nativeImageDecoderSupport: 'none',
  });
  const doc = await task.promise;
  const pages = [];
  try {
    for (let number = 1; number <= doc.numPages; number++) {
      const page = await doc.getPage(number);
      const data = await page.getTextContent({ normalizeWhitespace: true });
      let y, right, height, text = '';
      for (const item of data.items) {
        const [, , , size, x, nextY] = item.transform;
        if (y !== undefined && (Math.abs(nextY - y) > Math.max(2, height * 0.45) || x < right - height)) text += '\\n';
        else if (right !== undefined && x - right > Math.max(1, height * 0.18)) text += ' ';
        text += item.str;
        y = nextY;
        right = x + item.width;
        height = item.height || Math.abs(size) || 10;
      }
      pages.push(text);
      page.cleanup();
    }
    process.stdout.write(JSON.stringify(pages));
  } finally {
    await doc.destroy();
  }
})().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
"""
    proc = subprocess.run([node, "-e", code, str(path)], cwd=WORKBENCH, stdin=subprocess.DEVNULL,
                          capture_output=True, timeout=90, check=False)
    if proc.returncode:
        raise ValueError("PDF 无法解析或已加密")
    # PDF.js may print font diagnostics before the JSON payload.
    return json.loads(proc.stdout.decode("utf-8").splitlines()[-1])


def paginated_blocks(pages):
    split = [[s.strip() for s in page.splitlines() if s.strip()] for page in pages]
    edges = Counter()
    for lines in split:
        edges.update(set(s for s in lines[:2] + lines[-2:] if len(s) < 90))
    repeated = {s for s, count in edges.items() if count >= max(3, len(pages) * 0.15)}
    for i, lines in enumerate(split, 1):
        pending = []
        for idx, value in enumerate(lines):
            if idx < 3:
                value = re.sub(r"^Management Discussion and Analysis(?=\S)", "", value, flags=re.I)
            if re.fullmatch(r"Annual Report\s+\d{4}(?:\s*\d{1,3})?", value, re.I):
                continue
            head = clean_heading(value)
            boundary = is_open(head) or CLOSE_EN.search(head) or SECTION_ZH.search(head) or CLOSE_ZH.fullmatch(head)
            if (value in repeated and not boundary) or re.fullmatch(r"(?:page\s+)?\d+(?:\s*/\s*\d+)?", value, re.I):
                continue
            if boundary:
                if pending:
                    yield Block(" ".join(pending), i)
                    pending.clear()
                yield Block(value, i)
            elif re.search(r"[.·…]{3,}\s*\d+\s*$", value):
                continue
            elif idx + 1 < len(lines) and is_open(clean_heading(value + " " + lines[idx + 1])):
                if pending:
                    yield Block(" ".join(pending), i)
                    pending.clear()
                yield Block(value + " " + lines[idx + 1], i)
            elif idx == 0 or not is_open(clean_heading(lines[idx - 1] + " " + value)):
                pending.append(value)
        if pending:
            yield Block(" ".join(pending), i)


def locate_chapter(blocks, page_count=None, language_hint=None):
    candidates = []
    for i, block in enumerate(blocks):
        heading = clean_heading(block.text)
        if not is_open(heading) or re.search(r"[.·…]{2,}\s*\d+\s*$", block.text):
            continue
        chinese = bool(OPEN_ZH.fullmatch(re.sub(r"\s+", "", heading)))
        body = []
        for item in blocks[i + 1:]:
            title = clean_heading(item.text)
            if len(title) < 115 and (
                CLOSE_EN.search(title) or CLOSE_ZH.fullmatch(title)
                or (SECTION_ZH.search(title) and not is_open(title))
                or (is_open(title) and item.page == block.page and len(body) > 4 and item.page is None)
            ):
                break
            if (not is_open(title) and not re.fullmatch(r"table of contents|目\s*[录錄]", title, re.I)
                    and not re.match(r"The following discussion and analysis .* should be read in conjunction", title, re.I)):
                body.append(Block(item.text, item.page, block.anchor or item.anchor))
        size = sum(len(part.text) for part in body)
        if size >= (20 if chinese else 45):
            candidates.append((size, body, "zh" if chinese else "en"))
    if not candidates:
        return Chapter([], None, page_count, "mda_section_missing")
    eligible = [candidate for candidate in candidates if candidate[2] == language_hint] if language_hint else candidates
    if not eligible:
        return Chapter([], None, page_count, "document_language_mismatch")
    _, body, language = max(eligible, key=lambda row: row[0])
    return Chapter(body, language, page_count)


def parse_document(path, language_hint=None):
    path = Path(path)
    try:
        if path.suffix.lower() == ".pdf":
            pages = pdf_pages(path)
            significant = sum(sum(ch.isalnum() for ch in page) >= 25 for page in pages)
            if not pages or significant < max(1, (len(pages) + 4) // 5):
                return Chapter([], None, len(pages), "scanned_or_image_only_pdf")
            return locate_chapter(list(paginated_blocks(pages)), len(pages), language_hint)
        if path.suffix.lower() in {".htm", ".html"}:
            return locate_chapter(html_blocks(path.read_bytes()), language_hint=language_hint)
        if path.suffix.lower() == ".txt":
            pages = path.read_text(encoding="utf-8-sig").split("\f")
            return locate_chapter(list(paginated_blocks(pages)), len(pages), language_hint)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
        return Chapter([], None, None, "document_parse_failed")
    return Chapter([], None, None, "unsupported_document_type")


def sentences(block, language):
    text = block.text
    if language == "zh":
        return re.split(r"(?<=[。！？])\s*", text)
    return re.split(
        r"(?<!\bU\.S\.)(?<!\bU\.K\.)(?<!\bInc\.)(?<!\bCo\.)(?<!\bCorp\.)(?<=[.!?])\s+(?=[A-Z0-9“\"(])", text
    )


def sentence_index(chapter, report):
    count = 0
    hits = {row[0]: [0, []] for row in GLOSSARY}
    patterns = {
        english: re.compile(
            rf"(?<![A-Za-z0-9])(?:{pattern_en})(?![A-Za-z0-9])" if chapter.language == "en" else pattern_zh, re.I
        )
        for english, _, pattern_en, pattern_zh in GLOSSARY
    }
    for block in chapter.blocks:
        text = re.sub(r"(?<=[\u3400-\u9fff])\s+(?=[\u3400-\u9fff])", "", block.text) if chapter.language == "zh" else block.text
        block = Block(text, block.page, block.anchor)
        for sentence in sentences(block, chapter.language):
            sentence = sentence.strip()
            if not sentence:
                continue
            units = re.findall(
                r"[\u3400-\u9fff]|[A-Za-z0-9]+(?:[-’'][A-Za-z0-9]+)*" if chapter.language == "zh"
                else r"[A-Za-z0-9]+(?:[-’'][A-Za-z0-9]+)*", sentence,
            )
            count += len(units)
            for term, pattern in patterns.items():
                occurrences = len(pattern.findall(sentence))
                if not occurrences:
                    continue
                hits[term][0] += occurrences
                if len(hits[term][1]) < 5:
                    hits[term][1].append({
                        "sentence": sentence, "page": block.page, "anchor": block.anchor,
                        "sourceUrl": report.get("source_url"), "reportTitle": report["report_title"],
                    })
    return count, hits


def compare_chapters(current, previous, current_report, previous_report):
    if current.unavailable_reason or previous.unavailable_reason:
        return [], current.unavailable_reason or previous.unavailable_reason
    if current.language != previous.language:
        return [], "incomparable_language"
    current_size, current_hits = sentence_index(current, current_report)
    prev_size, prev_hits = sentence_index(previous, previous_report)
    if min(current_size, prev_size) == 0:
        return [], "empty_mda_section"
    rows = []
    for english, chinese, _, _ in GLOSSARY:
        curr, curr_quotes = current_hits[english]
        prev, prev_quotes = prev_hits[english]
        if not curr and not prev:
            continue
        curr_norm, prev_norm = curr * 10_000 / current_size, prev * 10_000 / prev_size
        delta = round(curr_norm - prev_norm, 4)
        rows.append({
            "language": current.language, "term": english if current.language == "en" else chinese,
            "term_zh": chinese, "count_current": curr, "count_prev": prev,
            "per_10k_current": round(curr_norm, 4), "per_10k_prev": round(prev_norm, 4), "delta_per_10k": delta,
            "trend": "heating" if delta > 0 else "cooling" if delta < 0 else "steady",
            "excerpts_json": {"current": curr_quotes, "previous": prev_quotes},
        })
    return sorted(rows, key=lambda row: (-abs(row["delta_per_10k"]), row["term"])), None
