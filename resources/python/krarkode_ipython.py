# Krarkode's IPython extension: what a Python session tells the R Session side bar.
# Loaded when the kernel starts (pythonStartupScript); written for krarkode (MIT), not
# taken from Positron's Python kernel.
#
# Variables: the front end opens a "positron.variables" comm, as with Ark, and sends
# JSON-RPC requests on it ("list", "inspect"); this answers them, and after each cell
# sends an "update" with what was assigned or removed.
#
# The Viewer: the front end also opens a "positron.ui" comm; on it this sends what Ark
# sends for htmlwidgets, "show_html_file", for Plotly figures (rendered to a standalone
# HTML file by a Plotly renderer registered once plotly is imported), Bokeh plots (a
# notebook hook, BokehJS inlined), Altair charts (Vega-Lite, bundled by vl-convert) and
# other display output with inline scripts. matplotlib needs nothing: its inline
# backend's PNGs go to Plots like any kernel's images.
#
# The Data Explorer (krarkode_data): a pandas or polars DataFrame or Series opens in it from
# Variables (its "view" request) or with %view, as R's View() does.

import itertools
import keyword
import os
import re
import reprlib
import sys
import time
import types

VARIABLES_TARGET = "positron.variables"
UI_TARGET = "positron.ui"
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
    text = str(text)
    long = len(text) > limit
    # Cut before normalising whitespace: the text can be a value's whole repr.
    text = " ".join(text[: limit * 2].split())
    if long or len(text) > limit:
        return text[: limit - 1] + "…", True
    return text, False


def _safe_len(obj):
    try:
        return len(obj)
    except Exception:
        return 0


# Item previews: reprlib is bounded for builtins (a list of big lists stays short).
_ITEM_REPR = reprlib.Repr()
_ITEM_REPR.maxstring = 40
_ITEM_REPR.maxother = 40
_ITEM_REPR.maxlist = _ITEM_REPR.maxtuple = _ITEM_REPR.maxset = _ITEM_REPR.maxfrozenset = 6
_ITEM_REPR.maxdict = 4
_ITEM_REPR.maxlevel = 2


def _item(value):
    return _short(_ITEM_REPR.repr(value), 40)[0]


def _preview(items):
    return ", ".join(_item(v) for v in items)


