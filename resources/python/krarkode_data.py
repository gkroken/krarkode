"""Positron's Data Explorer for pandas and polars, for krarkode's Python sessions.

Our own implementation of the "positron.dataExplorer" comm protocol (the one Ark speaks
for R's View()), so a DataFrame or Series opens in the same Data Explorer as an R data
frame: scrolling, sorting, row filters, column search, summary statistics, histograms,
frequency tables and export. Opened from Variables (the table icon) or with %view.
This module has the protocol and the pandas tables; krarkode_data_polars has the polars
ones, computed with polars itself (a polars session needs neither pandas nor numpy).

Values, schemas and profiles have the shapes Ark returns (captured from Ark itself), so
the frontend can't tell them apart, except where Python differs: a missing float is NaN
(code 2), None is None (4), pd.NA is NA (1) and NaT is NaT (3).
"""

import math
import re
import sys

# pandas and numpy, imported only once a pandas table is opened (load): a session that
# never uses pandas doesn't pay for importing it, and has no DataFrame to show anyway.
np = pd = None
# The scalar types format_value treats as numbers: Python's, and numpy's once loaded.
BOOLS, INTS, FLOATS = (bool,), (int,), (float,)


def load():
    global np, pd, BOOLS, INTS, FLOATS
    if pd is None:
        import numpy
        import pandas

        np, pd = numpy, pandas
        BOOLS, INTS, FLOATS = (bool, np.bool_), (int, np.integer), (float, np.floating)

TARGET = "positron.dataExplorer"

# Special values, as the frontend draws them (statsFormatters.formatSpecialValue).
NULL, NA, NAN, NAT, NONE, INF, NEG_INF = 0, 1, 2, 3, 4, 10, 11

ROW_FILTER_TYPES = [
    "between", "compare", "is_empty", "is_false", "is_null", "is_true",
    "not_between", "not_empty", "not_null", "search", "set_membership",
]
PROFILE_TYPES = [
    "null_count", "summary_stats", "small_histogram", "small_frequency_table",
    "large_histogram", "large_frequency_table",
]


def library(obj):
    """"pandas" or "polars" if obj is a DataFrame or Series of that library, else None.
    Only libraries the user's code has imported are checked: this never imports one."""
    for name in ("pandas", "polars"):
        module = sys.modules.get(name)
        if module is not None and isinstance(obj, (getattr(module, "DataFrame", ()), getattr(module, "Series", ()))):
            return name
    return None


def viewable(obj):
    """Whether the Data Explorer can show obj: a pandas or polars DataFrame or Series."""
    return library(obj) is not None


def new_table(obj, name, expression=None):
    """The Table for obj, from the module for its library."""
    if library(obj) == "polars":
        import krarkode_data_polars

        return krarkode_data_polars.Table(obj, name, expression)
    return Table(obj, name, expression)


def as_frame(obj):
    if isinstance(obj, pd.Series):
        return obj.to_frame(name=obj.name if obj.name is not None else "value")
    return obj


# --- Types -------------------------------------------------------------------------


def display_type(series):
    """Positron's display type for a column, from its dtype (object columns by their
    values, as pandas infers them)."""
    dtype = series.dtype
    if isinstance(dtype, pd.CategoricalDtype):
        return "string"
    if pd.api.types.is_bool_dtype(dtype):
        return "boolean"
    if pd.api.types.is_integer_dtype(dtype):
        return "integer"
    if pd.api.types.is_float_dtype(dtype):
        return "floating"
    if pd.api.types.is_datetime64_any_dtype(dtype):
        return "datetime"
    if pd.api.types.is_timedelta64_dtype(dtype):
        return "interval"
    if pd.api.types.is_string_dtype(dtype) and not pd.api.types.is_object_dtype(dtype):
        return "string"
    if pd.api.types.is_object_dtype(dtype):
        inferred = pd.api.types.infer_dtype(series.head(1000), skipna=True)
        return {
            "string": "string",
            "empty": "string",
            "boolean": "boolean",
            "integer": "integer",
            "floating": "floating",
            "mixed-integer-float": "floating",
            "decimal": "decimal",
            "date": "date",
            "datetime": "datetime",
            "datetime64": "datetime",
            "time": "time",
            "timedelta": "interval",
        }.get(inferred, "object")
    return "unknown"


def column_schema(frame, index):
    series = frame.iloc[:, index]
    dtype = series.dtype
    schema = {
        "column_name": str(frame.columns[index]),
        "column_index": index,
        "type_name": str(dtype),
        "type_display": display_type(series),
    }
    timezone = getattr(dtype, "tz", None)
    if timezone is not None:
        schema["timezone"] = str(timezone)
    return schema


# --- Formatting --------------------------------------------------------------------


