"""Connection lifetime and physical locking for independent D2 databases."""
from contextlib import ExitStack
from pathlib import Path
import duckdb
from .db_lock import acquire_db_lock


class SecondaryStore:
    def __init__(self, data_dir, read_only=False):
        self.path = Path(data_dir) / "duckdb" / self.filename
        self.conn = None
        self.resources = ExitStack()
        try:
            present = self.resources.enter_context(acquire_db_lock(self.path, "read" if read_only else "write"))
            if not present:
                return
            if not read_only:
                self.path.parent.mkdir(parents=True, exist_ok=True)
            self.conn = duckdb.connect(str(self.path), read_only=read_only)
            self.resources.callback(self.conn.close)
            if not read_only:
                self.conn.execute(self.schema)
        except BaseException:
            self.resources.close()
            raise

    def __enter__(self):
        return self

    def close(self):
        self.resources.close()

    def __exit__(self, *exc):
        self.close()