def describe(obj):
    """(display_value, display_type, kind, length, has_children) for one value.

    Its cost is bounded by the preview, not the value: only the first PREVIEW_ITEMS
    items or MAX_VALUE characters are read, as this runs for every variable after
    every cell (a 200 MB string or a 10M-item list costs no more than a small one).
    """
    type_name = type(obj).__name__
    if obj is None:
        return "None", "NoneType", "empty", 0, False
    if isinstance(obj, bool):
        return repr(obj), "bool", "boolean", 1, False
    if isinstance(obj, (int, float, complex)):
        if isinstance(obj, int) and obj.bit_length() > 4 * MAX_VALUE:
            return f"<int of {obj.bit_length()} bits>", type_name, "number", 1, False
        return repr(obj), type_name, "number", 1, False
    if isinstance(obj, str):
        value = repr(obj[:MAX_VALUE]) + ("…" if len(obj) > MAX_VALUE else "")
        return value, "str", "string", len(obj), False
    if isinstance(obj, (bytes, bytearray)):
        return repr(obj[: PREVIEW_ITEMS * 4]), f"{type_name} [{len(obj)}]", "bytes", len(obj), False
    if _is_dataframe(obj):
        rows, cols = obj.shape
        names = [str(c) for c in obj.columns[:PREVIEW_ITEMS]]
        return f"[{rows} rows x {cols} columns] " + ", ".join(names), f"DataFrame [{rows}x{cols}]", "table", cols, cols > 0
    if _is_series(obj):
        n = len(obj)
        head = obj.iloc[:PREVIEW_ITEMS] if hasattr(obj, "iloc") else obj.head(PREVIEW_ITEMS)
        return _preview(head.tolist()), f"{type_name} {obj.dtype} [{n}]", "collection", n, n > 0
    if _is_ndarray(obj):
        shape = "x".join(str(d) for d in obj.shape)
        head = obj.flat[:PREVIEW_ITEMS]  # only those items, even for a non-contiguous array
        return _preview(head.tolist()), f"ndarray {obj.dtype} [{shape}]", "collection", int(obj.shape[0]) if obj.ndim else 1, obj.ndim > 0 and obj.size > 0
    if isinstance(obj, dict):
        items = itertools.islice(obj.items(), PREVIEW_ITEMS)
        value = "{" + ", ".join(f"{_item(k)}: {_item(v)}" for k, v in items) + "}"
        return value, f"{type_name} [{len(obj)}]", "map", len(obj), len(obj) > 0
    if isinstance(obj, range):
        return repr(obj), f"range [{len(obj)}]", "collection", len(obj), False
    if isinstance(obj, (list, tuple, set, frozenset)):
        value = _preview(itertools.islice(obj, PREVIEW_ITEMS))
        if len(obj) > PREVIEW_ITEMS:
            value += ", …"
        if isinstance(obj, list):
            value = f"[{value}]"
        elif isinstance(obj, tuple):
            value = f"({value})"
        else:
            value = "{" + value + "}"
        n = len(obj)
        return value, f"{type_name} [{n}]", "collection", n, n > 0
    if isinstance(obj, (types.FunctionType, types.BuiltinFunctionType, types.MethodType)):
        try:
            import inspect

            signature = str(inspect.signature(obj))
        except Exception:
            signature = "(...)"
        return f"{getattr(obj, '__name__', type_name)}{signature}", type_name, "function", 0, False
    if isinstance(obj, type):
        return f"<class '{obj.__module__}.{obj.__qualname__}'>", "type", "class", 0, False
    if _module_name(obj) == "plotly" and hasattr(obj, "to_plotly_json"):
        # Its repr is the whole figure as JSON: slow and no use here.
        traces = len(getattr(obj, "data", ()) or ())
        title = getattr(getattr(getattr(obj, "layout", None), "title", None), "text", None)
        value = f"{traces} trace{'s' if traces != 1 else ''}" + (f": {title}" if title else "")
        return value, f"plotly {type_name}", "other", 0, False
    # Any other object: its own __repr__, whose cost we can't bound. Variables.snapshot
    # describes such an object once, not after every cell (see REDESCRIBE).
    attrs = _attributes(obj)
    return repr(obj), type_name, "other", len(attrs), len(attrs) > 0


def _attributes(obj):
    try:
        names = vars(obj)
    except TypeError:
        return {}
    return {k: v for k, v in names.items() if not k.startswith("_")}


def _size(obj):
    """Bytes, cheaply: sys.getsizeof on a pandas object reads every string in it."""
    try:
        if _is_ndarray(obj):
            return int(obj.nbytes)
        if _module_name(obj) == "pandas" and hasattr(obj, "memory_usage"):
            usage = obj.memory_usage(deep=False)
            return int(usage.sum() if hasattr(usage, "sum") else usage)
        if _is_dataframe(obj) or _is_series(obj):
            return int(obj.estimated_size())  # polars
        return sys.getsizeof(obj)
    except Exception:
        return 0


def _viewable(obj):
    try:
        import krarkode_data

        return krarkode_data.viewable(obj)
    except Exception:
        return False


def view_title(path):
    """What a Data Explorer opened from Variables is called: df, or d[a] inside one."""
    return path[0] + "".join(f"[{key}]" for key in path[1:])


def variable(key, name, obj):
    try:
        value, display_type, kind, length, has_children = describe(obj)
    except Exception as err:  # a broken __repr__ mustn't break the side bar
        value, display_type, kind, length, has_children = f"<{type(err).__name__}>", type(obj).__name__, "other", 0, False
    value, truncated = _short(value)
    size = _size(obj)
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
        "has_viewer": _viewable(obj),
        "is_truncated": truncated,
        "updated_time": _now_ms(),
    }