def _special(value):
    """The special-value code for value, or None if it is an ordinary value."""
    if value is None:
        return NONE
    if pd is not None:
        if value is pd.NA:
            return NA
        if value is pd.NaT or (isinstance(value, np.datetime64) and np.isnat(value)):
            return NAT
    if isinstance(value, FLOATS):
        if math.isnan(value):
            return NAN
        if math.isinf(value):
            return INF if value > 0 else NEG_INF
    return None


def _thousands(text, sep):
    if not sep:
        return text
    sign = "-" if text.startswith("-") else ""
    whole, dot, frac = text.lstrip("-").partition(".")
    groups = []
    while len(whole) > 3:
        groups.insert(0, whole[-3:])
        whole = whole[:-3]
    groups.insert(0, whole)
    return sign + sep.join(groups) + dot + frac


def format_number(value, options):
    """A number as the Data Explorer shows it (format_options: large_num_digits decimals
    for |x| >= 1, small_num_digits for smaller ones, scientific beyond
    max_integral_digits or below 10^-small_num_digits)."""
    large = options.get("large_num_digits", 2)
    small = options.get("small_num_digits", 4)
    integral = options.get("max_integral_digits", 7)
    sep = options.get("thousands_sep") or ""
    if isinstance(value, BOOLS):
        return str(bool(value))
    if isinstance(value, INTS):
        return _thousands(str(int(value)), sep)
    value = float(value)
    magnitude = abs(value)
    if magnitude >= 10 ** integral:
        return f"{value:.{large}e}"
    if magnitude == 0 or magnitude >= 1:
        return _thousands(f"{value:.{large}f}", sep)
    if magnitude < 10 ** -small:
        return f"{value:.{small}e}"
    return f"{value:.{small}f}"


def format_value(value, options):
    """A cell as the protocol sends it: a special-value code, or a string."""
    special = _special(value)
    if special is not None:
        return special
    limit = options.get("max_value_length", 1000)
    if isinstance(value, BOOLS + INTS + FLOATS):
        text = format_number(value, options)
    elif pd is not None and isinstance(value, pd.Timestamp):
        text = value.isoformat(sep=" ") if value.tz is not None or value.nanosecond else str(value)
    else:
        try:
            text = str(value)
        except Exception as err:  # a broken __str__ mustn't break the table
            text = f"<{type(err).__name__}>"
    return text if len(text) <= limit else text[:limit]


# --- Selections --------------------------------------------------------------------


def _positions(spec, count):
    """Row positions from an ArraySelection (first_index/last_index, or indices)."""
    if "indices" in spec and spec["indices"] is not None:
        return [i for i in spec["indices"] if 0 <= i < count]
    first = max(0, spec.get("first_index", 0))
    last = min(count - 1, spec.get("last_index", count - 1))
    return list(range(first, last + 1))


# --- Row filters -------------------------------------------------------------------


def _coerce(series, text):
    """A filter's value (always a string) in the column's type."""
    kind = display_type(series)
    if kind in ("integer", "floating", "decimal"):
        return float(text)
    if kind in ("datetime", "date"):
        stamp = pd.Timestamp(text)
        tz = getattr(series.dtype, "tz", None)
        if tz is not None and stamp.tz is None:
            stamp = stamp.tz_localize(tz)
        return stamp if kind == "datetime" else stamp.date()
    if kind == "boolean":
        return text.strip().lower() in ("true", "1", "yes")
    return text


def _compare(series, op, value):
    values = series
    if display_type(series) in ("string", "object"):
        values = series.astype(str).where(series.notna())
    if op == "=":
        return values == value
    if op == "!=":
        return (values != value) & series.notna()
    if op == "<":
        return values < value
    if op == "<=":
        return values <= value
    if op == ">":
        return values > value
    if op == ">=":
        return values >= value
    raise ValueError(f"unknown comparison {op!r}")


def _as_text(series):
    return series.astype(str).where(series.notna(), "")


def row_filter_mask(frame, row_filter):
    """Which rows a row filter keeps (a boolean array over frame's rows)."""
    index = row_filter["column_schema"]["column_index"]
    series = frame.iloc[:, index]
    kind = row_filter["filter_type"]
    params = row_filter.get("params") or {}
    if kind == "is_null":
        mask = series.isna()
    elif kind == "not_null":
        mask = series.notna()
    elif kind == "is_empty":
        mask = _as_text(series) == ""
    elif kind == "not_empty":
        mask = _as_text(series) != ""
    elif kind in ("is_true", "is_false"):
        mask = series.eq(kind == "is_true") & series.notna()
    elif kind == "compare":
        mask = _compare(series, params["op"], _coerce(series, params["value"]))
    elif kind in ("between", "not_between"):
        low = _coerce(series, params["left_value"])
        high = _coerce(series, params["right_value"])
        inside = _compare(series, ">=", low) & _compare(series, "<=", high)
        mask = inside if kind == "between" else ~inside & series.notna()
    elif kind == "search":
        text = _as_text(series)
        term = params.get("term", "")
        if not params.get("case_sensitive", False):
            text, term = text.str.lower(), term.lower()
        how = params.get("search_type", "contains")
        if how == "contains":
            mask = text.str.contains(term, regex=False)
        elif how == "not_contains":
            mask = ~text.str.contains(term, regex=False)
        elif how == "starts_with":
            mask = text.str.startswith(term)
        elif how == "ends_with":
            mask = text.str.endswith(term)
        elif how == "regex_match":
            flags = 0 if params.get("case_sensitive", False) else re.IGNORECASE
            mask = _as_text(series).str.contains(params.get("term", ""), regex=True, flags=flags)
        else:
            raise ValueError(f"unknown search type {how!r}")
        mask = mask & series.notna()
    elif kind == "set_membership":
        values = set(params.get("values") or [])
        member = _as_text(series).isin(values) & series.notna()
        mask = member if params.get("inclusive", True) else ~member
    else:
        raise ValueError(f"unknown filter type {kind!r}")
    return np.asarray(mask.fillna(False), dtype=bool)


