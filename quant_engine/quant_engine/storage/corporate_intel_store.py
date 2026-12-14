"""Versioned public Q&A, ordered by observed visibility rather than publication date."""
import hashlib
import json
import re
from datetime import datetime, timedelta, timezone

from .secondary_store import SecondaryStore

SHANGHAI = timezone(timedelta(hours=8))


def normalize_chinese_time(value, collected_at):
    now = datetime.fromisoformat(str(collected_at))
    now = now.replace(tzinfo=SHANGHAI) if now.tzinfo is None else now.astimezone(SHANGHAI)
    text = str(value).strip()
    clock = re.fullmatch(r"(今天|昨天)\s*(\d{1,2}):(\d{2})", text)
    if clock:
        return (now - timedelta(days=int(clock[1] == "昨天"))).replace(hour=int(clock[2]), minute=int(clock[3]),
                                                                      second=0, microsecond=0).isoformat()
    hours = re.fullmatch(r"(\d+)\s*小时前", text)
    if hours:
        return (now - timedelta(hours=int(hours[1]))).isoformat()
    dt = datetime.fromisoformat(text)
    return (dt.replace(tzinfo=SHANGHAI) if dt.tzinfo is None else dt.astimezone(SHANGHAI)).isoformat()


class CorporateIntelStore(SecondaryStore):
    filename = "corporate_intel.duckdb"
    schema = """CREATE TABLE IF NOT EXISTS investor_qa_versions (
      qa_id VARCHAR, version_no INTEGER, symbol VARCHAR NOT NULL, platform VARCHAR NOT NULL, question VARCHAR,
      answer VARCHAR, question_time_iso TIMESTAMPTZ, answer_time_iso TIMESTAMPTZ, first_visible_at TIMESTAMPTZ NOT NULL,
      content_sha256 VARCHAR NOT NULL, provenance_layer VARCHAR NOT NULL, ingested_at TIMESTAMPTZ NOT NULL,
      PRIMARY KEY(qa_id,version_no))"""

    def upsert_investor_qa_version(self, row):
        now = datetime.now(SHANGHAI).isoformat()
        layer = row.get("provenance_layer", "observed") if row.get("first_visible_at") else "rebuilt"
        visible = normalize_chinese_time(row.get("first_visible_at") or now, now)
        contents = [row.get(k) for k in ("symbol","platform","question","answer","question_time_iso","answer_time_iso")]
        for i in (4, 5):
            if contents[i]:
                contents[i] = normalize_chinese_time(contents[i], visible)
        digest = hashlib.sha256(json.dumps(contents, ensure_ascii=False).encode()).hexdigest()
        prior = self.conn.execute("SELECT version_no,content_sha256,provenance_layer FROM investor_qa_versions "
                                  "WHERE qa_id=? ORDER BY version_no DESC LIMIT 1", [row["qa_id"]]).fetchone()
        if prior and prior[1:] == (digest, layer):
            return prior[0]
        version = prior[0] + 1 if prior else 1
        self.conn.execute("INSERT INTO investor_qa_versions VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                          [row["qa_id"],version,*contents,visible,digest,layer,now])
        return version

    def visible_investor_qa_versions(self, cutoff, *, symbol=None, include_rebuilt=False, limit=None,
                                    replay_active=False, count_excluded=False):
        """Filter all event clocks before ranking versions or applying the page limit."""
        if self.conn is None:
            return [], 0
        visible = """first_visible_at <= ?::TIMESTAMPTZ
            AND (answer_time_iso IS NULL OR answer_time_iso <= ?::TIMESTAMPTZ)
            AND (question_time_iso IS NULL OR question_time_iso <= ?::TIMESTAMPTZ)"""
        params = [cutoff, cutoff, cutoff]
        if symbol:
            visible += " AND symbol = ?"
            params.append(symbol)
        excluded = 0
        if replay_active or not include_rebuilt:
            if count_excluded:
                excluded = self.conn.execute(
                    f"SELECT count(*) FROM investor_qa_versions WHERE {visible} AND provenance_layer='rebuilt'",
                    params).fetchone()[0]
            visible += " AND provenance_layer <> 'rebuilt'"
        query = f"""SELECT * FROM investor_qa_versions WHERE {visible}
            QUALIFY row_number() OVER (PARTITION BY qa_id ORDER BY first_visible_at DESC, version_no DESC)=1
            ORDER BY first_visible_at DESC, qa_id DESC"""
        if limit is not None:
            query += " LIMIT ?"
            params.append(max(0, int(limit)))
        cursor = self.conn.execute(query, params)
        fields = [column[0] for column in cursor.description]
        return [dict(zip(fields, row)) for row in cursor.fetchall()], excluded

    def query_investor_qa_as_of(self, cutoff_iso, symbol=None, include_rebuilt=False, limit=None, *, replay_active=False):
        cutoff = normalize_chinese_time(cutoff_iso, cutoff_iso)
        rows, _ = self.visible_investor_qa_versions(
            cutoff, symbol=symbol, include_rebuilt=include_rebuilt, limit=limit, replay_active=replay_active)
        return rows


upsert_investor_qa_version = CorporateIntelStore.upsert_investor_qa_version
query_investor_qa_as_of = CorporateIntelStore.query_investor_qa_as_of
