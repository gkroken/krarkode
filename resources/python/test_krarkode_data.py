import datetime
import subprocess
import sys
import unittest

import krarkode_data as kd

try:
    import numpy as np
    import pandas as pd
except ImportError:  # pragma: no cover
    pd = None

FMT = {"large_num_digits": 2, "small_num_digits": 4, "max_integral_digits": 7, "max_value_length": 100, "thousands_sep": ","}


class FakeComm:
    count = 0

    def __init__(self, title):
        FakeComm.count += 1
        self.comm_id = f"c{FakeComm.count}"
        self.title = title
        self.sent = []
        self.closed = False
        self._on_msg = None

    def on_msg(self, callback):
        self._on_msg = callback

    def on_close(self, callback):
        self._on_close = callback

    def send(self, data):
        self.sent.append(data)

    def close(self):
        self.closed = True

    def request(self, method, params=None, request_id="r1"):
        data = {"jsonrpc": "2.0", "id": request_id, "method": method}
        if params is not None:
            data["params"] = params
        self.sent.clear()
        self._on_msg({"content": {"data": data}})
        return self.sent


def sample():
    return pd.DataFrame({
        "n": [3.5, np.nan, 1.0, 1234567.891],
        "s": ["b", "a", None, ""],
        "b": [True, False, None, True],
        "d": pd.to_datetime(["2024-01-02", None, "2023-05-06", "2022-12-31"]),
        "i": [1, 2, 3, 40000],
    })


def column(name, index, kind):
    return {"column_name": name, "column_index": index, "type_name": "x", "type_display": kind}


@unittest.skipIf(pd is None, "needs pandas")
class Values(unittest.TestCase):
    def setUp(self):
        kd.load()

    def test_types(self):
        frame = sample()
        kinds = [kd.column_schema(frame, i)["type_display"] for i in range(frame.shape[1])]
        self.assertEqual(kinds, ["floating", "string", "boolean", "datetime", "integer"])
        self.assertEqual(kd.display_type(pd.Series(pd.Categorical(["x", "y"]))), "string")
        self.assertEqual(kd.display_type(pd.Series([datetime.date(2024, 1, 1)])), "date")
        self.assertEqual(kd.display_type(pd.Series([{"a": 1}])), "object")
        tz = pd.DataFrame({"t": pd.to_datetime(["2024-01-01"]).tz_localize("Europe/Oslo")})
        self.assertEqual(kd.column_schema(tz, 0)["timezone"], "Europe/Oslo")

    def test_formatting(self):
        f = lambda v: kd.format_value(v, FMT)  # noqa: E731
        self.assertEqual(f(3.5), "3.50")
        self.assertEqual(f(1234567.891), "1,234,567.89")
        self.assertEqual(f(12345678.0), "1.23e+07")
        self.assertEqual(f(0.000012), "1.2000e-05")
        self.assertEqual(f(0.25), "0.2500")
        self.assertEqual(f(0.0), "0.00")
        self.assertEqual(f(-1234.5), "-1,234.50")
        self.assertEqual(f(40000), "40,000")
        self.assertEqual(f(np.int64(7)), "7")
        self.assertEqual(f(True), "True")
        self.assertEqual(f(float("nan")), kd.NAN)
        self.assertEqual(f(float("inf")), kd.INF)
        self.assertEqual(f(float("-inf")), kd.NEG_INF)
        self.assertEqual(f(None), kd.NONE)
        self.assertEqual(f(pd.NA), kd.NA)
        self.assertEqual(f(pd.NaT), kd.NAT)
        self.assertEqual(f("x" * 500), "x" * 100)

        class Broken:
            def __str__(self):
                raise ValueError("no")

        self.assertEqual(f(Broken()), "<ValueError>")


