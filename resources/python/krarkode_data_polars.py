"""The Data Explorer's tables for polars (see krarkode_data for the protocol).

Everything is computed with polars expressions, so a session that only uses polars needs
neither pandas nor numpy. Where polars differs from pandas, polars' meaning is kept: a
null is null (shown as NULL, not Python's None) and NaN is a number, so "is null" and
the null count don't count NaN; a polars frame has no row labels.
"""

import datetime
import html
import math

import krarkode_data as kd

pl = None  # polars, imported by the first Table (the user's code already has)

ROW = "__krarkode_row__"  # the row-position column of a sort or filter query


def load():
    global pl
    if pl is None:
        import polars

        pl = polars


def as_frame(obj):
    if isinstance(obj, pl.Series):
        return obj.to_frame(obj.name or "value")
    return obj


# --- Types -------------------------------------------------------------------------


def display_type(dtype):
    """Positron's display type for a polars dtype."""
    if dtype.is_integer():
        return "integer"
    if dtype.is_float():
        return "floating"
    return {
        pl.Boolean: "boolean",
        pl.String: "string",
        pl.Categorical: "string",
        pl.Enum: "string",
        pl.Decimal: "decimal",
        pl.Date: "date",
        pl.Datetime: "datetime",
        pl.Time: "time",
        pl.Duration: "interval",
        pl.List: "array",
        pl.Array: "array",
        pl.Struct: "struct",
        pl.Binary: "object",
        pl.Object: "object",
    }.get(dtype.base_type(), "unknown")


def column_schema(frame, index):
    dtype = frame.dtypes[index]
    schema = {
        "column_name": frame.columns[index],
        "column_index": index,
        "type_name": str(dtype),
        "type_display": display_type(dtype),
    }
    timezone = getattr(dtype, "time_zone", None)
    if timezone is not None:
        schema["timezone"] = str(timezone)
    return schema


def _texts(series):
    """A Series of values that polars can't cast to text, as the grid shows them: the
    str() of each Python value ([1, 2] for a list, {'a': 1} for a struct)."""
    return pl.Series(series.name, [None if v is None else str(v) for v in series.to_list()], dtype=pl.String)


def _as_text(column, dtype):
    """A column expression as text."""
    if display_type(dtype) in ("array", "struct", "object"):
        return column.map_batches(_texts, return_dtype=pl.String)
    return column.cast(pl.String)


# --- Row filters -------------------------------------------------------------------


def _coerce(dtype, text):
    """A filter's value (always a string) in the column's type."""
    kind = display_type(dtype)
    if kind in ("integer", "floating", "decimal"):
        return float(text)
    if kind in ("datetime", "date"):
        stamp = datetime.datetime.fromisoformat(text.strip())
        if kind == "date":
            return stamp.date()
        timezone = getattr(dtype, "time_zone", None)
        if timezone is not None and stamp.tzinfo is None:
            import zoneinfo

            stamp = stamp.replace(tzinfo=zoneinfo.ZoneInfo(timezone))
        return stamp
    if kind == "boolean":
        return text.strip().lower() in ("true", "1", "yes")
    return text


def _compare(column, dtype, op, value):
    values = column
    if display_type(dtype) in ("string", "object", "array", "struct"):
        values = _as_text(column, dtype)
    if op == "=":
        return values == value
    if op == "!=":
        return (values != value) & column.is_not_null()
    if op == "<":
        return values < value
    if op == "<=":
        return values <= value
    if op == ">":
        return values > value
    if op == ">=":
        return values >= value
    raise ValueError(f"unknown comparison {op!r}")