# --- Column profiles ---------------------------------------------------------------


def _histogram(values, params, options):
    numbers = pd.to_numeric(values, errors="coerce").dropna()
    numbers = numbers[np.isfinite(numbers)]
    if numbers.empty:
        return {"bin_edges": [], "bin_counts": [], "quantiles": []}
    data = numbers.to_numpy(dtype=float)
    most = max(1, int(params.get("num_bins") or 20))
    method = params.get("method", "fixed")
    if method == "fixed" or data.min() == data.max():
        bins = most
    else:
        estimator = {"sturges": "sturges", "freedman_diaconis": "fd", "scott": "scott"}.get(method, "sturges")
        bins = min(most, len(np.histogram_bin_edges(data, bins=estimator)) - 1) or 1
    counts, edges = np.histogram(data, bins=bins)
    quantiles = [
        {"q": q, "value": format_number(float(np.quantile(data, q)), options), "exact": True}
        for q in params.get("quantiles") or []
    ]
    return {
        "bin_edges": [format_number(float(e), options) for e in edges],
        "bin_counts": [int(c) for c in counts],
        "quantiles": quantiles,
    }


def _frequency_table(values, params, options):
    present = values.dropna()
    limit = max(1, int(params.get("limit") or 10))
    counts = present.astype(str).value_counts(sort=True)
    top = counts.head(limit)
    other = int(counts.iloc[limit:].sum()) if len(counts) > limit else None
    return {
        "values": [format_value(v, options) for v in top.index],
        "counts": [int(c) for c in top.to_numpy()],
        "other_count": other,
    }


def _summary_stats(values, kind, options):
    stats = {
        "type_display": kind,
        "number_stats": None,
        "string_stats": None,
        "boolean_stats": None,
        "date_stats": None,
        "datetime_stats": None,
        "other_stats": None,
    }
    present = values.dropna()
    if kind in ("integer", "floating", "decimal"):
        numbers = pd.to_numeric(present, errors="coerce").dropna()
        if numbers.empty:
            stats["number_stats"] = {}
        else:
            numbers = numbers.astype(float)
            finite = numbers[np.isfinite(numbers)]
            spread = finite.std() if len(finite) > 1 else float("nan")
            stats["number_stats"] = {
                "min_value": format_value(numbers.min(), options),
                "max_value": format_value(numbers.max(), options),
                "mean": format_value(finite.mean() if len(finite) else float("nan"), options),
                "median": format_value(finite.median() if len(finite) else float("nan"), options),
                "stdev": format_value(spread, options),
            }
    elif kind == "string":
        text = present.astype(str)
        stats["string_stats"] = {"num_empty": int((text == "").sum()), "num_unique": int(text.nunique())}
    elif kind == "boolean":
        stats["boolean_stats"] = {"true_count": int((present == True).sum()), "false_count": int((present == False).sum())}  # noqa: E712
    elif kind in ("date", "datetime"):
        stamps = pd.to_datetime(present, errors="coerce").dropna()
        if stamps.empty:
            dates = {"num_unique": 0}
        else:
            show = (lambda t: str(t.date())) if kind == "date" else (lambda t: format_value(t, options))
            dates = {
                "num_unique": int(stamps.nunique()),
                "min_date": show(stamps.min()),
                "mean_date": show(stamps.mean()),
                "median_date": show(stamps.median()),
                "max_date": show(stamps.max()),
            }
        if kind == "date":
            stats["date_stats"] = dates
        else:
            tz = getattr(values.dtype, "tz", None)
            dates["timezone"] = str(tz) if tz is not None else None
            stats["datetime_stats"] = dates
    else:
        try:
            unique = int(present.astype(str).nunique())
        except Exception:
            unique = None
        stats["other_stats"] = {"num_unique": unique}
    return stats