def children(obj):
    """[(access_key, display name, value)] of a value's children, and how many there are."""
    if _is_dataframe(obj):
        cols = obj.columns[:MAX_CHILDREN]
        column = (lambda i, c: obj.iloc[:, i]) if hasattr(obj, "iloc") else (lambda i, c: obj[c])
        return [(str(i), str(c), column(i, c)) for i, c in enumerate(cols)], len(obj.columns)
    if _is_series(obj):
        index = list(obj.index[:MAX_CHILDREN])
        return [(str(i), str(k), obj.iloc[i]) for i, k in enumerate(index)], len(obj)
    if _is_ndarray(obj):
        return [(str(i), f"[{i}]", obj[i]) for i in range(min(len(obj), MAX_CHILDREN))], len(obj)
    if isinstance(obj, dict):
        items = itertools.islice(obj.items(), MAX_CHILDREN)
        return [(str(i), _item(k), v) for i, (k, v) in enumerate(items)], len(obj)
    if isinstance(obj, (list, tuple)):
        return [(str(i), f"[{i}]", v) for i, v in enumerate(obj[:MAX_CHILDREN])], len(obj)
    if isinstance(obj, (set, frozenset)):
        items = itertools.islice(obj, MAX_CHILDREN)
        return [(str(i), f"{{{i}}}", v) for i, v in enumerate(items)], len(obj)
    attrs = list(_attributes(obj).items())
    return [(k, k, v) for k, v in attrs[:MAX_CHILDREN]], len(attrs)


def _literal_key(key):
    """Whether a dict key's repr() is a Python literal that gives the same key back.
    Exact types only: a subclass's own __repr__ (an IntEnum's <Color.RED: 1>, or worse)
    never goes into generated code (krarkode-2ed124c-N1)."""
    if type(key) is tuple:
        return all(_literal_key(k) for k in key)
    if type(key) is float:
        return key == key and key not in (float("inf"), float("-inf"))
    return type(key) in (str, bytes, int, bool, type(None))


def access_expression(namespace, path):
    """Python code that reaches the value at path (Variables' access keys: positions for
    dict entries, list items and a table's columns or values, names for attributes), or
    "" when no expression does (a set member, a dict key without a literal):
    d['sales'], ints[2], o.table, df.iloc[:, 0] (krarkode-f1aedc5-F1)."""
    if not path or path[0] not in namespace:
        return ""
    obj, expr = namespace[path[0]], path[0]
    for key in path[1:]:
        found = [v for k, _, v in children(obj)[0] if k == key]
        if not found:
            return ""
        polars = _module_name(obj) == "polars"
        if _is_dataframe(obj):
            expr = f"{expr}.to_series({key})" if polars else f"{expr}.iloc[:, {key}]"
        elif _is_series(obj):
            expr = f"{expr}[{key}]" if polars else f"{expr}.iloc[{key}]"
        elif _is_ndarray(obj) or isinstance(obj, (list, tuple)):
            expr = f"{expr}[{key}]"
        elif isinstance(obj, dict):
            actual = next(itertools.islice(obj.keys(), int(key), None))
            if not _literal_key(actual):
                return ""
            expr = f"{expr}[{actual!r}]"
        elif isinstance(obj, (set, frozenset)):
            return ""
        elif key.isidentifier() and not keyword.iskeyword(key):
            expr = f"{expr}.{key}"
        else:
            return ""
        obj = found[0]
    return expr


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


# Values that can't change while bound to the same name (a new value is a new object),
# and objects of other types, whose __repr__ may be slow: described once, again only
# when the name is bound to another object. So an object's attributes changing in place
# shows on the next "list", not on the next cell.
REDESCRIBE_SKIP = (str, bytes, int, float, complex, bool, tuple, frozenset, range, type(None))


def _keep(description):
    return description["kind"] in ("other", "class", "function") or description["type_info"] in (
        t.__qualname__ for t in REDESCRIBE_SKIP
    )


