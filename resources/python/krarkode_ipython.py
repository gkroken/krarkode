# Krarkode's IPython extension: what a Python session tells the R Session side bar.
# Loaded when the kernel starts (pythonStartupScript); written for krarkode (MIT), not
# taken from Positron's Python kernel.
#
# Variables: the front end opens a "positron.variables" comm, as with Ark, and sends
# JSON-RPC requests on it ("list", "inspect"); this answers them, and after each cell
# sends an "update" with what was assigned or removed.

import sys
import time
import types

VARIABLES_TARGET = "positron.variables"
MAX_VARIABLES = 2000
MAX_CHILDREN = 500
MAX_VALUE = 200
PREVIEW_ITEMS = 20


def _now_ms():
    return int(time.time() * 1000)


def _module_name(obj):
    return type(obj).__module__.split(".")[0]


def _is_dataframe(obj):
    return _module_name(obj) in ("pandas", "polars") and type(obj).__name__ == "DataFrame"


def _is_series(obj):
    return _module_name(obj) in ("pandas", "polars") and type(obj).__name__ == "Series"


def _is_ndarray(obj):
    return _module_name(obj) == "numpy" and type(obj).__name__ == "ndarray"


def _short(text, limit=MAX_VALUE):
    text = " ".join(str(text).split())
    if len(text) > limit:
        return text[: limit - 1] + "…", True
    return text, False


def _safe_len(obj):
    try:
        return len(obj)
    except Exception:
        return 0


def _preview(items):
    return ", ".join(_short(repr(v), 40)[0] for v in items)


def describe(obj):
    """(display_value, display_type, kind, length, has_children) for one value."""
    type_name = type(obj).__name__
    if obj is None:
        return "None", "NoneType", "empty", 0, False
    if isinstance(obj, bool):
        return repr(obj), "bool", "boolean", 1, False
    if isinstance(obj, (int, float, complex)):
        return repr(obj), type_name, "number", 1, False
    if isinstance(obj, str):
        return repr(obj), "str", "string", len(obj), False
    if isinstance(obj, (bytes, bytearray)):
        return repr(obj[:PREVIEW_ITEMS * 4]), f"{type_name} [{len(obj)}]", "bytes", len(obj), False
    if _is_dataframe(obj):
        rows, cols = obj.shape
        names = [str(c) for c in list(obj.columns)[:PREVIEW_ITEMS]]
        return f"[{rows} rows x {cols} columns] " + ", ".join(names), f"DataFrame [{rows}x{cols}]", "table", cols, cols > 0
    if _is_series(obj):
        n = len(obj)
        return _preview(list(obj[:PREVIEW_ITEMS])), f"{type_name} {obj.dtype} [{n}]", "collection", n, n > 0
    if _is_ndarray(obj):
        shape = "x".join(str(d) for d in obj.shape)
        flat = obj.ravel()[:PREVIEW_ITEMS]
        return _preview(flat.tolist()), f"ndarray {obj.dtype} [{shape}]", "collection", int(obj.shape[0]) if obj.ndim else 1, obj.ndim > 0 and obj.size > 0
    if isinstance(obj, dict):
        items = list(obj.items())[:PREVIEW_ITEMS]
        value = "{" + ", ".join(f"{_short(repr(k), 30)[0]}: {_short(repr(v), 30)[0]}" for k, v in items) + "}"
        return value, f"{type_name} [{len(obj)}]", "map", len(obj), len(obj) > 0
    if isinstance(obj, (list, tuple, set, frozenset, range)):
        items = list(obj)[:PREVIEW_ITEMS] if not isinstance(obj, range) else []
        value = repr(obj) if isinstance(obj, range) else _preview(items)
        if isinstance(obj, list):
            value = f"[{value}]"
        elif isinstance(obj, tuple):
            value = f"({value})"
        elif not isinstance(obj, range):
            value = "{" + value + "}"
        n = _safe_len(obj)
        return value, f"{type_name} [{n}]", "collection", n, n > 0 and not isinstance(obj, range)
    if isinstance(obj, (types.FunctionType, types.BuiltinFunctionType, types.MethodType)):
        try:
            import inspect

            signature = str(inspect.signature(obj))
        except Exception:
            signature = "(...)"
        return f"{getattr(obj, '__name__', type_name)}{signature}", type_name, "function", 0, False
    if isinstance(obj, type):
        return f"<class '{obj.__module__}.{obj.__qualname__}'>", "type", "class", 0, False
    attrs = _attributes(obj)
    return repr(obj), type_name, "other", len(attrs), len(attrs) > 0


def _attributes(obj):
    try:
        names = vars(obj)
    except TypeError:
        return {}
    return {k: v for k, v in names.items() if not k.startswith("_")}


def variable(key, name, obj):
    try:
        value, display_type, kind, length, has_children = describe(obj)
    except Exception as err:  # a broken __repr__ mustn't break the side bar
        value, display_type, kind, length, has_children = f"<{type(err).__name__}>", type(obj).__name__, "other", 0, False
    value, truncated = _short(value)
    try:
        size = sys.getsizeof(obj)
    except Exception:
        size = 0
    module = type(obj).__module__
    return {
        "access_key": key,
        "display_name": name,
        "display_value": value,
        "display_type": display_type,
        "type_info": f"{module}.{type(obj).__qualname__}" if module != "builtins" else type(obj).__qualname__,
        "size": size,
        "kind": kind,
        "length": length,
        "has_children": bool(has_children),
        "has_viewer": False,
        "is_truncated": truncated,
        "updated_time": _now_ms(),
    }