def row_filter_expr(frame, row_filter):
    """A boolean expression: which rows a row filter keeps (null counts as no)."""
    index = row_filter["column_schema"]["column_index"]
    column = pl.nth(index)
    dtype = frame.dtypes[index]
    kind = row_filter["filter_type"]
    params = row_filter.get("params") or {}
    text = _as_text(column, dtype).fill_null("")
    if kind == "is_null":
        return column.is_null()
    if kind == "not_null":
        return column.is_not_null()
    if kind == "is_empty":
        return text == ""
    if kind == "not_empty":
        return text != ""
    if kind in ("is_true", "is_false"):
        return (column == (kind == "is_true")).fill_null(False)
    if kind == "compare":
        return _compare(column, dtype, params["op"], _coerce(dtype, params["value"]))
    if kind in ("between", "not_between"):
        low = _coerce(dtype, params["left_value"])
        high = _coerce(dtype, params["right_value"])
        inside = (_compare(column, dtype, ">=", low) & _compare(column, dtype, "<=", high)).fill_null(False)
        return inside if kind == "between" else ~inside & column.is_not_null()
    if kind == "search":
        term = params.get("term", "")
        sensitive = params.get("case_sensitive", False)
        how = params.get("search_type", "contains")
        if how == "regex_match":
            mask = text.str.contains(term if sensitive else f"(?i){term}")
        else:
            if not sensitive:
                text, term = text.str.to_lowercase(), term.lower()
            if how == "contains":
                mask = text.str.contains(term, literal=True)
            elif how == "not_contains":
                mask = ~text.str.contains(term, literal=True)
            elif how == "starts_with":
                mask = text.str.starts_with(term)
            elif how == "ends_with":
                mask = text.str.ends_with(term)
            else:
                raise ValueError(f"unknown search type {how!r}")
        return mask & column.is_not_null()
    if kind == "set_membership":
        member = text.is_in(list(params.get("values") or [])) & column.is_not_null()
        return member if params.get("inclusive", True) else ~member
    raise ValueError(f"unknown filter type {kind!r}")


# --- Convert to code ---------------------------------------------------------------


def _literal(dtype, text):
    """A filter's value as a Python literal, in the column's type (as _coerce); dates and
    times need `import datetime` (and zoneinfo with a time zone)."""
    kind = display_type(dtype)
    if kind in ("integer", "floating", "decimal"):
        return kd._number_literal(text)
    return repr(_coerce(dtype, text))


def filter_code(frame, row_filter):
    """One row filter as a polars expression (a null result drops the row, as filter
    does): the rows row_filter_expr keeps."""
    index = row_filter["column_schema"]["column_index"]
    dtype = frame.dtypes[index]
    col = f"pl.col({frame.columns[index]!r})"
    kind_display = display_type(dtype)
    if kind_display in ("array", "struct", "object"):
        # As the grid shows them ([2, 3]): str() of each Python value.
        text = (f"{col}.map_batches(lambda s: pl.Series([None if v is None else str(v) for v in s.to_list()],"
                " dtype=pl.String), return_dtype=pl.String)")
    elif kind_display == "string" and dtype == pl.String:
        text = col
    else:
        text = f"{col}.cast(pl.String)"
    kind = row_filter["filter_type"]
    params = row_filter.get("params") or {}
    if kind == "is_null":
        return f"{col}.is_null()"
    if kind == "not_null":
        return f"{col}.is_not_null()"
    if kind == "is_empty":
        return f"{text}.fill_null('') == ''"
    if kind == "not_empty":
        return f"{text}.fill_null('') != ''"
    if kind == "is_true":
        return col
    if kind == "is_false":
        return f"~{col}"
    if kind == "compare":
        op, value = params["op"], _literal(dtype, params["value"])
        left = text if kind_display in ("string", "object", "array", "struct") else col
        return f"{left} {'==' if op == '=' else op} {value}"
    if kind in ("between", "not_between"):
        low, high = _literal(dtype, params["left_value"]), _literal(dtype, params["right_value"])
        inside = f"{col}.is_between({low}, {high})"
        return inside if kind == "between" else f"~{inside}"
    if kind == "search":
        term = params.get("term", "")
        sensitive = bool(params.get("case_sensitive", False))
        how = params.get("search_type", "contains")
        if how == "regex_match":
            return f"{text}.str.contains({(term if sensitive else '(?i)' + term)!r})"
        if not sensitive:
            text, term = f"{text}.str.to_lowercase()", term.lower()
        if how == "contains":
            return f"{text}.str.contains({term!r}, literal=True)"
        if how == "not_contains":
            return f"~{text}.str.contains({term!r}, literal=True)"
        if how == "starts_with":
            return f"{text}.str.starts_with({term!r})"
        if how == "ends_with":
            return f"{text}.str.ends_with({term!r})"
        raise ValueError(f"unknown search type {how!r}")
    if kind == "set_membership":
        member = f"{text}.is_in({list(params.get('values') or [])!r})"
        # Outside the set keeps nulls, as the view does.
        return member if params.get("inclusive", True) else f"~{member}.fill_null(False)"
    raise ValueError(f"unknown filter type {kind!r}")