class Variables:
    def __init__(self, shell, explorer=None):
        self.shell = shell
        self.explorer = explorer
        self.comms = []
        self.version = 0
        self.seen = {}
        # name -> (the object, its description), to skip describing it again: see _keep.
        self.described = {}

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

    def snapshot(self, fresh=False):
        """Every variable described; fresh: also those described before (see _keep)."""
        variables = {}
        described = {}
        for name, obj in self.names().items():
            kept = self.described.get(name)
            if not fresh and kept is not None and kept[0] is obj and _keep(kept[1]):
                variables[name] = kept[1]
            else:
                variables[name] = variable(name, name, obj)
            described[name] = (obj, variables[name])
        self.described = described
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
                variables = sorted(self.snapshot(fresh=True).values(), key=lambda v: v["display_name"].lower())
                result = {"variables": variables, "length": len(variables), "version": self.version}
            elif method == "inspect":
                path = [str(p) for p in params.get("path", [])]
                obj = resolve(self.shell.user_ns, path)
                kids, total = children(obj)
                result = {"children": [variable(k, n, v) for k, n, v in kids], "length": total}
            elif method == "view":
                path = [str(p) for p in params.get("path", [])]
                obj = resolve(self.shell.user_ns, path)
                if self.explorer is None:
                    raise RuntimeError("the Data Explorer didn't load in this session")
                self.explorer.view(obj, view_title(path), path, access_expression(self.shell.user_ns, path))
                result = None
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


class Ui:
    """The positron.ui comms: where show_html_file goes."""

    # Files the Viewer may still show (it keeps a few pages of history); older ones go,
    # as a loop showing figures would otherwise fill the disk (a Plotly file is ~5 MB).
    KEEP_FILES = 10

    def __init__(self):
        self.comms = []
        self.folder = None
        self.files = []

    def open(self, comm, _msg):
        self.comms.append(comm)
        comm.on_msg(lambda msg: self.on_msg(comm, msg))
        comm.on_close(lambda _msg: self.comms.remove(comm) if comm in self.comms else None)

    @staticmethod
    def on_msg(comm, msg):
        # Requests Ark answers (render settings and the like): nothing to do here.
        data = msg.get("content", {}).get("data", {}) or {}
        if data.get("id") is not None:
            comm.send({"jsonrpc": "2.0", "id": data["id"], "result": None})

    def show_html(self, html, title):
        """Writes html to a file of its own and shows it in the Viewer; False if no UI."""
        if not self.comms:
            return False
        import tempfile

        if self.folder is None:
            import atexit
            import shutil

            self.folder = tempfile.mkdtemp(prefix="krarkode-viewer-")
            atexit.register(shutil.rmtree, self.folder, True)
        fd, path = tempfile.mkstemp(suffix=".html", dir=self.folder)
        with open(fd, "w", encoding="utf-8") as f:
            f.write(html)
        self.files.append(path)
        while len(self.files) > self.KEEP_FILES:
            try:
                os.remove(self.files.pop(0))
            except OSError:
                pass
        event = {
            "jsonrpc": "2.0",
            "method": "show_html_file",
            "params": {"path": path, "title": title, "destination": "viewer", "height": 0},
        }
        for comm in list(self.comms):
            try:
                comm.send(event)
            except Exception:
                pass
        return True


def use_viewer_for_plotly(ui):
    """Once plotly is imported: fig.show() and a figure as a cell's value go to the Viewer."""
    pio = sys.modules.get("plotly.io")
    if pio is None or "krarkode" in pio.renderers:
        return
    try:
        from plotly.io._base_renderers import ExternalRenderer
    except Exception:
        return

    class ViewerRenderer(ExternalRenderer):
        def render(self, fig_dict):
            # plotly.js inlined: the Viewer may be offline, and this file is all it gets.
            html = pio.to_html(fig_dict, include_plotlyjs=True, full_html=True, default_width="100%", default_height="100%")
            if not ui.show_html(html, "Plotly"):
                print("krarkode: no Viewer connected for this figure", file=sys.stderr)

    pio.renderers["krarkode"] = ViewerRenderer()
    pio.renderers.default = "krarkode"


class _AfterImport:
    """A meta path finder that calls then() once module `name` has been imported."""

    def __init__(self, name, then):
        self.name = name
        self.then = then

    def find_spec(self, name, path, target=None):
        if name != self.name:
            return None
        for finder in sys.meta_path:
            if finder is self or not hasattr(finder, "find_spec"):
                continue
            spec = finder.find_spec(name, path, target)
            if spec is not None:
                break
        else:
            return None
        loader = spec.loader
        if loader is None or not hasattr(loader, "exec_module"):
            return spec
        run = loader.exec_module
        then = self.then

        def exec_module(module):
            run(module)
            try:
                then()
            except Exception:
                pass

        loader.exec_module = exec_module
        return spec


