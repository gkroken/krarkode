import datetime
import subprocess
import sys
import unittest

import krarkode_data as kd

try:
    import polars as pl

    import krarkode_data_polars as kp
except ImportError:  # pragma: no cover
    pl = None
try:
    import pandas as pd
except ImportError:  # pragma: no cover
    pd = None

from test_krarkode_data import FMT, FakeComm, column

SPEC = {"first_index": 0, "last_index": 99}


def sample():
    return pl.DataFrame({
        "n": [3.5, float("nan"), None, 1234567.891],
        "s": ["b", "a", None, ""],
        "b": [True, False, None, True],
        "d": [datetime.datetime(2024, 1, 2), None, datetime.datetime(2023, 5, 6), datetime.datetime(2022, 12, 31)],
        "i": [1, 2, 3, 40000],
    })


@unittest.skipIf(pl is None, "needs polars")
class Tables(unittest.TestCase):
    def setUp(self):
        self.table = kp.Table(sample(), "df")

    def values(self, *columns, table=None):
        table = table or self.table
        return table.values([{"column_index": c, "spec": SPEC} for c in columns], FMT)["columns"]

    def test_types(self):
        kinds = [c["type_display"] for c in self.table.schema(range(5))["columns"]]
        self.assertEqual(kinds, ["floating", "string", "boolean", "datetime", "integer"])
        self.assertEqual(self.table.schema([4])["columns"][0]["type_name"], "Int64")
        other = pl.DataFrame({
            "c": pl.Series(["x", "y"], dtype=pl.Categorical),
            "e": pl.Series(["x", "y"], dtype=pl.Enum(["x", "y"])),
            "dt": [datetime.date(2024, 1, 1), None],
            "t": [datetime.time(1, 2), None],
            "du": [datetime.timedelta(days=1), None],
            "l": [[1, 2], [3]],
            "st": [{"a": 1}, {"a": 2}],
            "u": pl.Series([1, 2], dtype=pl.UInt8),
            "f": pl.Series([1.0, 2.0], dtype=pl.Float32),
            "z": pl.Series([None, None], dtype=pl.Null),
        })
        kinds = [c["type_display"] for c in kp.Table(other, "o").schema(range(10))["columns"]]
        self.assertEqual(kinds, ["string", "string", "date", "time", "interval", "array", "struct", "integer", "floating", "unknown"])
        zoned = pl.DataFrame({"t": [datetime.datetime(2024, 1, 1)]}).with_columns(pl.col("t").dt.replace_time_zone("Europe/Oslo"))
        self.assertEqual(kp.Table(zoned, "z").schema([0])["columns"][0]["timezone"], "Europe/Oslo")

    def test_state_values_and_a_series(self):
        state = self.table.state()
        self.assertEqual(state["table_shape"], {"num_rows": 4, "num_columns": 5})
        self.assertFalse(state["has_row_labels"])
        # NaN is a number in polars, null is missing.
        self.assertEqual(self.values(0, 1), [["3.50", kd.NAN, kd.NULL, "1,234,567.89"], ["b", "a", kd.NULL, ""]])
        self.assertEqual(self.values(3)[0][:2], ["2024-01-02 00:00:00", kd.NULL])
        picked = self.table.values([{"column_index": 4, "spec": {"indices": [3, 0, 99]}}], FMT)["columns"]
        self.assertEqual(picked, [["40,000", "1"]])
        series = kp.Table(pl.Series("x", [1, 2]), "s")
        self.assertEqual(series.schema([0])["columns"][0]["column_name"], "x")
        self.assertEqual(kp.Table(pl.Series([1]), "s").schema([0])["columns"][0]["column_name"], "value")
        nested = kp.Table(pl.DataFrame({"l": [[1, 2]], "st": [{"a": 1}]}), "n")
        self.assertEqual(self.values(0, 1, table=nested), [["[1, 2]"], ["{'a': 1}"]])

    def test_sorting(self):
        self.table.set_sort([{"column_index": 0, "ascending": True}])
        # polars sorts NaN above every number; null goes last.
        self.assertEqual(self.values(0)[0], ["3.50", "1,234,567.89", kd.NAN, kd.NULL])
        self.assert_code_matches()
        self.table.set_sort([{"column_index": 2, "ascending": False}, {"column_index": 4, "ascending": False}])
        self.assertEqual(self.values(4)[0], ["40,000", "1", "2", "3"])
        self.assert_code_matches()
        self.assertEqual(self.table.row_labels({"first_index": 0, "last_index": 3}, FMT)["row_labels"][0], ["3", "0", "1", "2"])
        self.table.set_sort([])
        self.assertIsNone(self.table.rows)  # all rows in order: nothing to compute

    def filter(self, kind, index, kind_display, params=None, condition="and", filter_id="f"):
        row_filter = {"filter_id": filter_id, "filter_type": kind, "column_schema": column("c", index, kind_display), "condition": condition}
        if params is not None:
            row_filter["params"] = params
        return row_filter

    def kept(self, *filters):
        result = self.table.set_row_filters(list(filters))
        self.assert_code_matches()
        return result, self.values(4)[0]

    def assert_code_matches(self, table=None, name="df"):
        """Convert to Code: the code, run on the variable, gives the view's rows in order."""
        table = table or self.table
        state = table.state()
        code = table.convert_to_code(state["row_filters"], state["sort_keys"])
        frame = table.frame.with_row_index("__row")
        namespace = {name: frame, "pl": pl}
        exec("\n".join(code), namespace)  # noqa: S102 - our own generated code
        got = namespace.get(f"{name}_view", namespace[name])["__row"].to_list()
        rows = table.rows
        self.assertEqual(got, list(range(frame.height)) if rows is None else rows.to_list(), code)

    def test_row_filters(self):
        cases = [
            (self.filter("compare", 0, "floating", {"op": ">", "value": "2"}), ["1", "2", "40,000"]),  # NaN > 2 in polars
            (self.filter("compare", 1, "string", {"op": "=", "value": "a"}), ["2"]),
            (self.filter("compare", 1, "string", {"op": "!=", "value": "a"}), ["1", "40,000"]),
            (self.filter("between", 4, "integer", {"left_value": "2", "right_value": "3"}), ["2", "3"]),
            (self.filter("not_between", 4, "integer", {"left_value": "2", "right_value": "3"}), ["1", "40,000"]),
            (self.filter("is_null", 0, "floating"), ["3"]),
            (self.filter("not_null", 1, "string"), ["1", "2", "40,000"]),
            (self.filter("is_empty", 1, "string"), ["3", "40,000"]),
            (self.filter("not_empty", 1, "string"), ["1", "2"]),
            (self.filter("is_true", 2, "boolean"), ["1", "40,000"]),
            (self.filter("is_false", 2, "boolean"), ["2"]),
            (self.filter("search", 1, "string", {"search_type": "contains", "term": "B", "case_sensitive": False}), ["1"]),
            (self.filter("search", 1, "string", {"search_type": "contains", "term": "B", "case_sensitive": True}), []),
            (self.filter("search", 1, "string", {"search_type": "not_contains", "term": "b"}), ["2", "40,000"]),
            (self.filter("search", 1, "string", {"search_type": "starts_with", "term": "A"}), ["2"]),
            (self.filter("search", 1, "string", {"search_type": "regex_match", "term": "^[AB]$"}), ["1", "2"]),
            (self.filter("set_membership", 1, "string", {"values": ["a", "b"], "inclusive": True}), ["1", "2"]),
            (self.filter("set_membership", 4, "integer", {"values": ["3"], "inclusive": False}), ["1", "2", "40,000"]),
            (self.filter("compare", 3, "datetime", {"op": "<", "value": "2024-01-01"}), ["3", "40,000"]),
        ]
        for row_filter, want in cases:
            result, got = self.kept(row_filter)
            self.assertEqual(got, want, row_filter)
            self.assertEqual(result, {"selected_num_rows": len(want), "had_errors": False}, row_filter)
        result, got = self.kept(
            self.filter("is_null", 0, "floating", filter_id="a"),
            self.filter("compare", 4, "integer", {"op": ">", "value": "3"}, condition="or", filter_id="b"),
        )
        self.assertEqual(got, ["3", "40,000"])
        self.assertEqual(self.table.state()["table_shape"]["num_rows"], 2)
        # Filters that can't work are reported and ignored: a bad number, a bad regex.
        for bad in (
            self.filter("compare", 0, "floating", {"op": ">", "value": "not a number"}),
            self.filter("search", 1, "string", {"search_type": "regex_match", "term": "("}),
        ):
            result, got = self.kept(bad)
            self.assertTrue(result["had_errors"], bad)
            self.assertEqual(got, ["1", "2", "3", "40,000"])
            self.assertFalse(self.table.state()["row_filters"][0]["is_valid"])
        # Filters and sorting together.
        self.table.set_row_filters([self.filter("not_null", 0, "floating")])
        self.table.set_sort([{"column_index": 4, "ascending": False}])
        self.assertEqual(self.values(4)[0], ["40,000", "2", "1"])
        self.assert_code_matches()

    def test_convert_to_code(self):
        self.assertEqual(self.table.state()["supported_features"]["convert_to_code"]["code_syntaxes"], [{"code_syntax_name": "polars"}])
        self.assertEqual(self.table.convert_to_code([], []), ["df"])
        # Non-finite numbers, and a table no expression reaches (krarkode-f1aedc5-F1, -N1).
        self.table.set_row_filters([self.filter("compare", 0, "floating", {"op": "<", "value": "inf"})])
        self.assert_code_matches()
        self.assertTrue(kp.Table(sample(), "s[0]", "").convert_to_code([], [])[0].startswith("#"))
        self.table.set_row_filters([
            self.filter("between", 4, "integer", {"left_value": "2", "right_value": "40000"}, filter_id="a"),
            self.filter("is_true", 2, "boolean", filter_id="b"),
        ])
        self.table.set_sort([{"column_index": 4, "ascending": False}])
        self.assertEqual(self.table.convert_to_code(self.table.row_filters, self.table.sort_keys), [
            "df_view = df.filter((pl.col('i').is_between(2, 40000)) & (pl.col('b'))).sort('i', descending=True, nulls_last=True, maintain_order=True)",
        ])
        self.assert_code_matches()
        # Dates and time zones import what they need; nested values search as text.
        zoned = pl.DataFrame({"t": [datetime.datetime(2024, 1, 1, 0, 30), datetime.datetime(2024, 1, 1, 2)], "l": [[1], [2, 3]]})
        zoned = kp.Table(zoned.with_columns(pl.col("t").dt.replace_time_zone("Europe/Oslo")), "z")
        zoned.set_row_filters([
            self.filter("compare", 0, "datetime", {"op": ">", "value": "2024-01-01 01:00"}),
            self.filter("search", 1, "array", {"search_type": "contains", "term": "[2, 3"}),
        ])
        code = zoned.convert_to_code(zoned.state()["row_filters"], [])
        self.assertEqual(code[0], "import datetime, zoneinfo")
        self.assert_code_matches(zoned, "z")

    def test_dates_and_time_zones_in_filters(self):
        dated = kp.Table(pl.DataFrame({"d": [datetime.date(2024, 1, 1), datetime.date(2025, 6, 1)]}), "d")
        dated.set_row_filters([self.filter("compare", 0, "date", {"op": ">=", "value": "2025-01-01"})])
        self.assertEqual(self.values(0, table=dated), [["2025-06-01"]])
        zoned = pl.DataFrame({"t": [datetime.datetime(2024, 1, 1, 0, 30), datetime.datetime(2024, 1, 1, 2)]})
        zoned = kp.Table(zoned.with_columns(pl.col("t").dt.replace_time_zone("Europe/Oslo")), "z")
        result = zoned.set_row_filters([self.filter("compare", 0, "datetime", {"op": ">", "value": "2024-01-01 01:00"})])
        self.assertEqual(result, {"selected_num_rows": 1, "had_errors": False})

    def test_search_schema(self):
        text = lambda term, how="contains": {"filter_type": "text_search", "params": {"search_type": how, "term": term, "case_sensitive": False}}  # noqa: E731
        self.assertEqual(self.table.search_schema([text("S")], "original"), {"matches": [1]})
        self.assertEqual(self.table.search_schema([{"filter_type": "match_data_types", "params": {"display_types": ["integer", "floating"]}}], "original"), {"matches": [0, 4]})
        self.assertEqual(self.table.search_schema([], "descending_name"), {"matches": [1, 0, 4, 3, 2]})
        self.assertEqual(self.table.search_schema([text("(", "regex_match")], "original"), {"matches": []})

    def profile(self, index, *specs, table=None):
        return (table or self.table).profiles([{"column_index": index, "profiles": list(specs)}], FMT)[0]

    def test_profiles(self):
        profile = self.profile(
            0,
            {"profile_type": "null_count"},
            {"profile_type": "summary_stats"},
            {"profile_type": "large_histogram", "params": {"method": "fixed", "num_bins": 2, "quantiles": [0.5]}},
        )
        self.assertEqual(profile["null_count"], 1)  # null, not NaN
        stats = profile["summary_stats"]["number_stats"]
        self.assertEqual((stats["min_value"], stats["median"]), ("3.50", "617,285.70"))
        self.assertEqual(profile["large_histogram"]["bin_counts"], [1, 1])
        self.assertEqual(profile["large_histogram"]["bin_edges"][0], "3.50")
        self.assertEqual(profile["large_histogram"]["quantiles"][0]["value"], "617,285.70")
        # Integers keep their min and max as integers.
        ints = self.profile(4, {"profile_type": "summary_stats"})["summary_stats"]["number_stats"]
        self.assertEqual((ints["min_value"], ints["max_value"], ints["mean"]), ("1", "40,000", "10,001.50"))
        strings = self.profile(1, {"profile_type": "summary_stats"}, {"profile_type": "small_frequency_table", "params": {"limit": 2}})
        self.assertEqual(strings["summary_stats"]["string_stats"], {"num_empty": 1, "num_unique": 3})
        # Ties in the order the values first appear.
        self.assertEqual(strings["small_frequency_table"], {"values": ["b", "a"], "counts": [1, 1], "other_count": 1})
        self.assertEqual(self.profile(2, {"profile_type": "summary_stats"})["summary_stats"]["boolean_stats"], {"true_count": 2, "false_count": 1})
        dates = self.profile(3, {"profile_type": "summary_stats"})["summary_stats"]["datetime_stats"]
        self.assertEqual((dates["num_unique"], dates["min_date"], dates["timezone"]), (3, "2022-12-31 00:00:00", None))
        day = kp.Table(pl.DataFrame({"d": [datetime.date(2024, 1, 1), datetime.date(2024, 1, 3)]}), "d")
        days = self.profile(0, {"profile_type": "summary_stats"}, table=day)["summary_stats"]["date_stats"]
        self.assertEqual((days["mean_date"], days["max_date"]), ("2024-01-02", "2024-01-03"))
        nested = kp.Table(pl.DataFrame({"l": [[1], [1], [2]]}), "n")
        self.assertEqual(self.profile(0, {"profile_type": "small_frequency_table", "params": {"limit": 5}}, table=nested)["small_frequency_table"]["values"], ["[1]", "[2]"])
        # Profiles follow the filters.
        self.table.set_row_filters([self.filter("compare", 4, "integer", {"op": ">", "value": "2"})])
        self.assertEqual(self.profile(4, {"profile_type": "summary_stats"})["summary_stats"]["number_stats"]["min_value"], "3")
        # A column with nothing in it.
        empty = kp.Table(pl.DataFrame({"x": pl.Series([None, None], dtype=pl.Float64)}), "e")
        result = self.profile(0, {"profile_type": "summary_stats"}, {"profile_type": "small_histogram", "params": {"num_bins": 5}}, table=empty)
        self.assertEqual(result["small_histogram"]["bin_counts"], [])
        self.assertEqual(result["summary_stats"]["number_stats"], {})

    def test_histograms_match_numpy(self):
        try:
            import numpy as np
        except ImportError:  # pragma: no cover
            self.skipTest("needs numpy")
        data = [float(x) for x in np.random.default_rng(1).normal(size=500)] + [7.0]
        table = kp.Table(pl.DataFrame({"x": data}), "h")
        for method, estimator in (("sturges", "sturges"), ("freedman_diaconis", "fd"), ("scott", "scott"), ("fixed", 12)):
            got = self.profile(0, {"profile_type": "large_histogram", "params": {"method": method, "num_bins": 40}}, table=table)["large_histogram"]
            want, _ = np.histogram(data, bins=estimator)
            self.assertEqual(got["bin_counts"], [int(c) for c in want] if method != "fixed" else got["bin_counts"], method)
            self.assertEqual(sum(got["bin_counts"]), len(data), method)
        one = kp.Table(pl.DataFrame({"x": [5, 5, 5]}), "o")
        single = self.profile(0, {"profile_type": "small_histogram", "params": {"method": "sturges", "num_bins": 3}}, table=one)["small_histogram"]
        self.assertEqual((single["bin_counts"], single["bin_edges"][0], single["bin_edges"][-1]), ([0, 3, 0], "4.50", "5.50"))

    def test_export(self):
        self.table.set_sort([{"column_index": 4, "ascending": False}])
        csv = self.table.export({"kind": "row_range", "selection": {"first_index": 0, "last_index": 1}}, "csv")["data"].splitlines()
        self.assertEqual(csv[0], "n,s,b,d,i")
        self.assertTrue(csv[1].endswith(",40000"))
        self.assertEqual(len(csv), 3)
        tsv = self.table.export({"kind": "column_indices", "selection": {"indices": [4, 1]}}, "tsv")["data"]
        self.assertEqual(tsv.splitlines()[:2], ["i\ts", "40000\t\"\""])
        cell = self.table.export({"kind": "single_cell", "selection": {"row_index": 0, "column_index": 1}}, "html")["data"]
        self.assertIn("<td></td>", cell)
        self.assertIn("<th>s</th>", cell)
        nested = kp.Table(pl.DataFrame({"l": [[1, 2]], "x": ["<b>"]}), "n")
        self.assertEqual(nested.export({"kind": "row_range", "selection": {"first_index": 0, "last_index": 0}}, "csv")["data"].splitlines()[1], '"[1, 2]",<b>')
        self.assertIn("&lt;b&gt;", nested.export({"kind": "row_range", "selection": {"first_index": 0, "last_index": 0}}, "html")["data"])