@unittest.skipIf(pd is None, "needs pandas")
class Tables(unittest.TestCase):
    def setUp(self):
        kd.load()
        self.table = kd.Table(sample(), "df")

    def values(self, *columns):
        spec = {"first_index": 0, "last_index": 99}
        return self.table.values([{"column_index": c, "spec": spec} for c in columns], FMT)["columns"]

    def test_state_and_schema(self):
        state = self.table.state()
        self.assertEqual(state["display_name"], "df")
        self.assertEqual(state["table_shape"], {"num_rows": 4, "num_columns": 5})
        self.assertFalse(state["has_row_labels"])
        self.assertEqual(state["supported_features"]["set_sort_columns"]["support_status"], "supported")
        self.assertTrue(kd.Table(sample().set_index("s"), "x").state()["has_row_labels"])
        names = [c["column_name"] for c in self.table.schema([0, 4, 9])["columns"]]
        self.assertEqual(names, ["n", "i"])

    def test_values_and_selections(self):
        self.assertEqual(self.values(0, 1), [["3.50", kd.NAN, "1.00", "1,234,567.89"], ["b", "a", kd.NONE, ""]])
        picked = self.table.values([{"column_index": 4, "spec": {"indices": [3, 0, 99]}}], FMT)["columns"]
        self.assertEqual(picked, [["40,000", "1"]])
        self.assertEqual(self.values(3)[0][:2], ["2024-01-02 00:00:00", kd.NAT])

    def test_series_and_row_labels(self):
        table = kd.Table(pd.Series([1, 2], index=["a", "b"], name="x"), "s")
        self.assertEqual(table.schema([0])["columns"][0]["column_name"], "x")
        self.assertEqual(table.row_labels({"first_index": 0, "last_index": 1}, FMT), {"row_labels": [["a", "b"]]})
        self.assertEqual(kd.Table(pd.Series([1]), "s").schema([0])["columns"][0]["column_name"], "value")

    def test_sorting(self):
        self.table.set_sort([{"column_index": 0, "ascending": True}])
        self.assertEqual(self.values(0)[0], ["1.00", "3.50", "1,234,567.89", kd.NAN])  # missing last
        self.assert_code_matches()
        self.table.set_sort([{"column_index": 2, "ascending": False}, {"column_index": 4, "ascending": False}])
        self.assertEqual(self.values(4)[0], ["40,000", "1", "2", "3"])
        self.assert_code_matches()
        self.assertEqual(self.table.row_labels({"first_index": 0, "last_index": 3}, FMT)["row_labels"][0], ["3", "0", "1", "2"])
        mixed = kd.Table(pd.DataFrame({"m": [3, "a", 1.5]}), "m")
        mixed.set_sort([{"column_index": 0, "ascending": True}])
        self.assertEqual(mixed.values([{"column_index": 0, "spec": {"first_index": 0, "last_index": 2}}], FMT)["columns"][0], ["1.50", "3", "a"])

    def filter(self, kind, index, kind_display, params=None, condition="and", filter_id="f"):
        row_filter = {"filter_id": filter_id, "filter_type": kind, "column_schema": column("c", index, kind_display), "condition": condition}
        if params is not None:
            row_filter["params"] = params
        return row_filter

    def kept(self, *filters):
        result = self.table.set_row_filters(list(filters))
        self.assert_code_matches()
        return result, self.values(4)[0]

    def assert_code_matches(self, table=None):
        """Convert to Code: the code, run on the variable, gives the view's rows in order."""
        table = table or self.table
        state = table.state()
        code = table.convert_to_code(state["row_filters"], state["sort_keys"])
        namespace = {"df": table.frame, "pd": pd, "np": np}
        exec("\n".join(code), namespace)  # noqa: S102 - our own generated code
        got = namespace.get("df_view", namespace["df"])
        want = table.frame.iloc[table.rows]
        self.assertEqual(list(got.index), list(want.index), code)

    def test_row_filters(self):
        cases = [
            (self.filter("compare", 0, "floating", {"op": ">", "value": "2"}), ["1", "40,000"]),
            (self.filter("compare", 1, "string", {"op": "=", "value": "a"}), ["2"]),
            (self.filter("compare", 1, "string", {"op": "!=", "value": "a"}), ["1", "40,000"]),
            (self.filter("between", 4, "integer", {"left_value": "2", "right_value": "3"}), ["2", "3"]),
            (self.filter("not_between", 4, "integer", {"left_value": "2", "right_value": "3"}), ["1", "40,000"]),
            (self.filter("is_null", 0, "floating"), ["2"]),
            (self.filter("not_null", 1, "string"), ["1", "2", "40,000"]),
            (self.filter("is_empty", 1, "string"), ["3", "40,000"]),
            (self.filter("not_empty", 1, "string"), ["1", "2"]),
            (self.filter("is_true", 2, "boolean"), ["1", "40,000"]),
            (self.filter("is_false", 2, "boolean"), ["2"]),
            (self.filter("search", 1, "string", {"search_type": "contains", "term": "B", "case_sensitive": False}), ["1"]),
            (self.filter("search", 1, "string", {"search_type": "contains", "term": "B", "case_sensitive": True}), []),
            (self.filter("search", 1, "string", {"search_type": "regex_match", "term": "^[ab]$"}), ["1", "2"]),
            (self.filter("set_membership", 1, "string", {"values": ["a", "b"], "inclusive": True}), ["1", "2"]),
            (self.filter("set_membership", 4, "integer", {"values": ["3"], "inclusive": False}), ["1", "2", "40,000"]),
            (self.filter("compare", 3, "datetime", {"op": "<", "value": "2024-01-01"}), ["3", "40,000"]),
        ]
        for row_filter, want in cases:
            result, got = self.kept(row_filter)
            self.assertEqual(got, want, row_filter)
            self.assertEqual(result, {"selected_num_rows": len(want), "had_errors": False}, row_filter)
        # Conditions combine left to right; the state reports the filters.
        result, got = self.kept(
            self.filter("is_null", 0, "floating", filter_id="a"),
            self.filter("compare", 4, "integer", {"op": ">", "value": "3"}, condition="or", filter_id="b"),
        )
        self.assertEqual(got, ["2", "40,000"])
        self.assertEqual([f["filter_id"] for f in self.table.state()["row_filters"]], ["a", "b"])
        self.assertEqual(self.table.state()["table_shape"]["num_rows"], 2)
        # A filter that can't work is reported and ignored.
        result, got = self.kept(self.filter("compare", 0, "floating", {"op": ">", "value": "not a number"}))
        self.assertTrue(result["had_errors"])
        self.assertEqual(got, ["1", "2", "3", "40,000"])
        self.assertFalse(self.table.state()["row_filters"][0]["is_valid"])
        # Filters and sorting together.
        self.table.set_row_filters([self.filter("not_null", 0, "floating")])
        self.table.set_sort([{"column_index": 4, "ascending": False}])
        self.assertEqual(self.values(4)[0], ["40,000", "3", "1"])
        self.assert_code_matches()

    def test_convert_to_code(self):
        self.assertEqual(self.table.state()["supported_features"]["convert_to_code"], {"support_status": "supported", "code_syntaxes": [{"code_syntax_name": "pandas"}]})
        self.assertEqual(self.table.convert_to_code([], []), ["df"])
        self.table.set_row_filters([
            self.filter("compare", 0, "floating", {"op": ">", "value": "2"}, filter_id="a"),
            self.filter("search", 1, "string", {"search_type": "contains", "term": "B"}, condition="or", filter_id="b"),
        ])
        self.table.set_sort([{"column_index": 4, "ascending": False}])
        self.assertEqual(self.table.convert_to_code(self.table.row_filters, self.table.sort_keys), [
            "filter_mask = (df['n'] > 2) | (df['s'].str.lower().str.contains('b', regex=False, na=False) & df['s'].notna())",
            "df_view = df[filter_mask].sort_values(by='i', ascending=False, kind='stable', na_position='last')",
        ])
        self.assert_code_matches()
        # Non-finite numbers are code, not bare names (krarkode-f1aedc5-N1).
        self.assertEqual(kd._number_literal("inf"), "float('inf')")
        self.assertEqual(kd._number_literal("-Infinity"), "float('-inf')")
        self.assertEqual(kd._number_literal("nan"), "float('nan')")
        self.table.set_row_filters([self.filter("compare", 0, "floating", {"op": "<", "value": "inf"})])
        self.table.set_sort([])
        self.assert_code_matches()
        # A table opened from inside another value refers to it by its real key
        # (krarkode-f1aedc5-F1), or says no expression reaches it.
        holder = {2: sample(), 0: sample().head(1)}
        nested = kd.Table(holder[2], "ints[0]", "ints[2]")
        nested.set_sort([{"column_index": 4, "ascending": False}])
        code = nested.convert_to_code([], nested.sort_keys)
        namespace = {"ints": holder}
        exec("\n".join(code), namespace)  # noqa: S102
        self.assertEqual(list(namespace["view"]["i"]), [40000, 3, 2, 1])
        lost = kd.Table(sample(), "s[0]", "")
        lost.set_sort([{"column_index": 4, "ascending": False}])
        self.assertTrue(all(line.startswith("#") for line in lost.convert_to_code([], lost.sort_keys)))
        # An expression's view (%view df.head(3)) refers to the expression.
        head = kd.Table(sample().head(3), "df.head(3)")
        head.set_sort([{"column_index": 4, "ascending": False}])
        self.assertEqual(head.convert_to_code([], head.sort_keys)[0][:21], "view = (df.head(3)).s")
        # Dates and time zones, categories, an invalid filter left out.
        zoned = kd.Table(pd.DataFrame({
            "t": pd.to_datetime(["2024-01-01 00:30", "2024-01-01 02:00"]).tz_localize("Europe/Oslo"),
            "c": pd.Categorical(["b", "a"]),
        }), "z")
        zoned.set_row_filters([
            self.filter("compare", 0, "datetime", {"op": ">", "value": "2024-01-01 01:00"}),
            self.filter("compare", 1, "string", {"op": "<", "value": "c"}),
            self.filter("compare", 1, "string", {"op": ">", "value": "x"}, filter_id="bad") | {"column_schema": column("c", 7, "string")},
        ])
        code = zoned.convert_to_code(zoned.state()["row_filters"], [])
        self.assertIn("pd.Timestamp('2024-01-01 01:00:00', tz='Europe/Oslo')", code[0])
        namespace = {"z": zoned.frame, "pd": pd}
        exec("\n".join(code), namespace)  # noqa: S102
        self.assertEqual(len(namespace["z_view"]), 1)

    def test_search_schema(self):
        text = lambda term, how="contains": {"filter_type": "text_search", "params": {"search_type": how, "term": term, "case_sensitive": False}}  # noqa: E731
        self.assertEqual(self.table.search_schema([text("S")], "original"), {"matches": [1]})
        self.assertEqual(self.table.search_schema([{"filter_type": "match_data_types", "params": {"display_types": ["integer", "floating"]}}], "original"), {"matches": [0, 4]})
        self.assertEqual(self.table.search_schema([], "descending_name"), {"matches": [1, 0, 4, 3, 2]})
        # Regex characters are plain text except for regex_match, where an invalid
        # pattern matches nothing (krarkode-d08918b-F1).
        priced = kd.Table(pd.DataFrame({"price ($)": [1], "[x]": [2]}), "p")
        self.assertEqual(priced.search_schema([text("(")], "original"), {"matches": [0]})
        self.assertEqual(priced.search_schema([text("[", "starts_with")], "original"), {"matches": [1]})
        self.assertEqual(priced.search_schema([text("(", "regex_match")], "original"), {"matches": []})
        self.assertEqual(priced.search_schema([text(r"\(\$", "regex_match")], "original"), {"matches": [0]})

    def test_profiles(self):
        profile = self.table.profiles([{
            "column_index": 0,
            "profiles": [
                {"profile_type": "null_count"},
                {"profile_type": "summary_stats"},
                {"profile_type": "large_histogram", "params": {"method": "fixed", "num_bins": 2, "quantiles": [0.5]}},
            ],
        }], FMT)[0]
        self.assertEqual(profile["null_count"], 1)
        self.assertEqual(profile["summary_stats"]["number_stats"]["min_value"], "1.00")
        self.assertEqual(profile["summary_stats"]["number_stats"]["median"], "3.50")
        self.assertEqual(profile["large_histogram"]["bin_counts"], [2, 1])
        self.assertEqual(profile["large_histogram"]["quantiles"][0]["value"], "3.50")
        strings = self.table.profiles([{"column_index": 1, "profiles": [{"profile_type": "summary_stats"}, {"profile_type": "small_frequency_table", "params": {"limit": 2}}]}], FMT)[0]
        self.assertEqual(strings["summary_stats"]["string_stats"], {"num_empty": 1, "num_unique": 3})
        self.assertEqual(sum(strings["small_frequency_table"]["counts"]) + strings["small_frequency_table"]["other_count"], 3)
        others = self.table.profiles([
            {"column_index": 2, "profiles": [{"profile_type": "summary_stats"}]},
            {"column_index": 3, "profiles": [{"profile_type": "summary_stats"}]},
        ], FMT)
        self.assertEqual(others[0]["summary_stats"]["boolean_stats"], {"true_count": 2, "false_count": 1})
        self.assertEqual(others[1]["summary_stats"]["datetime_stats"]["num_unique"], 3)
        # Profiles follow the filters.
        self.table.set_row_filters([self.filter("compare", 4, "integer", {"op": ">", "value": "2"})])
        self.assertEqual(self.table.profiles([{"column_index": 4, "profiles": [{"profile_type": "null_count"}, {"profile_type": "summary_stats"}]}], FMT)[0]["summary_stats"]["number_stats"]["max_value"], "40,000.00")
        # A column with nothing in it.
        empty = kd.Table(pd.DataFrame({"x": [np.nan, np.nan]}), "e")
        result = empty.profiles([{"column_index": 0, "profiles": [{"profile_type": "summary_stats"}, {"profile_type": "small_histogram", "params": {"num_bins": 5}}]}], FMT)[0]
        self.assertEqual(result["small_histogram"]["bin_counts"], [])

    def test_export(self):
        self.table.set_sort([{"column_index": 4, "ascending": False}])
        csv = self.table.export({"kind": "row_range", "selection": {"first_index": 0, "last_index": 1}}, "csv")
        self.assertEqual(csv["format"], "csv")
        self.assertEqual(csv["data"].splitlines()[0], "n,s,b,d,i")
        self.assertTrue(csv["data"].splitlines()[1].endswith(",40000"))
        self.assertIn("\t", self.table.export({"kind": "column_indices", "selection": {"indices": [0, 1]}}, "tsv")["data"])
        self.assertIn("<table", self.table.export({"kind": "single_cell", "selection": {"row_index": 0, "column_index": 0}}, "html")["data"])