VEGA_LITE = "application/vnd.vegalite."
VEGA = "application/vnd.vega."
_SCRIPT = re.compile(r"<script\b", re.IGNORECASE)
_WEB_SRC = re.compile(r"\bsrc\s*=\s*[\"']?(https?:)?//", re.IGNORECASE)


def _scripts(html):
    """Each script tag's (attributes, code), in one pass over the HTML.

    Plain finds, not one regex over whole tags: those backtracked for ~50 s on a few
    hundred KB of malformed HTML (an unclosed "<script src=x" run, or "<script>" with
    no end tag), and this runs on every display (krarkode-1198ad6-N1). A script with no
    end tag runs to the end of the page, as in a browser.
    """
    low = html.lower()
    at = 0
    while True:
        start = low.find("<script", at)
        if start < 0:
            return
        end = low.find(">", start)
        if end < 0:
            yield html[start + 7:], ""
            return
        close = low.find("</script", end)
        if close < 0:
            yield html[start + 7:end], html[end + 1:]
            return
        yield html[start + 7:end], html[end + 1:close]
        at = close + 8
# Python's default repr ("<IPython.core.display.HTML object>"): not worth printing.
_DEFAULT_REPR = re.compile(r"^<[\w.]+ object( at 0x[0-9a-fA-F]+)?>$")
_WEB_URL = re.compile(r"(https?:)?//[a-z0-9.-]+\.[a-z]{2,}/", re.IGNORECASE)


def _page(body, title):
    return (
        "<!DOCTYPE html><html><head><meta charset='utf-8'>"
        f"<title>{title}</title></head><body>{body}</body></html>"
    )


def vega_html(data):
    """A standalone page for a Vega or Vega-Lite spec (Altair), or None if data has none."""
    key = next((k for k in data if k.startswith(VEGA_LITE) or k.startswith(VEGA)), None)
    if key is None:
        return None
    try:
        import vl_convert
    except ImportError:
        # The Viewer runs only inline scripts: Vega's JavaScript has to come with the page,
        # and vl-convert is what bundles it (Altair's own "inline" HTML needs it too).
        return _page(
            "<p style='font-family:sans-serif'>To show Altair (Vega-Lite) charts here, install "
            "<code>vl-convert-python</code> into this session's Python environment "
            "(<code>pip install vl-convert-python</code>), then show the chart again.</p>",
            "Altair",
        )
    spec = data[key]
    if key.startswith(VEGA_LITE):
        return vl_convert.vegalite_to_html(spec, bundle=True)
    return vl_convert.vega_to_html(spec, bundle=True)


def interactive_html(data):
    """Display HTML that runs scripts, all inline (so it works in the Viewer), else None.

    A pandas table (no script) stays text in the Console; a page that loads scripts from
    the web (folium) would be blocked by the Viewer's policy, so it stays too.
    """
    html = data.get("text/html")
    if not isinstance(html, str) or not _SCRIPT.search(html):
        return None
    for attrs, code in _scripts(html):
        if _WEB_SRC.search(attrs) or _WEB_URL.search(code):
            return None
    return html if html.lstrip().lower().startswith(("<!doctype", "<html")) else _page(html, "Output")


def route_to_viewer(ui, data):
    """Shows a display's interactive output in the Viewer: "chart" or "html" if it did
    (a Vega-Lite chart, or other HTML with scripts), else None."""
    if not ui.comms or not isinstance(data, dict):
        return None
    html = vega_html(data)
    if html is not None:
        return "chart" if ui.show_html(html, "Altair") else None
    html = interactive_html(data)
    if html is not None and ui.show_html(html, "Output"):
        return "html"
    return None


def console_text(kind, data):
    """What stays in the Console once output went to the Viewer: nothing for a chart (as
    for plots); for other HTML its own text repr, unless that is Python's default one
    (krarkode-1198ad6-N2)."""
    text = data.get("text/plain")
    if kind == "html" and isinstance(text, str) and not _DEFAULT_REPR.match(text.strip()):
        return {"text/plain": text}
    return {}