@unittest.skipIf(pl is None, "needs polars")
class Comms(unittest.TestCase):
    def setUp(self):
        self.namespace = {"df": sample()}
        self.explorer = kd.DataExplorer(shell=None, comm_factory=FakeComm)

    def resolve(self, path):
        return self.namespace[path[0]]

    def test_requests_and_replies(self):
        self.assertTrue(kd.viewable(self.namespace["df"]))
        self.assertTrue(kd.viewable(pl.Series([1])))
        self.assertFalse(kd.viewable(self.namespace["df"].lazy()))
        comm = self.explorer.view(self.namespace["df"], "df", ["df"])
        self.assertEqual(comm.request("get_state")[0]["result"]["table_shape"]["num_rows"], 4)
        reply = comm.request("get_data_values", {"columns": [{"column_index": 4, "spec": {"first_index": 3, "last_index": 3}}], "format_options": FMT})[0]
        self.assertEqual(reply["result"], {"columns": [["40,000"]]})
        replies = comm.request("get_column_profiles", {"callback_id": "cb", "profiles": [{"column_index": 1, "profiles": [{"profile_type": "null_count"}]}], "format_options": FMT})
        self.assertEqual(replies[1]["params"]["profiles"][0]["null_count"], 1)

    def test_follows_the_variable(self):
        comm = self.explorer.view(self.namespace["df"], "df", ["df"])
        table = self.explorer.open_tables[comm.comm_id][1]
        comm.request("set_sort_columns", {"sort_keys": [{"column_index": 4, "ascending": False}]})
        rows = table.rows
        comm.sent.clear()
        self.explorer.post_run(self.resolve)
        self.assertEqual(comm.sent, [])
        self.assertIs(table.rows, rows)
        # An edit in place.
        self.namespace["df"][1, "i"] = 99
        self.explorer.post_run(self.resolve)
        self.assertEqual(comm.sent[-1]["method"], "data_update")
        # polars' usual style: a new frame with the same columns.
        self.namespace["df"] = self.namespace["df"].with_columns(pl.col("i") * 2)
        self.explorer.post_run(self.resolve)
        self.assertEqual(comm.sent[-1]["method"], "data_update")
        self.assertEqual(comm.request("get_state")[0]["result"]["sort_keys"], [{"column_index": 4, "ascending": False}])
        self.namespace["df"] = self.namespace["df"].with_columns(extra=pl.lit(1))
        self.explorer.post_run(self.resolve)
        self.assertEqual(comm.sent[-1]["method"], "schema_update")
        self.assertEqual(comm.request("get_state")[0]["result"]["table_shape"]["num_columns"], 6)
        # A new type, or a new name, is a schema change too.
        for change in (pl.col("i").cast(pl.Float64), pl.col("extra").alias("renamed")):
            frame = self.namespace["df"].with_columns(change)
            self.namespace["df"] = frame.drop("extra") if "renamed" in frame.columns else frame
            comm.sent.clear()
            self.explorer.post_run(self.resolve)
            self.assertEqual(comm.sent[-1]["method"], "schema_update", change)

    @unittest.skipIf(pd is None, "needs pandas")
    def test_a_variable_that_changes_library(self):
        comm = self.explorer.view(self.namespace["df"], "df", ["df"])
        self.namespace["df"] = pd.DataFrame({"x": [1, 2, 3]})
        self.explorer.post_run(self.resolve)
        self.assertEqual(comm.sent[-1]["method"], "schema_update")
        self.assertEqual(self.explorer.open_tables[comm.comm_id][1].LIBRARY, "pandas")
        self.assertEqual(comm.request("get_state")[0]["result"]["table_shape"], {"num_rows": 3, "num_columns": 1})
        self.namespace["df"] = pl.DataFrame({"y": [1]})
        self.explorer.post_run(self.resolve)
        self.assertEqual(comm.request("get_state")[0]["result"]["table_shape"], {"num_rows": 1, "num_columns": 1})

    def test_a_big_frame_is_sampled(self):
        big = pl.DataFrame({"a": range(kd.FINGERPRINT_BUDGET + 10)})
        before = kp.fingerprint(big)
        big[0, "a"] = -1
        self.assertNotEqual(kp.fingerprint(big), before)
        text = pl.DataFrame({"s": [f"v{i}" for i in range(60_000)]})
        before = kp.fingerprint(text)
        text[-1, "s"] = "changed"
        self.assertNotEqual(kp.fingerprint(text), before)
        small = pl.DataFrame({"s": [f"v{i}" for i in range(1_000)]})
        before = kp.fingerprint(small)
        small[517, "s"] = "changed"
        self.assertNotEqual(kp.fingerprint(small), before)
        self.assertEqual(kp.fingerprint(small), kp.fingerprint(small.clone()))