def children(obj):
    """[(access_key, display name, value)] of a value's children, and how many there are."""
    if _is_dataframe(obj):
        cols = list(obj.columns)
        return [(str(i), str(c), obj[c]) for i, c in enumerate(cols[:MAX_CHILDREN])], len(cols)
    if _is_series(obj):
        index = list(obj.index[:MAX_CHILDREN])
        return [(str(i), str(k), obj.iloc[i]) for i, k in enumerate(index)], len(obj)
    if _is_ndarray(obj):
        return [(str(i), f"[{i}]", obj[i]) for i in range(min(len(obj), MAX_CHILDREN))], len(obj)
    if isinstance(obj, dict):
        keys = list(obj.keys())
        return [(str(i), repr(k), obj[k]) for i, k in enumerate(keys[:MAX_CHILDREN])], len(keys)
    if isinstance(obj, (list, tuple)):
        return [(str(i), f"[{i}]", v) for i, v in enumerate(obj[:MAX_CHILDREN])], len(obj)
    if isinstance(obj, (set, frozenset)):
        items = list(obj)
        return [(str(i), f"{{{i}}}", v) for i, v in enumerate(items[:MAX_CHILDREN])], len(items)
    attrs = list(_attributes(obj).items())
    return [(k, k, v) for k, v in attrs[:MAX_CHILDREN]], len(attrs)


def resolve(namespace, path):
    """The value at path (access keys from the top), or raise KeyError."""
    if not path or path[0] not in namespace:
        raise KeyError(path)
    obj = namespace[path[0]]
    for key in path[1:]:
        found = [v for k, _, v in children(obj)[0] if k == key]
        if not found:
            raise KeyError(path)
        obj = found[0]
    return obj


class Variables:
    def __init__(self, shell):
        self.shell = shell
        self.comms = []
        self.version = 0
        self.seen = {}

    def names(self):
        hidden = getattr(self.shell, "user_ns_hidden", {})
        out = {}
        for name, obj in list(self.shell.user_ns.items()):
            if name.startswith("_") or name in hidden or isinstance(obj, types.ModuleType):
                continue
            if name in ("In", "Out", "exit", "quit", "get_ipython"):
                continue
            out[name] = obj
            if len(out) >= MAX_VARIABLES:
                break
        return out

    def snapshot(self):
        variables = {name: variable(name, name, obj) for name, obj in self.names().items()}
        self.seen = {name: self._fingerprint(v) for name, v in variables.items()}
        return variables

    @staticmethod
    def _fingerprint(v):
        return (v["display_value"], v["display_type"], v["length"])

    def open(self, comm, _msg):
        self.comms.append(comm)
        comm.on_msg(lambda msg: self.on_msg(comm, msg))
        comm.on_close(lambda _msg: self.comms.remove(comm) if comm in self.comms else None)

    def on_msg(self, comm, msg):
        data = msg.get("content", {}).get("data", {}) or {}
        request_id = data.get("id")
        method = data.get("method")
        params = data.get("params") or {}
        try:
            if method == "list":
                variables = sorted(self.snapshot().values(), key=lambda v: v["display_name"].lower())
                result = {"variables": variables, "length": len(variables), "version": self.version}
            elif method == "inspect":
                path = [str(p) for p in params.get("path", [])]
                obj = resolve(self.shell.user_ns, path)
                kids, total = children(obj)
                result = {"children": [variable(k, n, v) for k, n, v in kids], "length": total}
            elif method == "clear":
                for name in list(self.names()):
                    del self.shell.user_ns[name]
                self.post_run()
                result = {}
            elif method == "delete":
                for name in params.get("names", []):
                    self.shell.user_ns.pop(name, None)
                self.post_run()
                result = []
            else:
                comm.send({"jsonrpc": "2.0", "id": request_id, "error": {"code": -32601, "message": f"Unknown method {method}"}})
                return
            comm.send({"jsonrpc": "2.0", "id": request_id, "result": result})
        except Exception as err:
            comm.send({"jsonrpc": "2.0", "id": request_id, "error": {"code": -32603, "message": f"{type(err).__name__}: {err}"}})

    def post_run(self, *_args):
        if not self.comms:
            return
        before = self.seen
        current = self.snapshot()
        assigned = [v for name, v in current.items() if before.get(name) != self._fingerprint(v)]
        removed = [name for name in before if name not in current]
        if not assigned and not removed:
            return
        self.version += 1
        event = {
            "jsonrpc": "2.0",
            "method": "update",
            "params": {"assigned": assigned, "unevaluated": [], "removed": removed, "version": self.version},
        }
        for comm in list(self.comms):
            try:
                comm.send(event)
            except Exception:
                pass


def load_ipython_extension(shell):
    variables = Variables(shell)
    shell.kernel.comm_manager.register_target(VARIABLES_TARGET, variables.open)
    shell.events.register("post_run_cell", variables.post_run)
    shell._krarkode_variables = variables