def column_profile(values, kind, specs, options):
    """One column's requested profiles, as in Ark's return_column_profiles."""
    out = {
        "null_count": None,
        "summary_stats": None,
        "small_histogram": None,
        "large_histogram": None,
        "small_frequency_table": None,
        "large_frequency_table": None,
    }
    for spec in specs:
        what = spec.get("profile_type")
        params = spec.get("params") or {}
        if what == "null_count":
            out["null_count"] = int(values.isna().sum())
        elif what == "summary_stats":
            out["summary_stats"] = _summary_stats(values, kind, options)
        elif what in ("small_histogram", "large_histogram"):
            out[what] = _histogram(values, params, options)
        elif what in ("small_frequency_table", "large_frequency_table"):
            out[what] = _frequency_table(values, params, options)
    return out


# --- Column search -----------------------------------------------------------------


def _name_matches(name, params):
    """Whether a column name matches a text search. Only the chosen search type is
    tried: a term like "(" is plain text to "contains", and an invalid regex for
    "regex_match" matches nothing rather than failing (krarkode-d08918b-F1)."""
    term = params.get("term", "")
    sensitive = bool(params.get("case_sensitive"))
    how = params.get("search_type", "contains")
    if how == "regex_match":
        try:
            return re.search(term, name, 0 if sensitive else re.IGNORECASE) is not None
        except re.error:
            return False
    text, term = (name, term) if sensitive else (name.lower(), term.lower())
    if how == "contains":
        return term in text
    if how == "not_contains":
        return term not in text
    if how == "starts_with":
        return text.startswith(term)
    if how == "ends_with":
        return text.endswith(term)
    return True


# --- Noticing changes --------------------------------------------------------------

# After every cell each followed table is fingerprinted, inside the cell's run time, so
# the work is bounded whatever the frame holds (krarkode-a4ab535-F1). Cost is counted in
# numeric cells: a text (object, string, category) cell hashes about 40 times slower.
# Within the budget (about 15-25 ms) a frame is hashed whole, so any edit is seen; above
# it, evenly spread rows (and, for very wide frames, columns) are hashed instead, and an
# edit elsewhere waits for the Refresh button or the next change that is seen.
FINGERPRINT_BUDGET = 2_000_000
TEXT_WEIGHT = 40
MAX_HASHED_COLUMNS = 200


