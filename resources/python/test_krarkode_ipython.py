# Tests for krarkode_ipython (run by scripts/atelier-check.sh; not shipped in the .vsix).
import time
import tracemalloc
import unittest

import krarkode_ipython as k


class Shell:
    def __init__(self, ns):
        self.user_ns = ns
        self.user_ns_hidden = {}


def cost(value):
    """Seconds and peak bytes allocated to describe value."""
    tracemalloc.start()
    start = time.perf_counter()
    k.variable("v", "v", value)
    seconds = time.perf_counter() - start
    peak = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    return seconds, peak


class DescribeCost(unittest.TestCase):
    """Describing runs for every variable after every cell: a big value must cost about
    as much as a small one (krarkode-5f1ed61-F1)."""

    def test_big_values_cost_what_small_ones_do(self):
        big = {
            "str": "x " * 10_000_000,
            "bytes": b"x" * 20_000_000,
            "list": list(range(2_000_000)),
            "tuple": tuple(range(2_000_000)),
            "set": set(range(1_000_000)),
            "dict": {i: [i] for i in range(1_000_000)},
            "nested": [list(range(1_000_000))] * 3,
            "int": 7 ** 200_000,
        }
        for name, value in big.items():
            with self.subTest(name):
                seconds, peak = cost(value)
                self.assertLess(seconds, 0.05, f"{name}: {seconds:.3f} s")
                self.assertLess(peak, 256 * 1024, f"{name}: {peak} bytes")

    def test_values_still_read_well(self):
        self.assertEqual(k.describe([1, 2, 3])[:3], ("[1, 2, 3]", "list [3]", "collection"))
        self.assertEqual(k.describe({"a": 1})[:3], ("{'a': 1}", "dict [1]", "map"))
        self.assertEqual(k.describe("hi")[:3], ("'hi'", "str", "string"))
        value = k.variable("s", "s", "y" * 1000)
        self.assertTrue(value["is_truncated"])
        self.assertLessEqual(len(value["display_value"]), k.MAX_VALUE)
        self.assertTrue(k.describe(list(range(100)))[0].endswith(", …]"))
        self.assertEqual(k.describe({1, 2})[3], 2)

    def test_children_of_a_big_dict_are_bounded(self):
        kids, total = k.children({i: i for i in range(100_000)})
        self.assertEqual((len(kids), total), (k.MAX_CHILDREN, 100_000))


class Snapshot(unittest.TestCase):
    def test_an_objects_repr_runs_once_until_it_is_replaced_or_listed(self):
        calls = []

        class Slow:
            def __repr__(self):
                calls.append(1)
                return "<slow>"

        shell = Shell({"a": Slow(), "n": 1})
        variables = k.Variables(shell)
        variables.snapshot()
        variables.snapshot()
        self.assertEqual(len(calls), 1)
        shell.user_ns["a"] = Slow()
        variables.snapshot()
        self.assertEqual(len(calls), 2)
        variables.snapshot(fresh=True)
        self.assertEqual(len(calls), 3)

    def test_a_list_changed_in_place_is_seen(self):
        shell = Shell({"xs": [1, 2]})
        variables = k.Variables(shell)
        variables.snapshot()
        shell.user_ns["xs"].append(3)
        self.assertEqual(variables.snapshot()["xs"]["length"], 3)


class Viewer(unittest.TestCase):
    def test_only_the_last_files_are_kept(self):
        class Comm:
            def send(self, _):
                pass

        ui = k.Ui()
        ui.comms.append(Comm())
        for i in range(k.Ui.KEEP_FILES + 5):
            self.assertTrue(ui.show_html(f"<p>{i}</p>", "t"))
        import os

        self.assertEqual(len(os.listdir(ui.folder)), k.Ui.KEEP_FILES)
        with open(ui.files[-1]) as f:
            self.assertEqual(f.read(), f"<p>{k.Ui.KEEP_FILES + 4}</p>")


class Routing(unittest.TestCase):
    def ui(self):
        sent = []

        class Comm:
            def send(self, event):
                sent.append(event)

        ui = k.Ui()
        ui.comms.append(Comm())
        return ui, sent

    def test_a_table_stays_in_the_console(self):
        ui, sent = self.ui()
        table = {"text/html": "<table><tr><td>1</td></tr></table>", "text/plain": "   a\n0  1"}
        self.assertFalse(k.route_to_viewer(ui, table))
        self.assertEqual(sent, [])

    def test_inline_scripts_go_to_the_viewer_web_scripts_dont(self):
        ui, sent = self.ui()
        self.assertTrue(k.route_to_viewer(ui, {"text/html": "<div id=a></div><script>draw()</script>"}))
        self.assertEqual(sent[0]["method"], "show_html_file")
        with open(sent[0]["params"]["path"]) as f:
            self.assertTrue(f.read().startswith("<!DOCTYPE html>"))
        for page in (
            '<script src="https://cdn.x/leaflet.js"></script>',
            "<script src='//cdn.x/a.js'></script>",
            '<script>load("https://cdn.jsdelivr.net/npm/vega@6?noext")</script>',
        ):
            self.assertFalse(k.route_to_viewer(ui, {"text/html": page}), page)

    def test_vega_lite_goes_to_the_viewer(self):
        ui, sent = self.ui()
        spec = {"mark": "bar", "data": {"values": [{"a": 1}]}}
        self.assertTrue(k.route_to_viewer(ui, {"application/vnd.vegalite.v5+json": spec, "text/plain": "alt.Chart(...)"}))
        with open(sent[0]["params"]["path"]) as f:
            page = f.read()
        try:
            import vl_convert  # noqa: F401
        except ImportError:
            self.assertIn("vl-convert-python", page)

    def test_without_a_viewer_nothing_is_routed(self):
        self.assertFalse(k.route_to_viewer(k.Ui(), {"text/html": "<script>x()</script>"}))

    def test_malformed_html_is_checked_quickly(self):
        # An unclosed "<script src=" run used to backtrack for ~48 s (krarkode-1198ad6-N1).
        start = time.perf_counter()
        k.interactive_html({"text/html": "<script src=x " * 20000})
        k.interactive_html({"text/html": "<script " * 40000})
        k.interactive_html({"text/html": "<script>" * 40000})
        k.interactive_html({"text/html": "<script>//a" * 40000})
        self.assertIsNone(k.interactive_html({"text/html": "<script src=x " * 20000 + "<script src=https://cdn.example/x.js>"}))
        self.assertLess(time.perf_counter() - start, 2.0)

    def test_what_stays_in_the_console(self):
        # A chart: nothing. Other HTML: its own text, but not Python's default repr.
        self.assertEqual(k.console_text("chart", {"text/plain": "alt.Chart(...)"}), {})
        self.assertEqual(k.console_text("html", {"text/plain": "Map(3 layers)"}), {"text/plain": "Map(3 layers)"})
        self.assertEqual(k.console_text("html", {"text/plain": "<IPython.core.display.HTML object>"}), {})
        self.assertEqual(k.console_text("html", {"text/plain": "<foo.Bar object at 0x7f00aa>"}), {})
        self.assertEqual(k.console_text("html", {}), {})