def polars_code(table, row_filters, sort_keys):
    """The polars code for a view: one filter, then a stable sort, nulls last."""
    if not table.expression:
        return kd.no_expression(table)
    frame = table.frame
    ref, result = kd.code_target(table.expression)
    filters = kd.active_filters(row_filters)
    if not filters and not sort_keys:
        return [ref]
    lines, current = [], ref
    if filters:
        mask = kd.combine((f.get("condition", "and"), filter_code(frame, f)) for f in filters)
        current += f".filter({mask})"
    if sort_keys:
        names = [frame.columns[key["column_index"]] for key in sort_keys]
        descending = [not key["ascending"] for key in sort_keys]
        by, down = (names[0], descending[0]) if len(names) == 1 else (names, descending)
        current += f".sort({by!r}, descending={down!r}, nulls_last=True, maintain_order=True)"
    imports = [m for m in ("datetime", "zoneinfo") if f"{m}." in current]
    if imports:
        lines.append(f"import {', '.join(imports)}")
    lines.append(f"{result} = {current}")
    return lines


# --- Column profiles ---------------------------------------------------------------


def _numbers(values):
    """A column's finite values as floats (empty if it has none, or isn't numeric)."""
    try:
        numbers = values.cast(pl.Float64, strict=False).drop_nulls()
    except Exception:
        return pl.Series([], dtype=pl.Float64)
    return numbers.filter(numbers.is_finite())


def _bin_count(numbers, method, most):
    """How many bins numpy's histogram_bin_edges would choose for numbers (at most most)."""
    n = len(numbers)
    spread = numbers.max() - numbers.min()
    if method == "sturges":
        width = spread / (math.log2(n) + 1)
    elif method == "freedman_diaconis":
        iqr = numbers.quantile(0.75, interpolation="linear") - numbers.quantile(0.25, interpolation="linear")
        width = 2 * iqr * n ** (-1 / 3)
    else:  # scott
        width = (24 * math.pi**0.5 / n) ** (1 / 3) * numbers.std(ddof=0)
    bins = math.ceil(spread / width) if width else 1
    return max(1, min(most, bins))


def _histogram(values, params, options):
    numbers = _numbers(values)
    if numbers.is_empty():
        return {"bin_edges": [], "bin_counts": [], "quantiles": []}
    most = max(1, int(params.get("num_bins") or 20))
    method = params.get("method", "fixed")
    low, high = numbers.min(), numbers.max()
    bins = most if method == "fixed" or low == high else _bin_count(numbers, method, most)
    if low == high:  # as numpy: one value gets a bin of width 1 around it
        low, high = low - 0.5, high + 0.5
    edges = [low + (high - low) * i / bins for i in range(bins)] + [high]
    positions = ((numbers - low) / (high - low) * bins).floor().cast(pl.Int64).clip(0, bins - 1)
    counts = [0] * bins
    for position, count in positions.value_counts().iter_rows():
        counts[position] = count
    quantiles = [
        {"q": q, "value": kd.format_number(numbers.quantile(q, interpolation="linear"), options), "exact": True}
        for q in params.get("quantiles") or []
    ]
    return {
        "bin_edges": [kd.format_number(e, options) for e in edges],
        "bin_counts": counts,
        "quantiles": quantiles,
    }


def _frequency_table(values, params, options):
    """The most common values, as text; ties in the order they first appear."""
    limit = max(1, int(params.get("limit") or 10))
    present = values.drop_nulls()
    text = present.to_frame("v").select(_as_text(pl.col("v"), present.dtype)).to_series()
    counts = (
        text.to_frame("v")
        .group_by("v", maintain_order=True)
        .len()
        .sort("len", descending=True, maintain_order=True)
    )
    top = counts.head(limit)
    other = int(counts["len"][limit:].sum()) if counts.height > limit else None
    return {
        "values": [kd.format_value(v, options) for v in top["v"].to_list()],
        "counts": [int(c) for c in top["len"].to_list()],
        "other_count": other,
    }