def _step(n, k):
    """The stride that takes at most k of n evenly spread positions."""
    return -(-n // k)


def _cost(dtype):
    return 1 if getattr(dtype, "kind", "O") in "biufcmM" else TEXT_WEIGHT


class Layout:
    """A table's columns and their types, compared without turning 100,000 column names
    into strings after every cell (Index.equals and Series.equals: a few ms; str() of
    each was 200 ms for such a frame, krarkode-c7555e3-N1)."""

    def __init__(self, frame):
        self.columns = frame.columns
        self.dtypes = frame.dtypes

    def __eq__(self, other):
        return (
            isinstance(other, Layout)
            and self.columns.equals(other.columns)
            and self.dtypes.equals(other.dtypes)
        )


def fingerprint(frame):
    """What a table looked like: its shape, columns, dtypes and a hash of its values
    (all of them, or a bounded sample; see FINGERPRINT_BUDGET). The digest is None when
    the values can't be hashed (lists in a column, say): such a table counts as changed."""
    meta = (frame.shape, Layout(frame))
    try:
        # Strided slices are views: choosing the sample costs nothing. The last row is
        # hashed as well, so an edit to the first or last row is always seen.
        part = frame
        if part.shape[1] > MAX_HASHED_COLUMNS:
            part = part.iloc[:, :: _step(part.shape[1], MAX_HASHED_COLUMNS)]
        per_row = sum(_cost(dtype) for dtype in part.dtypes) + _cost(part.index.dtype)
        rows = max(FINGERPRINT_BUDGET // per_row, 2)
        digest = 0
        if len(part) > rows:
            digest = int(pd.util.hash_pandas_object(part.iloc[-1:], index=True).sum())
            part = part.iloc[:: _step(len(part), rows - 1)]
        digest += int(pd.util.hash_pandas_object(part, index=True).sum())
    except Exception:
        digest = None
    return meta, digest


def table_state(table, num_rows, unfiltered_rows, columns, has_row_labels):
    """A table's get_state reply (num_rows: after its row filters)."""
    return {
        "display_name": table.name,
        "table_shape": {"num_rows": int(num_rows), "num_columns": int(columns)},
        "table_unfiltered_shape": {"num_rows": int(unfiltered_rows), "num_columns": int(columns)},
        "has_row_labels": has_row_labels,
        "column_filters": [],
        "row_filters": table.row_filters,
        "sort_keys": table.sort_keys,
        "supported_features": {
            "search_schema": {
                "support_status": "supported",
                "supported_types": [
                    {"column_filter_type": "text_search", "support_status": "supported"},
                    {"column_filter_type": "match_data_types", "support_status": "supported"},
                ],
            },
            "set_column_filters": {"support_status": "unsupported", "supported_types": []},
            "set_row_filters": {
                "support_status": "supported",
                "supports_conditions": "supported",
                "supported_types": [{"row_filter_type": t, "support_status": "supported"} for t in ROW_FILTER_TYPES],
            },
            "get_column_profiles": {
                "support_status": "supported",
                "supported_types": [{"profile_type": t, "support_status": "supported"} for t in PROFILE_TYPES],
            },
            "set_sort_columns": {"support_status": "supported"},
            "export_data_selection": {"support_status": "supported", "supported_formats": ["csv", "tsv", "html"]},
            "convert_to_code": {"support_status": "supported", "code_syntaxes": [{"code_syntax_name": table.LIBRARY}]},
        },
        "connected": True,
        "error_message": None,
    }


# --- Convert to code ---------------------------------------------------------------
#
# The view's row filters and sort keys as code that makes the same rows from the
# variable: each filter keeps the rows row_filter_mask keeps (tested by running the
# code). Filters that aren't valid are left out, as the view leaves them out.


def code_target(name):
    """The expression for the table in generated code, and the name for its result."""
    if name.isidentifier():
        return name, f"{name}_view"
    return f"({name})", "view"


def no_expression(table):
    """The code for a table no Python expression reaches (krarkode-f1aedc5-F1): say so,
    rather than code that runs on something else."""
    return [
        f"# No Python expression reaches {table.name} (a set member, or a key that isn't a literal):",
        "# assign it to a variable and open that to get its code.",
    ]

def combine(parts):
    """Filter expressions joined left to right by their conditions: ((a & b) | c)."""
    text = None
    for condition, expr in parts:
        if text is None:
            text = expr
        else:
            text = f"({text}) {'|' if condition == 'or' else '&'} ({expr})"
    return text


def active_filters(row_filters):
    return [f for f in row_filters if f.get("is_valid") is not False]


def _number_literal(text):
    """A number as Python code: NaN and infinities as float('nan') and float('inf'),
    which repr() leaves as bare names (krarkode-f1aedc5-N1)."""
    try:
        return str(int(text.strip()))
    except ValueError:
        number = float(text)
        return repr(number) if math.isfinite(number) else f"float({str(number)!r})"


def _pandas_value(series, text):
    """A filter's value as a pandas literal, in the column's type (as _coerce)."""
    kind = display_type(series)
    if kind in ("integer", "floating", "decimal"):
        return _number_literal(text)
    if kind in ("datetime", "date"):
        stamp = pd.Timestamp(text)
        tz = getattr(series.dtype, "tz", None)
        literal = f"pd.Timestamp({str(stamp)!r}" + (f", tz={str(tz)!r})" if tz is not None and stamp.tz is None else ")")
        return literal if kind == "datetime" else f"{literal}.date()"
    if kind == "boolean":
        return repr(_coerce(series, text))
    return repr(text)


def pandas_filter_code(frame, ref, row_filter):
    """One row filter as a pandas boolean expression over ref (the table's expression)."""
    index = row_filter["column_schema"]["column_index"]
    series = frame.iloc[:, index]
    col = f"{ref}[{frame.columns[index]!r}]"
    textual = display_type(series) in ("string", "object")
    text = col if display_type(series) == "string" else f"{col}.astype(str)"
    kind = row_filter["filter_type"]
    params = row_filter.get("params") or {}
    if kind == "is_null":
        return f"{col}.isna()"
    if kind == "not_null":
        return f"{col}.notna()"
    if kind == "is_empty":
        return f"{col}.isna() | ({text} == '')"
    if kind == "not_empty":
        return f"{col}.notna() & ({text} != '')"
    if kind in ("is_true", "is_false"):
        return f"{col}.eq({kind == 'is_true'})"
    if kind == "compare":
        op, value = params["op"], _pandas_value(series, params["value"])
        plain = display_type(series) == "string" and not isinstance(series.dtype, pd.CategoricalDtype)
        left = f"{col}.astype(str)" if textual and not plain else col
        if op == "=":
            op = "=="
        if op == "!=":
            return f"({left} != {value}) & {col}.notna()"
        return f"{left} {op} {value}"
    if kind in ("between", "not_between"):
        low = _pandas_value(series, params["left_value"])
        high = _pandas_value(series, params["right_value"])
        inside = f"{col}.between({low}, {high})"
        return inside if kind == "between" else f"~{inside} & {col}.notna()"
    if kind == "search":
        term = params.get("term", "")
        sensitive = bool(params.get("case_sensitive", False))
        how = params.get("search_type", "contains")
        if how == "regex_match":
            return f"{text}.str.contains({term!r}, case={sensitive}, na=False) & {col}.notna()"
        if not sensitive:
            text, term = f"{text}.str.lower()", term.lower()
        if how == "contains":
            return f"{text}.str.contains({term!r}, regex=False, na=False) & {col}.notna()"
        if how == "not_contains":
            return f"~{text}.str.contains({term!r}, regex=False, na=False) & {col}.notna()"
        if how in ("starts_with", "ends_with"):
            method = "startswith" if how == "starts_with" else "endswith"
            return f"{text}.str.{method}({term!r}, na=False) & {col}.notna()"
        raise ValueError(f"unknown search type {how!r}")
    if kind == "set_membership":
        member = f"{text}.isin({list(params.get('values') or [])!r}) & {col}.notna()"
        return member if params.get("inclusive", True) else f"~({member})"
    raise ValueError(f"unknown filter type {kind!r}")


def pandas_code(table, row_filters, sort_keys):
    """The pandas code for a view: a filter mask, then a stable sort, missing last."""
    if not table.expression:
        return no_expression(table)
    frame = table.frame
    ref, result = code_target(table.expression)
    lines = []
    filters = active_filters(row_filters)
    if filters:
        mask = combine((f.get("condition", "and"), pandas_filter_code(frame, ref, f)) for f in filters)
        lines.append(f"filter_mask = {mask}")
        current = f"{ref}[filter_mask]"
    else:
        current = ref
    if sort_keys:
        names = [frame.columns[key["column_index"]] for key in sort_keys]
        ascending = [bool(key["ascending"]) for key in sort_keys]
        by, up = (names[0], ascending[0]) if len(names) == 1 else (names, ascending)
        current = f"{current}.sort_values(by={by!r}, ascending={up!r}, kind='stable', na_position='last')"
    if not lines and not sort_keys:
        return [ref]
    lines.append(f"{result} = {current}")
    return lines


# --- One table ---------------------------------------------------------------------


class Table:
    """The state of one open Data Explorer: the data, its sort keys and row filters, and
    the resulting row order (positions into the data), computed when needed."""

    LIBRARY = "pandas"

    def __init__(self, obj, name, expression=None):
        load()
        self.obj = obj
        self.frame = as_frame(obj)
        self.name = name
        # The Python code that gives the table, for Convert to Code: its name, or ""
        # when none does (opened from Variables inside a set, say).
        self.expression = name if expression is None else expression
        self.sort_keys = []
        self.row_filters = []
        self._rows = None
        self.fingerprint = fingerprint(self.frame)

    def follow(self, obj):
        """The variable's value after a cell; returns the event to send: None if nothing
        changed (the row order stays cached: a sorted big table isn't sorted again after
        every cell, krarkode-d08918b-N1), "data_update" if the values did, or
        "schema_update" if the columns did, which drops sorting and filters."""
        # A Series is shown as a frame made from it, maybe a copy: made again each time.
        same_frame = obj is self.obj and isinstance(obj, pd.DataFrame)
        frame = self.frame if same_frame else as_frame(obj)
        now = fingerprint(frame)
        if obj is self.obj and now == self.fingerprint and now[1] is not None:
            return None
        same_columns = now[0][1] == self.fingerprint[0][1]
        self.obj, self.frame, self._rows, self.fingerprint = obj, frame, None, now
        if same_columns:
            return "data_update"
        self.sort_keys, self.row_filters = [], []
        return "schema_update"

    @property
    def rows(self):
        if self._rows is None:
            self._rows = self._compute_rows()
        return self._rows

    def _compute_rows(self):
        positions = np.arange(len(self.frame))
        mask = None
        for row_filter in self.row_filters:
            if row_filter.get("is_valid") is False:
                continue
            keep = row_filter_mask(self.frame, row_filter)
            if mask is None:
                mask = keep
            elif row_filter.get("condition") == "or":
                mask = mask | keep
            else:
                mask = mask & keep
        if mask is not None:
            positions = positions[mask]
        if self.sort_keys and len(positions):
            keys = pd.DataFrame({
                i: self.frame.iloc[positions, key["column_index"]].reset_index(drop=True)
                for i, key in enumerate(self.sort_keys)
            })
            ascending = [bool(key["ascending"]) for key in self.sort_keys]
            try:
                order = keys.sort_values(list(keys.columns), ascending=ascending, kind="mergesort", na_position="last").index
            except TypeError:  # mixed types in an object column: sort by their text
                order = keys.astype(str).sort_values(list(keys.columns), ascending=ascending, kind="mergesort").index
            positions = positions[np.asarray(order)]
        return positions

    def state(self):
        rows, columns = self.frame.shape
        index = self.frame.index
        labels = not (isinstance(index, pd.RangeIndex) and index.start == 0 and index.step == 1)
        return table_state(self, len(self.rows), rows, columns, labels)

    def schema(self, column_indices):
        count = self.frame.shape[1]
        return {"columns": [column_schema(self.frame, i) for i in column_indices if 0 <= i < count]}

    def values(self, columns, options):
        rows = self.rows
        out = []
        for selection in columns:
            index = selection["column_index"]
            picked = rows[_positions(selection["spec"], len(rows))]
            column = self.frame.iloc[picked, index]
            out.append([format_value(v, options) for v in column.tolist()])
        return {"columns": out}

    def row_labels(self, selection, options):
        rows = self.rows
        picked = rows[_positions(selection, len(rows))]
        labels = self.frame.index[picked]
        return {"row_labels": [[format_value(v, options) if not isinstance(v, str) else v for v in labels.tolist()]]}

    def set_sort(self, sort_keys):
        self.sort_keys = list(sort_keys)
        self._rows = None

    def set_row_filters(self, filters):
        checked = []
        had_errors = False
        for row_filter in filters:
            row_filter = dict(row_filter)
            try:
                row_filter_mask(self.frame.head(1), row_filter)
                row_filter["is_valid"] = True
                row_filter["error_message"] = None
            except Exception as err:
                row_filter["is_valid"] = False
                row_filter["error_message"] = f"{type(err).__name__}: {err}"
                had_errors = True
            checked.append(row_filter)
        self.row_filters = checked
        self._rows = None
        try:
            selected = len(self.rows)
        except Exception as err:  # valid on one row, but not on all of them
            for row_filter in self.row_filters:
                row_filter["is_valid"], row_filter["error_message"] = False, f"{type(err).__name__}: {err}"
            self._rows = None
            selected, had_errors = len(self.rows), True
        return {"selected_num_rows": int(selected), "had_errors": had_errors}

    def search_schema(self, filters, sort_order):
        matches = []
        for index in range(self.frame.shape[1]):
            name = str(self.frame.columns[index])
            kind = display_type(self.frame.iloc[:, index])
            keep = True
            for column_filter in filters:
                params = column_filter.get("params") or {}
                if column_filter.get("filter_type") == "text_search":
                    keep = _name_matches(name, params)
                elif column_filter.get("filter_type") == "match_data_types":
                    keep = kind in (params.get("display_types") or [])
                if not keep:
                    break
            if keep:
                matches.append(index)
        if sort_order in ("ascending_name", "descending_name"):
            matches.sort(key=lambda i: str(self.frame.columns[i]).lower(), reverse=sort_order == "descending_name")
        elif sort_order in ("ascending_type", "descending_type"):
            matches.sort(key=lambda i: display_type(self.frame.iloc[:, i]), reverse=sort_order == "descending_type")
        return {"matches": matches}

    def profiles(self, requests, options):
        rows = self.rows
        out = []
        for request in requests:
            index = request["column_index"]
            values = self.frame.iloc[rows, index]
            kind = display_type(self.frame.iloc[:, index])
            out.append(column_profile(values, kind, request.get("profiles") or [], options))
        return out

    def convert_to_code(self, row_filters, sort_keys):
        return pandas_code(self, row_filters, sort_keys)

    def export(self, selection, fmt):
        rows = self.rows
        kind = selection.get("kind")
        sel = selection.get("selection") or {}
        frame = self.frame.iloc[rows]
        if kind == "single_cell":
            frame = frame.iloc[[sel["row_index"]], [sel["column_index"]]]
        elif kind == "cell_range":
            frame = frame.iloc[
                sel["first_row_index"]: sel["last_row_index"] + 1,
                sel["first_column_index"]: sel["last_column_index"] + 1,
            ]
        elif kind == "row_range":
            frame = frame.iloc[sel["first_index"]: sel["last_index"] + 1]
        elif kind == "column_range":
            frame = frame.iloc[:, sel["first_index"]: sel["last_index"] + 1]
        elif kind == "row_indices":
            frame = frame.iloc[sel["indices"]]
        elif kind == "column_indices":
            frame = frame.iloc[:, sel["indices"]]
        has_labels = self.state()["has_row_labels"]
        if fmt == "html":
            data = frame.to_html(index=has_labels)
        else:
            data = frame.to_csv(sep="\t" if fmt == "tsv" else ",", index=has_labels)
        return {"data": data, "format": fmt}


# --- The comms ---------------------------------------------------------------------


class UnknownMethod(Exception):
    pass


def reply_method(method):
    """A reply's method, as Ark names it (get_state: GetStateReply): the frontend drops
    a message without one."""
    return "".join(word.capitalize() for word in str(method).split("_")) + "Reply"


def _reply(request_id, method, **body):
    return {"jsonrpc": "2.0", "id": request_id, "method": reply_method(method), **body}



class DataExplorer:
    """Opens Data Explorers from the kernel and answers their requests."""

    def __init__(self, shell, comm_factory=None):
        self.shell = shell
        self.open_tables = {}  # comm id -> (comm, Table, path)
        self._comm_factory = comm_factory

    def capability(self, comm, _msg):
        """The frontend opens a comm on this target to say it has a Data Explorer; there
        is nothing to answer on it."""

    def _new_comm(self, title):
        if self._comm_factory is not None:
            return self._comm_factory(title)
        from ipykernel.comm import Comm

        return Comm(target_name=TARGET, data={"title": title})

    def view(self, obj, title, path=None, expression=None):
        """Opens obj (a DataFrame or Series) in a new Data Explorer; path ([name, ...]
        into the namespace) is where to find it again after each cell."""
        if not viewable(obj):
            raise TypeError(
                f"{type(obj).__name__} can't be shown in the Data Explorer (only pandas or polars DataFrames and Series)"
            )
        table = new_table(obj, title, expression)
        comm = self._new_comm(title)
        self.open_tables[comm.comm_id] = (comm, table, path)
        # The table is looked up for each message: post_run can replace it.
        comm.on_msg(lambda msg: self._on_comm_msg(comm, msg))
        comm.on_close(lambda _msg: self.open_tables.pop(comm.comm_id, None))
        return comm

    def handle(self, table, method, params):
        """The result of one request (raises on a bad one)."""
        options = params.get("format_options") or {}
        if method == "get_state":
            return table.state()
        if method == "get_schema":
            return table.schema(params.get("column_indices") or [])
        if method == "get_data_values":
            return table.values(params.get("columns") or [], options)
        if method == "get_row_labels":
            return table.row_labels(params.get("selection") or {}, options)
        if method == "set_sort_columns":
            table.set_sort(params.get("sort_keys") or [])
            return None
        if method == "set_row_filters":
            return table.set_row_filters(params.get("filters") or [])
        if method == "set_column_filters":
            return None
        if method == "search_schema":
            return table.search_schema(params.get("filters") or [], params.get("sort_order", "original"))
        if method == "export_data_selection":
            return table.export(params.get("selection") or {}, params.get("format", "csv"))
        if method == "suggest_code_syntax":
            return {"code_syntax_name": table.LIBRARY}
        if method == "convert_to_code":
            # Only the table's own library: the frontend may offer others.
            syntax = params.get("code_syntax_name") or table.LIBRARY
            if isinstance(syntax, dict):  # {"code_syntax_name": "pandas"}, as the protocol has it
                syntax = syntax.get("code_syntax_name") or table.LIBRARY
            if syntax != table.LIBRARY:
                raise ValueError(f"a {table.LIBRARY} table converts to {table.LIBRARY} code, not {syntax}")
            code = table.convert_to_code(params.get("row_filters") or [], params.get("sort_keys") or [])
            return {"converted_code": code, "code_syntax_name": table.LIBRARY}
        raise UnknownMethod(method)

    def _on_comm_msg(self, comm, msg):
        entry = self.open_tables.get(comm.comm_id)
        if entry is not None:
            self.on_msg(comm, entry[1], msg)

    def on_msg(self, comm, table, msg):
        data = msg.get("content", {}).get("data", {}) or {}
        request_id = data.get("id")
        method = data.get("method")
        params = data.get("params") or {}
        try:
            if method == "get_column_profiles":
                # Answered first, then the profiles follow as an event (as Ark does).
                comm.send(_reply(request_id, method, result=None))
                event = {"callback_id": params.get("callback_id"), "profiles": [], "error_message": None}
                try:
                    event["profiles"] = table.profiles(params.get("profiles") or [], params.get("format_options") or {})
                except Exception as err:
                    event["error_message"] = f"{type(err).__name__}: {err}"
                comm.send({"jsonrpc": "2.0", "method": "return_column_profiles", "params": event})
                return
            result = self.handle(table, method, params)
        except UnknownMethod:
            comm.send(_reply(request_id, method, error={"code": -32601, "message": f"Unknown method {method}"}))
            return
        except Exception as err:
            comm.send(_reply(request_id, method, error={"code": -32603, "message": f"{type(err).__name__}: {err}"}))
            return
        comm.send(_reply(request_id, method, result=result))

    def post_run(self, resolve):
        """After each cell: each open table follows its variable (resolve(path) finds it
        again). Changed data refreshes the view; a variable that is gone, or no longer a
        table, closes its Data Explorer. A variable that is now a table of the other
        library (df = df.to_pandas()) gets a new table, as a schema change."""
        for comm_id, (comm, table, path) in list(self.open_tables.items()):
            if path is None:
                continue
            try:
                obj = resolve(path)
            except Exception:
                obj = None
            try:
                if not viewable(obj):
                    self.open_tables.pop(comm_id, None)
                    comm.close()
                    continue
                if library(obj) != table.LIBRARY:
                    self.open_tables[comm_id] = (comm, new_table(obj, table.name, table.expression), path)
                    event = "schema_update"
                else:
                    event = table.follow(obj)
                if event:
                    comm.send({"jsonrpc": "2.0", "method": event, "params": {}})
            except Exception:
                pass