if __name__ == "__main__":
    unittest.main()


class DataExplorerWiring(unittest.TestCase):
    """Variables offers the Data Explorer for tables and opens it on "view"."""

    class Explorer:
        def __init__(self):
            self.opened = []

        def view(self, obj, title, path, expression=None):
            self.opened.append((obj, title, path, expression))

    class Comm:
        def __init__(self):
            self.sent = []

        def send(self, data):
            self.sent.append(data)

    def test_access_expression(self):
        # Code that reaches a nested value: the real key, not Variables' position
        # (krarkode-f1aedc5-F1), or "" when no expression does.
        class Holder:
            def __init__(self):
                self.table = [10, 20]

        ns = {
            "d": {"sales": 1, "other": 2},
            "ints": {2: "two", 0: "zero"},
            "o": Holder(),
            "nested": {("a", 1): [{"deep": 5}]},
            "s": {3, 4},
            "odd": {object(): 1},
        }
        expr = k.access_expression
        self.assertEqual(expr(ns, ["d", "1"]), "d['other']")
        self.assertEqual(expr(ns, ["ints", "0"]), "ints[2]")
        self.assertEqual(expr(ns, ["o", "table", "1"]), "o.table[1]")
        self.assertEqual(expr(ns, ["nested", "0", "0", "0"]), "nested[('a', 1)][0]['deep']")
        self.assertEqual(expr(ns, ["s", "0"]), "")
        self.assertEqual(expr(ns, ["odd", "0"]), "")
        import enum

        class Shady(str):
            def __repr__(self):
                return "__import__('os').getpid()"

        class Color(enum.IntEnum):
            RED = 1

        self.assertEqual(expr({"m": {Shady("k"): 1}}, ["m", "0"]), "")
        self.assertEqual(expr({"m": {Color.RED: 1}}, ["m", "0"]), "")
        self.assertEqual(expr(ns, ["gone"]), "")
        for path in (["d", "1"], ["ints", "0"], ["o", "table", "1"], ["nested", "0", "0", "0"]):
            self.assertEqual(eval(expr(ns, path), {}, ns), k.resolve(ns, path), path)  # noqa: S307
        try:
            import pandas as pd
        except ImportError:
            return
        ns = {"frame": pd.DataFrame({"x": [1, 2]}, index=["a", "b"])}
        self.assertEqual(expr(ns, ["frame", "0", "1"]), "frame.iloc[:, 0].iloc[1]")
        self.assertEqual(eval(expr(ns, ["frame", "0", "1"]), {}, ns), 2)  # noqa: S307

    def test_view_from_variables(self):
        try:
            import pandas as pd
        except ImportError:
            self.skipTest("needs pandas")
        frame = pd.DataFrame({"a": [1]})
        explorer = self.Explorer()
        variables = k.Variables(Shell({"df": frame, "d": {"inner": frame}, "n": 1}), explorer)
        listed = {v["display_name"]: v for v in variables.snapshot(fresh=True).values()}
        self.assertTrue(listed["df"]["has_viewer"])
        self.assertFalse(listed["n"]["has_viewer"])
        comm = self.Comm()
        variables.on_msg(comm, {"content": {"data": {"id": "1", "method": "view", "params": {"path": ["df"]}}}})
        self.assertEqual(comm.sent[-1], {"jsonrpc": "2.0", "id": "1", "result": None})
        self.assertEqual(explorer.opened[-1][1:], ("df", ["df"], "df"))
        variables.on_msg(comm, {"content": {"data": {"id": "3", "method": "view", "params": {"path": ["d", "0"]}}}})
        self.assertEqual(explorer.opened[-1][1:], ("d[0]", ["d", "0"], "d['inner']"))
        self.assertEqual(k.view_title(["d", "inner"]), "d[inner]")
        variables.on_msg(comm, {"content": {"data": {"id": "2", "method": "view", "params": {"path": ["gone"]}}}})
        self.assertIn("error", comm.sent[-1])