def _show_date(value, kind, options):
    if kind == "date" and isinstance(value, datetime.datetime):
        return str(value.date())
    return kd.format_value(value, options)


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
    present = values.drop_nulls()
    if kind in ("integer", "floating", "decimal"):
        numbers = present.cast(pl.Float64, strict=False).drop_nulls()
        if numbers.is_empty():
            stats["number_stats"] = {}
        else:
            finite = numbers.filter(numbers.is_finite())
            whole = present if kind == "integer" else numbers  # integers stay integers
            nan = float("nan")
            stats["number_stats"] = {
                "min_value": kd.format_value(whole.min(), options),
                "max_value": kd.format_value(whole.max(), options),
                "mean": kd.format_value(finite.mean() if len(finite) else nan, options),
                "median": kd.format_value(finite.median() if len(finite) else nan, options),
                "stdev": kd.format_value(finite.std() if len(finite) > 1 else nan, options),
            }
    elif kind == "string":
        text = present.cast(pl.String)
        stats["string_stats"] = {"num_empty": int((text == "").sum()), "num_unique": int(text.n_unique())}
    elif kind == "boolean":
        true = int(present.sum())
        stats["boolean_stats"] = {"true_count": true, "false_count": len(present) - true}
    elif kind in ("date", "datetime"):
        if present.is_empty():
            dates = {"num_unique": 0}
        else:
            dates = {
                "num_unique": int(present.n_unique()),
                "min_date": _show_date(present.min(), kind, options),
                "mean_date": _show_date(present.mean(), kind, options),
                "median_date": _show_date(present.median(), kind, options),
                "max_date": _show_date(present.max(), kind, options),
            }
        if kind == "date":
            stats["date_stats"] = dates
        else:
            dates["timezone"] = getattr(values.dtype, "time_zone", None)
            stats["datetime_stats"] = dates
    else:
        try:
            unique = int(present.n_unique())
        except Exception:
            unique = None
        stats["other_stats"] = {"num_unique": unique}
    return stats


def column_profile(values, specs, options):
    """One column's requested profiles, as in Ark's return_column_profiles."""
    kind = display_type(values.dtype)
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
            out["null_count"] = int(values.null_count())
        elif what == "summary_stats":
            out["summary_stats"] = _summary_stats(values, kind, options)
        elif what in ("small_histogram", "large_histogram"):
            out[what] = _histogram(values, params, options)
        elif what in ("small_frequency_table", "large_frequency_table"):
            out[what] = _frequency_table(values, params, options)
    return out


# --- Noticing changes --------------------------------------------------------------


def _cost(dtype):
    """A cell's hashing cost, as in krarkode_data (text costs TEXT_WEIGHT numbers)."""
    return 1 if dtype.is_numeric() or dtype.is_temporal() or dtype == pl.Boolean else kd.TEXT_WEIGHT


