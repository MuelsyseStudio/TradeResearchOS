"""Static strategy diagnostics. Source is parsed without importing or running it."""
import argparse
import ast
import json
import sys
from pathlib import Path


MESSAGES = {
    "LOOKAHEAD_NEGATIVE_SHIFT": "负向 shift 会引用未来数据",
    "LOOKAHEAD_BFILL": "反向填充会使用后续观测值",
    "LOOKAHEAD_LEAD": "lead 会引用未来数据",
    "LOOKAHEAD_CENTERED_ROLLING": "居中滚动窗口会包含未来数据",
    "LOOKAHEAD_FUTURE_INDEX": "索引可能读取当前时点之后的数据",
    "LOOKAHEAD_FULL_SERIES_AGG": "聚合输入未追溯到 ctx.history 的可见历史",
    "LOOKAHEAD_PRIVATE_HISTORY_ACCESS": "策略直接读取了完整行情历史",
    "LOOKAHEAD_FUTURE_ACCESS": "策略引用了未来时点",
}


def _root(node):
    while isinstance(node, ast.Attribute):
        node = node.value
    return node.id if isinstance(node, ast.Name) else ""


def _literal(node):
    try:
        return ast.literal_eval(node)
    except (ValueError, TypeError):
        return None


class _Visitor(ast.NodeVisitor):
    def __init__(self):
        self.history = set()
        self.issues = []

    def issue(self, code, node, severity="error"):
        self.issues.append(dict(code=code, message=MESSAGES[code], line=node.lineno, severity=severity))

    def truncated(self, node):
        if isinstance(node, ast.Name):
            return node.id in self.history
        if isinstance(node, (ast.Attribute, ast.Subscript)):
            return self.truncated(node.value)
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
            return (ast.unparse(node.func) == "ctx.history" or self.truncated(node.func.value))
        return False

    def visit_FunctionDef(self, node):
        outer = self.history
        self.history = outer.difference(arg.arg for arg in (*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs))
        self.generic_visit(node)
        self.history = outer

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_If(self, node):
        self.visit(node.test)
        before = self.history.copy()
        for stmt in node.body:
            self.visit(stmt)
        left, self.history = self.history, before
        for stmt in node.orelse:
            self.visit(stmt)
        self.history &= left

    def visit_Assign(self, node):
        self.visit(node.value)
        truncated = self.truncated(node.value)
        for target in node.targets:
            if isinstance(target, ast.Name):
                (self.history.add if truncated else self.history.discard)(target.id)
            self.visit(target)

    def visit_AnnAssign(self, node):
        if node.value is not None and isinstance(node.target, ast.Name):
            (self.history.add if self.truncated(node.value) else self.history.discard)(node.target.id)
        self.generic_visit(node)

    def visit_Attribute(self, node):
        if _root(node) == "ctx" and (node.attr in {"bars_by_symbol", "all_bars", "full_history"}
                                     or node.attr.startswith("_")):
            self.issue("LOOKAHEAD_PRIVATE_HISTORY_ACCESS", node)
        self.generic_visit(node)

    def visit_Subscript(self, node):
        idx = node.slice
        iloc = isinstance(node.value, ast.Attribute) and node.value.attr == "iloc"
        ahead = (isinstance(idx, ast.BinOp) and isinstance(idx.op, ast.Add)
                 and any(isinstance(_literal(part), (int, float)) and _literal(part) > 0
                         for part in (idx.left, idx.right)))
        last = isinstance(_literal(idx), int) and _literal(idx) < 0
        if ahead and (iloc or not self.truncated(node.value)):
            self.issue("LOOKAHEAD_FUTURE_ACCESS" if iloc else "LOOKAHEAD_FUTURE_INDEX", node)
        elif last and iloc and not self.truncated(node.value):
            self.issue("LOOKAHEAD_FUTURE_INDEX", node)
        self.generic_visit(node)

    def visit_Call(self, node):
        fn = node.func
        name = fn.attr if isinstance(fn, ast.Attribute) else fn.id if isinstance(fn, ast.Name) else ""
        options = {kw.arg: _literal(kw.value) for kw in node.keywords}
        first = _literal(node.args[0]) if node.args else None
        if name == "shift":
            period = options.get("periods", first)
            expr = next((k.value for k in node.keywords if k.arg == "periods"), node.args[0] if node.args else None)
            explicit_negative = isinstance(expr, ast.UnaryOp) and isinstance(expr.op, ast.USub) and period is None
            if explicit_negative or isinstance(period, (int, float)) and period < 0:
                self.issue("LOOKAHEAD_NEGATIVE_SHIFT", node)
        elif name in {"bfill", "backfill"} or (name == "fillna" and options.get("method") in ("bfill", "backfill")):
            self.issue("LOOKAHEAD_BFILL", node)
        elif name == "lead":
            self.issue("LOOKAHEAD_LEAD", node)
        elif name == "rolling" and options.get("center") is True:
            self.issue("LOOKAHEAD_CENTERED_ROLLING", node)
        elif isinstance(fn, ast.Attribute) and name in {"max", "min", "mean", "rank"} and not self.truncated(fn.value):
            self.issue("LOOKAHEAD_FULL_SERIES_AGG", node, severity="warning")
        self.generic_visit(node)


def validate_strategy(code):
    try:
        tree = ast.parse(code)
    except SyntaxError as exc:
        return dict(ok=True, valid=False, issues=[dict(code="SYNTAX_ERROR", message=exc.msg,
                                                       line=exc.lineno or 1, severity="error")])
    visitor = _Visitor()
    visitor.visit(tree)
    valid = not any(item["severity"] == "error" for item in visitor.issues)
    return dict(ok=True, valid=valid, issues=visitor.issues)


def add_arguments(parser):
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--code-file", type=Path)
    group.add_argument("--code")
    group.add_argument("--stdin", action="store_true")
    parser.set_defaults(func=cmd_validate)


def cmd_validate(args):
    try:
        if args.code_file is not None:
            code = args.code_file.read_text(encoding="utf-8-sig")
        elif args.code is not None:
            code = args.code
        else:
            if hasattr(sys.stdin, "reconfigure"):
                sys.stdin.reconfigure(encoding="utf-8-sig")
            code = sys.stdin.read()
        report = validate_strategy(code)
    except (OSError, UnicodeError) as exc:
        report = dict(ok=False, valid=False, issues=[dict(code="SOURCE_READ_ERROR", message=str(exc),
                                                          line=1, severity="error")])
    print(json.dumps(report))
    return 0 if report["valid"] else 1


def main(argv=None):
    parser = argparse.ArgumentParser(prog="quant_engine validate-strategy")
    add_arguments(parser)
    return cmd_validate(parser.parse_args(argv))