def use_viewer_for_displays(shell, ui):
    """display(x) and a cell's value: interactive output goes to the Viewer, and only
    its text (console_text) stays in the Console."""
    formatter = shell.display_formatter
    original = formatter.format

    def format(obj, include=None, exclude=None):
        data, metadata = original(obj, include=include, exclude=exclude)
        try:
            kind = route_to_viewer(ui, data)
            if kind:
                return console_text(kind, data), {}
        except Exception as err:
            print(f"krarkode: couldn't show this in the Viewer: {err}", file=sys.stderr)
        return data, metadata

    formatter.format = format


def use_viewer_for_altair():
    """Once altair is imported: its "mimetype" renderer, so charts come as a Vega-Lite
    spec (which vega_html bundles), not HTML that loads Vega from a CDN."""
    altair = sys.modules.get("altair")
    if altair is None or getattr(altair, "_krarkode", False):
        return
    try:
        if altair.renderers.active == "default":
            altair.renderers.enable("mimetype")
    except Exception:
        pass
    altair._krarkode = True


def use_viewer_for_bokeh(ui):
    """Once bokeh.io is imported: show() goes to the Viewer, as a page with BokehJS inlined.

    Bokeh's notebook mode is told to use our hook (there is no Jupyter front end here to
    run its own), so output_notebook() and show() both end up in the Viewer.
    """
    io = sys.modules.get("bokeh.io")
    if io is None or getattr(io, "_krarkode", False):
        return
    from bokeh.embed import file_html
    from bokeh.io.notebook import install_notebook_hook
    from bokeh.resources import INLINE

    def load(*_args, **_kwargs):
        return None

    def show_doc(obj, state, notebook_handle=None):
        if not ui.show_html(file_html(obj, INLINE, "Bokeh"), "Bokeh"):
            print("krarkode: no Viewer connected for this plot", file=sys.stderr)

    def show_app(*_args, **_kwargs):
        print("krarkode: Bokeh server apps don't show in the Viewer; run them with "
              "'bokeh serve' and open the port.", file=sys.stderr)

    install_notebook_hook("jupyter", load, show_doc, show_app, overwrite=True)
    io.output_notebook(hide_banner=True)
    io._krarkode = True


def view_magic(shell, explorer, line):
    """%view df: opens df (any expression giving a DataFrame or Series) in the Data
    Explorer. A plain variable name is followed: it updates after each cell."""
    expression = line.strip()
    if not expression:
        print("Usage: %view <DataFrame or Series>", file=sys.stderr)
        return
    obj = shell.ev(expression)
    follows = expression.isidentifier() and not keyword.iskeyword(expression) and expression in shell.user_ns
    explorer.view(obj, expression, [expression] if follows else None)


def load_ipython_extension(shell):
    explorer = None
    try:
        import krarkode_data

        explorer = krarkode_data.DataExplorer(shell)
        shell.kernel.comm_manager.register_target(krarkode_data.TARGET, explorer.capability)
        shell.register_magic_function(lambda line: view_magic(shell, explorer, line), "line", "view")
        shell.events.register(
            "post_run_cell", lambda *_a: explorer.post_run(lambda path: resolve(shell.user_ns, path))
        )
    except Exception as err:
        print("krarkode: no Data Explorer for this session:", err, file=sys.stderr)
    variables = Variables(shell, explorer)
    ui = Ui()
    shell.kernel.comm_manager.register_target(VARIABLES_TARGET, variables.open)
    shell.kernel.comm_manager.register_target(UI_TARGET, ui.open)
    # As soon as plotly.io or bokeh.io is imported (also mid-cell), and if it already was.
    sys.meta_path.insert(0, _AfterImport("plotly.io", lambda: use_viewer_for_plotly(ui)))
    sys.meta_path.insert(0, _AfterImport("bokeh.io", lambda: use_viewer_for_bokeh(ui)))
    sys.meta_path.insert(0, _AfterImport("altair", use_viewer_for_altair))
    use_viewer_for_plotly(ui)
    use_viewer_for_altair()
    use_viewer_for_bokeh(ui)
    use_viewer_for_displays(shell, ui)
    shell.events.register("post_run_cell", variables.post_run)
    shell._krarkode_variables = variables
    shell._krarkode_ui = ui
    shell._krarkode_explorer = explorer