@unittest.skipIf(pd is None, "needs pandas")
class Comms(unittest.TestCase):
    def setUp(self):
        self.namespace = {"df": sample()}
        self.explorer = kd.DataExplorer(shell=None, comm_factory=FakeComm)

    def resolve(self, path):
        return self.namespace[path[0]]

    def test_requests_and_replies(self):
        comm = self.explorer.view(self.namespace["df"], "df", ["df"])
        self.assertEqual(comm.title, "df")
        reply = comm.request("get_state")[0]
        self.assertEqual(reply["id"], "r1")
        self.assertEqual(reply["method"], "GetStateReply")  # the frontend drops a reply without it
        self.assertEqual(reply["result"]["table_shape"]["num_rows"], 4)
        reply = comm.request("get_data_values", {"columns": [{"column_index": 0, "spec": {"first_index": 0, "last_index": 0}}], "format_options": FMT})[0]
        self.assertEqual(reply["result"], {"columns": [["3.50"]]})
        self.assertEqual(comm.request("set_sort_columns", {"sort_keys": []})[0]["result"], None)
        self.assertEqual(comm.request("nope")[0]["error"]["code"], -32601)
        self.assertEqual(comm.request("get_data_values", {"columns": [{"column_index": 99, "spec": {}}]})[0]["error"]["code"], -32603)
        replies = comm.request("get_column_profiles", {"callback_id": "cb", "profiles": [{"column_index": 4, "profiles": [{"profile_type": "null_count"}]}], "format_options": FMT})
        self.assertEqual(replies[0], {"jsonrpc": "2.0", "id": "r1", "method": "GetColumnProfilesReply", "result": None})
        self.assertEqual(kd.reply_method("set_dataset_import_options"), "SetDatasetImportOptionsReply")
        self.assertEqual(replies[1]["method"], "return_column_profiles")
        self.assertEqual(replies[1]["params"]["callback_id"], "cb")
        self.assertEqual(replies[1]["params"]["profiles"][0]["null_count"], 0)

    def test_follows_the_variable(self):
        comm = self.explorer.view(self.namespace["df"], "df", ["df"])
        snapshot = self.explorer.view(self.namespace["df"], "df.head()", None)
        table = self.explorer.open_tables[comm.comm_id][1]
        comm.request("set_sort_columns", {"sort_keys": [{"column_index": 0, "ascending": True}]})
        rows = table.rows
        comm.sent.clear()
        # A cell that doesn't touch df: no update, and the sorted order stays cached
        # (krarkode-d08918b-N1).
        self.explorer.post_run(self.resolve)
        self.assertEqual(comm.sent, [])
        self.assertIs(table.rows, rows)
        # An edit in place, anywhere: an update.
        self.namespace["df"].loc[2, "i"] = 99
        self.explorer.post_run(self.resolve)
        self.assertEqual(comm.sent[-1]["method"], "data_update")
        self.assertEqual(snapshot.sent, [])  # an expression's result doesn't follow anything
        self.namespace["df"] = sample().assign(extra=1)
        self.explorer.post_run(self.resolve)
        self.assertEqual(comm.sent[-1]["method"], "schema_update")
        self.assertEqual(comm.request("get_state")[0]["result"]["sort_keys"], [])
        self.assertEqual(comm.request("get_state")[0]["result"]["table_shape"]["num_columns"], 6)
        self.namespace["df"] = "not a table"
        self.explorer.post_run(self.resolve)
        self.assertTrue(comm.closed)
        self.assertNotIn(comm.comm_id, self.explorer.open_tables)

    def test_a_series_edited_in_place(self):
        self.namespace["s"] = pd.Series([1, 2, 3], name="s")
        comm = self.explorer.view(self.namespace["s"], "s", ["s"])
        self.explorer.post_run(self.resolve)
        self.assertEqual(comm.sent, [])
        self.namespace["s"].iloc[1] = 20
        self.explorer.post_run(self.resolve)
        self.assertEqual(comm.sent[-1]["method"], "data_update")
        values = comm.request("get_data_values", {"columns": [{"column_index": 0, "spec": {"indices": [1]}}], "format_options": FMT})[0]
        self.assertEqual(values["result"], {"columns": [["20"]]})

    def test_a_big_frame_is_sampled_and_unhashable_values_count_as_changed(self):
        kd.load()
        big = pd.DataFrame({"a": np.arange(kd.FINGERPRINT_BUDGET + 10)})
        before = kd.fingerprint(big)
        big.iloc[0, 0] = -1  # the first row is always sampled
        self.assertNotEqual(kd.fingerprint(big), before)
        # Text counts more: a 60,000-row text column is over the budget, so sampled,
        # and still sees an edit in its last row.
        text = pd.DataFrame({"s": [f"v{i}" for i in range(60_000)]})
        before = kd.fingerprint(text)
        text.iloc[-1, 0] = "changed"
        self.assertNotEqual(kd.fingerprint(text), before)
        # A small text frame is hashed whole: an edit anywhere is seen.
        small = pd.DataFrame({"s": [f"v{i}" for i in range(1_000)]})
        before = kd.fingerprint(small)
        small.iloc[517, 0] = "changed"
        self.assertNotEqual(kd.fingerprint(small), before)
        self.assertIsNone(kd.fingerprint(pd.DataFrame({"l": [[1], [2]]}))[1])

    def test_layout_compares_columns_and_types(self):
        kd.load()
        a = pd.DataFrame({"x": [1, 2], "y": ["a", "b"]})
        self.assertEqual(kd.Layout(a), kd.Layout(a.copy()))
        self.assertNotEqual(kd.Layout(a), kd.Layout(a.rename(columns={"y": "z"})))
        self.assertNotEqual(kd.Layout(a), kd.Layout(a.astype({"x": float})))
        self.assertEqual(kd.fingerprint(a), kd.fingerprint(a.copy()))

    def test_only_tables(self):
        with self.assertRaises(TypeError):
            self.explorer.view([1, 2], "x")
        self.assertTrue(kd.viewable(pd.Series([1])))
        self.assertFalse(kd.viewable({"a": 1}))


class Import(unittest.TestCase):
    def test_does_not_import_pandas(self):
        # Loading the module, and asking whether something is viewable, never imports
        # pandas: kernels that don't use it don't pay for it.
        code = "import sys, krarkode_data as kd; kd.viewable([1]); print('pandas' in sys.modules)"
        out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, cwd=__import__("os").path.dirname(__file__))
        self.assertEqual(out.stdout.strip(), "False", out.stderr)


if __name__ == "__main__":
    unittest.main()