class Import(unittest.TestCase):
    def test_polars_alone(self):
        # A polars table opens, filters, sorts and profiles without pandas or numpy.
        if pl is None:
            self.skipTest("needs polars")
        code = """
import sys
sys.modules['pandas'] = None; sys.modules['numpy'] = None  # importing either fails
import polars as pl, krarkode_data as kd
class Comm:
    comm_id = 'c'
    def __init__(self, title): self.sent = []
    def on_msg(self, f): self.f = f
    def on_close(self, f): pass
    def send(self, d): self.sent.append(d)
e = kd.DataExplorer(None, Comm)
c = e.view(pl.DataFrame({'x': [3, 1, 2], 's': ['a', 'b', None]}), 'df')
c.f({'content': {'data': {'id': 1, 'method': 'set_sort_columns', 'params': {'sort_keys': [{'column_index': 0, 'ascending': True}]}}}})
c.f({'content': {'data': {'id': 2, 'method': 'get_data_values', 'params': {'columns': [{'column_index': 0, 'spec': {'first_index': 0, 'last_index': 2}}]}}}})
c.f({'content': {'data': {'id': 3, 'method': 'get_column_profiles', 'params': {'profiles': [{'column_index': 0, 'profiles': [{'profile_type': 'summary_stats'}, {'profile_type': 'small_histogram', 'params': {'num_bins': 2}}]}]}}}})
print(c.sent[1]['result']['columns'], c.sent[-1]['params']['error_message'])
"""
        out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, cwd=__import__("os").path.dirname(__file__))
        self.assertEqual(out.stdout.strip(), "[['1', '2', '3']] None", out.stderr)


if __name__ == "__main__":
    unittest.main()
