# Runs testthat tests for krarkode's Test Explorer, in an R of its own (Rscript), so a
# test can't change or stop the user's R session:
#
#   Rscript --no-echo testthat-run.R <spec.json>
#
# spec.json: {"testDir": ..., "package": name or null, "files": [file names] or null,
#             "desc": [labels down to one nested test] or null, "events": path}
#
# Each event goes to the events file as a line of JSON; what tests print goes to stdout
# as usual. Events: start_file, start_test, result, end_test, end, and fatal (an error
# outside any test, such as a package that fails to load) or missing (testthat isn't
# installed).
local({
    spec_path <- commandArgs(trailingOnly = TRUE)[[1]]
    events_of <- function(json) sub('.*"events"[[:space:]]*:[[:space:]]*"([^"]*)".*', "\\1", json)
    spec_text <- paste(readLines(spec_path, warn = FALSE, encoding = "UTF-8"), collapse = "\n")

    if (!requireNamespace("testthat", quietly = TRUE)) {
        # No jsonlite either, perhaps: a fixed line, the events path read by hand.
        writeLines('{"type":"missing","package":"testthat"}', events_of(spec_text))
        quit(status = 3)
    }
    spec <- jsonlite::fromJSON(spec_text, simplifyVector = FALSE)
    out <- file(spec$events, open = "a", encoding = "UTF-8")
    emit <- function(...) {
        writeLines(jsonlite::toJSON(list(...), auto_unbox = TRUE, null = "null", digits = NA), out)
        flush(out)
    }

    # Milliseconds: durations measured in R, not when the events are read.
    now <- function() round(as.numeric(Sys.time()) * 1000, 1)
    kind_of <- function(result) {
        for (k in c("error", "failure", "skip", "warning", "success")) {
            if (inherits(result, paste0("expectation_", k))) return(k)
        }
        "success"
    }
    where <- function(srcref) {
        if (is.null(srcref)) return(list(file = NULL, line = NULL, col = NULL))
        srcfile <- attr(srcref, "srcfile")
        file <- srcfile$filename
        if (!is.null(file) && !grepl("^(/|[A-Za-z]:)", file) && !is.null(srcfile$wd)) {
            file <- file.path(srcfile$wd, file)
        }
        list(file = file, line = srcref[[1]], col = srcref[[5]])
    }
    message_of <- function(result, kind) {
        msg <- conditionMessage(result)
        if (kind == "error" && !is.null(result$trace)) {
            trace <- tryCatch(format(result$trace, simplify = "branch"), error = function(e) character())
            if (length(trace)) msg <- paste0(msg, "\n\nBacktrace:\n", paste(trace, collapse = "\n"))
        }
        msg
    }

    Reporter <- R6::R6Class("KrarkodeReporter", inherit = testthat::Reporter, public = list(
        initialize = function(...) {
            super$initialize(...)
            self$capabilities$parallel_support <- TRUE
        },
        start_file = function(filename) emit(type = "start_file", file = filename),
        start_test = function(context, test) emit(type = "start_test", test = test, time = now()),
        add_result = function(context, test, result) {
            kind <- kind_of(result)
            at <- where(result$srcref)
            emit(
                type = "result", test = test, kind = kind,
                message = if (kind == "success") NULL else message_of(result, kind),
                file = at$file, line = at$line, col = at$col
            )
        },
        end_test = function(context, test) emit(type = "end_test", test = test, time = now()),
        end_reporter = function() emit(type = "end")
    ))

    version <- utils::packageVersion("testthat")
    desc <- if (is.null(spec$desc)) NULL else unlist(spec$desc)
    # One nested test (desc as a vector) needs testthat 3.3; before that, its outermost
    # block runs. Before 3.2, test_file() has no desc: the whole file runs.
    if (length(desc) > 1 && version < "3.3.0") desc <- desc[[1]]
    if (!is.null(desc) && version < "3.2.0") desc <- NULL
    load <- if (is.null(spec$package)) "none" else "source"
    files <- if (is.null(spec$files)) NULL else unlist(spec$files)
    reporter <- Reporter$new()

    tryCatch(
        {
            if (length(files) == 1 && !is.null(desc)) {
                testthat::test_file(
                    file.path(spec$testDir, files),
                    reporter = reporter, desc = desc,
                    package = spec$package, load_package = load
                )
            } else {
                # test_dir() matches filter against names without "test-" and ".R".
                filter <- NULL
                if (length(files)) {
                    names <- sub("\\.[rR]$", "", sub("^test[-_]?", "", files))
                    filter <- paste0("^(", paste(gsub("([][{}()+*^$|\\\\?.])", "\\\\\\1", names), collapse = "|"), ")$")
                }
                testthat::test_dir(
                    spec$testDir,
                    filter = filter, reporter = reporter,
                    package = spec$package, load_package = load,
                    stop_on_failure = FALSE, stop_on_warning = FALSE
                )
            }
        },
        error = function(e) emit(type = "fatal", message = conditionMessage(e))
    )
    close(out)
})
