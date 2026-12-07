# krarkode: runs one background job's script, as RStudio's "Source as Background Job"
# does: in the job's working directory, the code echoed with its output, optionally
# with a copy of the session's global environment first, and its objects saved for
# the session afterwards. Settings come from the environment (KRARKODE_JOB_*). The
# result is written to KRARKODE_JOB_RESULT: "succeeded" or "failed" (none if stopped).
local({
  env <- function(name) Sys.getenv(paste0("KRARKODE_JOB_", name))
  setwd(env("DIR"))
  if (nzchar(env("IMPORT")) && file.exists(env("IMPORT"))) {
    load(env("IMPORT"), envir = globalenv())
    unlink(env("IMPORT"))
    cat("(the session's global environment, copied in)\n\n")
  }
})
.krarkode_job_ok <- tryCatch(
  {
    source(Sys.getenv("KRARKODE_JOB_SCRIPT"), echo = TRUE, max.deparse.length = Inf,
           local = globalenv(), encoding = Sys.getenv("KRARKODE_JOB_ENCODING", "unknown"),
           prompt.echo = "> ", spaced = FALSE)
    TRUE
  },
  error = function(e) {
    # As R says it at the top level: a stop() in the script itself has no call
    # (source()'s eval() is not the user's).
    call <- conditionCall(e)
    if (!is.null(call) && identical(call[[1L]], quote(eval))) call <- NULL
    cat("Error", if (!is.null(call)) paste0(" in ", deparse(call, nlines = 1L)), ": ",
        conditionMessage(e), "\n", sep = "", file = stderr())
    FALSE
  }
)
local({
  ok <- get(".krarkode_job_ok", envir = globalenv())
  rm(".krarkode_job_ok", envir = globalenv())
  export <- Sys.getenv("KRARKODE_JOB_EXPORT")
  if (ok && nzchar(export)) {
    suppressWarnings(save(list = ls(globalenv(), all.names = TRUE), envir = globalenv(), file = export))
  }
  writeLines(if (ok) "succeeded" else "failed", Sys.getenv("KRARKODE_JOB_RESULT"))
  if (!ok) quit(save = "no", status = 1L)
})