def fingerprint(frame):
    """What a table looked like: its shape, column names, types and a hash of its values
    (all of them, or a bounded sample, as krarkode_data.fingerprint). Past 200 columns,
    the types and values of evenly spread columns are compared: polars builds a dtype
    object per column, 60 ms for 100,000 of them, and the names alone take 7 ms. The
    digest is None when the values can't be hashed (an Object column): such a table
    counts as changed."""
    load()
    part = frame
    if part.width > kd.MAX_HASHED_COLUMNS:
        part = part[:, :: kd._step(part.width, kd.MAX_HASHED_COLUMNS)]
    dtypes = part.dtypes
    meta = (frame.shape, frame.columns, dtypes)
    try:
        per_row = max(sum(_cost(dtype) for dtype in dtypes), 1)
        rows = max(kd.FINGERPRINT_BUDGET // per_row, 2)
        digest = 0
        if part.height > rows:
            # The last row too, so an edit to the first or last row is always seen.
            digest = int(part.tail(1).hash_rows().sum())
            part = part.gather_every(kd._step(part.height, rows - 1))
        digest += int(part.hash_rows().sum())
    except Exception:
        digest = None
    return meta, digest


# --- One table ---------------------------------------------------------------------


class Table:
    """One open Data Explorer on a polars DataFrame or Series: the data, its sort keys and
    row filters, and the resulting row order (positions into the data, or None for all
    rows in order), computed when needed."""

    LIBRARY = "polars"

    def __init__(self, obj, name, expression=None):
        load()
        self.obj = obj
        self.frame = as_frame(obj)
        self.name = name
        self.expression = name if expression is None else expression  # as krarkode_data.Table
        self.sort_keys = []
        self.row_filters = []
        self._rows = None
        self._computed = False
        self.fingerprint = fingerprint(self.frame)

    def follow(self, obj):
        """As krarkode_data.Table.follow: None, "data_update" or "schema_update"."""
        same_frame = obj is self.obj and isinstance(obj, pl.DataFrame)
        frame = self.frame if same_frame else as_frame(obj)
        now = fingerprint(frame)
        if obj is self.obj and now == self.fingerprint and now[1] is not None:
            return None
        same_columns = now[0][1:] == self.fingerprint[0][1:]
        self.obj, self.frame, self.fingerprint = obj, frame, now
        self._forget()
        if same_columns:
            return "data_update"
        self.sort_keys, self.row_filters = [], []
        return "schema_update"

    def _forget(self):
        self._rows, self._computed = None, False

    @property
    def rows(self):
        if not self._computed:
            self._rows = self._compute_rows()
            self._computed = True
        return self._rows

    @property
    def num_rows(self):
        rows = self.rows
        return self.frame.height if rows is None else len(rows)

    def _mask(self, frame):
        mask = None
        for row_filter in self.row_filters:
            if row_filter.get("is_valid") is False:
                continue
            keep = row_filter_expr(frame, row_filter).fill_null(False)
            if mask is None:
                mask = keep
            elif row_filter.get("condition") == "or":
                mask = mask | keep
            else:
                mask = mask & keep
        return mask

    def _compute_rows(self):
        mask = self._mask(self.frame)
        if mask is None and not self.sort_keys:
            return None
        keys = [f"{ROW}{i}" for i in range(len(self.sort_keys))]
        columns = [pl.int_range(pl.len(), dtype=pl.UInt32).alias(ROW)]
        columns += [pl.nth(key["column_index"]).alias(name) for key, name in zip(self.sort_keys, keys)]
        if mask is None:
            query = self.frame.lazy().select(columns)
        else:
            keep = f"{ROW}keep"
            query = self.frame.lazy().select(columns + [mask.alias(keep)]).filter(pl.col(keep)).drop(keep)
        if keys:
            descending = [not key["ascending"] for key in self.sort_keys]
            try:
                return query.sort(keys, descending=descending, nulls_last=True, maintain_order=True).collect()[ROW]
            except Exception:  # a type polars can't sort (Object, say): sort by its text
                text = [_as_text(pl.col(name), self.frame.dtypes[key["column_index"]]) for key, name in zip(self.sort_keys, keys)]
                query = query.with_columns(text)
                return query.sort(keys, descending=descending, nulls_last=True, maintain_order=True).collect()[ROW]
        return query.collect()[ROW]

    def state(self):
        return kd.table_state(self, self.num_rows, self.frame.height, self.frame.width, False)

    def schema(self, column_indices):
        count = self.frame.width
        return {"columns": [column_schema(self.frame, i) for i in column_indices if 0 <= i < count]}

    def _picked(self, spec):
        positions = kd._positions(spec, self.num_rows)
        rows = self.rows
        return positions if rows is None else rows.gather(positions)

    def values(self, columns, options):
        out = []
        for selection in columns:
            column = self.frame.to_series(selection["column_index"]).gather(self._picked(selection["spec"]))
            out.append([kd.NULL if v is None else kd.format_value(v, options) for v in column.to_list()])
        return {"columns": out}

    def row_labels(self, selection, options):
        """A polars frame has no row labels (has_row_labels is false): its row numbers."""
        picked = self._picked(selection)
        picked = picked if isinstance(picked, list) else picked.to_list()
        return {"row_labels": [[str(i) for i in picked]]}

    def set_sort(self, sort_keys):
        self.sort_keys = list(sort_keys)
        self._forget()

    def set_row_filters(self, filters):
        checked = []
        had_errors = False
        for row_filter in filters:
            row_filter = dict(row_filter)
            try:
                self.frame.head(1).select(row_filter_expr(self.frame, row_filter))
                row_filter["is_valid"] = True
                row_filter["error_message"] = None
            except Exception as err:
                row_filter["is_valid"] = False
                row_filter["error_message"] = f"{type(err).__name__}: {err}"
                had_errors = True
            checked.append(row_filter)
        self.row_filters = checked
        self._forget()
        try:
            selected = self.num_rows
        except Exception as err:  # valid on one row, but not on all of them
            for row_filter in self.row_filters:
                row_filter["is_valid"], row_filter["error_message"] = False, f"{type(err).__name__}: {err}"
            self._forget()
            selected, had_errors = self.num_rows, True
        return {"selected_num_rows": int(selected), "had_errors": had_errors}

    def search_schema(self, filters, sort_order):
        names, kinds = self.frame.columns, [display_type(d) for d in self.frame.dtypes]
        matches = []
        for index, name in enumerate(names):
            keep = True
            for column_filter in filters:
                params = column_filter.get("params") or {}
                if column_filter.get("filter_type") == "text_search":
                    keep = kd._name_matches(name, params)
                elif column_filter.get("filter_type") == "match_data_types":
                    keep = kinds[index] in (params.get("display_types") or [])
                if not keep:
                    break
            if keep:
                matches.append(index)
        if sort_order in ("ascending_name", "descending_name"):
            matches.sort(key=lambda i: names[i].lower(), reverse=sort_order == "descending_name")
        elif sort_order in ("ascending_type", "descending_type"):
            matches.sort(key=lambda i: kinds[i], reverse=sort_order == "descending_type")
        return {"matches": matches}

    def _shown(self):
        """The frame as shown: filtered and sorted."""
        rows = self.rows
        return self.frame if rows is None else self.frame.select(pl.all().gather(rows))

    def profiles(self, requests, options):
        shown = self._shown()
        return [
            column_profile(shown.to_series(request["column_index"]), request.get("profiles") or [], options)
            for request in requests
        ]

    def convert_to_code(self, row_filters, sort_keys):
        return polars_code(self, row_filters, sort_keys)

    def export(self, selection, fmt):
        frame = self._shown()
        kind = selection.get("kind")
        sel = selection.get("selection") or {}
        if kind == "single_cell":
            frame = frame[sel["row_index"]: sel["row_index"] + 1, sel["column_index"]: sel["column_index"] + 1]
        elif kind == "cell_range":
            frame = frame[
                sel["first_row_index"]: sel["last_row_index"] + 1,
                sel["first_column_index"]: sel["last_column_index"] + 1,
            ]
        elif kind == "row_range":
            frame = frame[sel["first_index"]: sel["last_index"] + 1]
        elif kind == "column_range":
            frame = frame[:, sel["first_index"]: sel["last_index"] + 1]
        elif kind == "row_indices":
            frame = frame.select(pl.all().gather(sel["indices"]))
        elif kind == "column_indices":
            frame = frame.select(pl.nth(list(sel["indices"])))
        if fmt == "html":
            return {"data": _html(frame), "format": fmt}
        # CSV has no nested values: those columns are written as their text.
        flat = frame.with_columns(
            _as_text(pl.col(name), dtype).alias(name)
            for name, dtype in frame.schema.items()
            if display_type(dtype) in ("array", "struct", "object")
        )
        return {"data": flat.write_csv(separator="\t" if fmt == "tsv" else ","), "format": fmt}


def _html(frame):
    """An HTML table like pandas' to_html (polars has none)."""

    def cell(value):
        return "" if value is None else html.escape(str(value))

    head = "".join(f"<th>{cell(name)}</th>" for name in frame.columns)
    body = "".join(
        "<tr>" + "".join(f"<td>{cell(v)}</td>" for v in row) + "</tr>\n" for row in frame.iter_rows()
    )
    return f'<table border="1" class="dataframe">\n<thead><tr>{head}</tr></thead>\n<tbody>\n{body}</tbody>\n</table>'

