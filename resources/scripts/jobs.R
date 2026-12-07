# krarkode: RStudio's background jobs API (rstudioapi::jobRunScript, jobAdd,
# jobSetProgress, ...), which Ark doesn't have. rstudioapi calls .rs.api.<name> in
# tools:rstudio (Ark has no job functions there); these write one JSON line per change to the session's
# jobs/events.jsonl, which krarkode reads into its Background Jobs view. A script job
# (runScriptJob) is started by krarkode, in an R of its own; the others are jobs a
# package reports its own work through.
local({
  dir <- file.path(dirname(Sys.getenv("ARK_CONNECTION_FILE")), "jobs")
  events <- file.path(dir, "events.jsonl")
  registry <- new.env(parent = emptyenv()) # id -> list(name, state, actions)
  count <- 0L

  quote_json <- function(x) {
    x <- enc2utf8(as.character(x))
    x <- gsub("\\", "\\\\", x, fixed = TRUE)
    x <- gsub("\"", "\\\"", x, fixed = TRUE)
    x <- gsub("\n", "\\n", x, fixed = TRUE)
    x <- gsub("\r", "\\r", x, fixed = TRUE)
    x <- gsub("\t", "\\t", x, fixed = TRUE)
    x <- gsub("[\001-\037]", "", x, useBytes = FALSE)
    paste0("\"", x, "\"")
  }

  json <- function(fields) {
    fields <- Filter(Negate(is.null), fields)
    values <- vapply(fields, function(v) {
      if (is.logical(v)) {
        if (isTRUE(v)) "true" else "false"
      } else if (is.numeric(v)) {
        if (is.finite(v)) format(v, scientific = FALSE) else "null"
      } else {
        quote_json(paste(v, collapse = "\n"))
      }
    }, character(1))
    paste0("{", paste0(quote_json(names(fields)), ":", values, collapse = ","), "}")
  }

  emit <- function(...) {
    dir.create(dir, showWarnings = FALSE, recursive = TRUE)
    cat(json(list(..., time = as.numeric(Sys.time()) * 1000)), "\n", file = events, append = TRUE, sep = "")
  }

  new_id <- function() {
    count <<- count + 1L
    sprintf("%s-%d-%d", format(Sys.time(), "%H%M%S"), Sys.getpid(), count)
  }

  check_job <- function(job) {
    if (!is.character(job) || length(job) != 1L || !nzchar(job)) {
      stop("job must be a job ID, as returned by jobAdd() or jobRunScript()", call. = FALSE)
    }
    job
  }

  api <- list(
    addJob = function(name, status = "", progressUnits = 0L, actions = NULL, running = FALSE,
                      autoRemove = TRUE, show = TRUE) {
      id <- new_id()
      assign(id, list(name = name, state = if (running) "running" else "idle", actions = actions), envir = registry)
      emit(type = "add", id = id, name = as.character(name), status = as.character(status),
           total = as.numeric(progressUnits), running = isTRUE(running), autoRemove = isTRUE(autoRemove),
           show = isTRUE(show), actions = paste(names(actions), collapse = ","))
      id
    },
    addJobOutput = function(job, output, error = FALSE) {
      emit(type = "output", id = check_job(job), output = paste(output, collapse = "\n"), error = isTRUE(error))
      invisible(NULL)
    },
    addJobProgress = function(job, units) {
      emit(type = "progress", id = check_job(job), units = as.numeric(units), add = TRUE)
      invisible(NULL)
    },
    setJobProgress = function(job, units) {
      emit(type = "progress", id = check_job(job), units = as.numeric(units), add = FALSE)
      invisible(NULL)
    },
    setJobStatus = function(job, status) {
      emit(type = "status", id = check_job(job), status = as.character(status))
      invisible(NULL)
    },
    setJobState = function(job, state) {
      job <- check_job(job)
      allowed <- c("idle", "running", "succeeded", "cancelled", "failed")
      if (!state %in% allowed) {
        stop("state must be one of: ", paste(allowed, collapse = ", "), call. = FALSE)
      }
      if (exists(job, envir = registry, inherits = FALSE)) {
        info <- get(job, envir = registry)
        info$state <- state
        assign(job, info, envir = registry)
      }
      emit(type = "state", id = job, state = state)
      invisible(NULL)
    },
    removeJob = function(job) {
      job <- check_job(job)
      if (exists(job, envir = registry, inherits = FALSE)) rm(list = job, envir = registry)
      emit(type = "remove", id = job)
      invisible(NULL)
    },
    getJobState = function(job) {
      job <- check_job(job)
      if (exists(job, envir = registry, inherits = FALSE)) {
        return(get(job, envir = registry)$state)
      }
      # A script job: krarkode writes its state beside the events.
      f <- file.path(dir, paste0(job, ".state"))
      if (file.exists(f)) readLines(f, n = 1L, warn = FALSE) else "unknown"
    },
    listJobs = function() {
      ids <- ls(registry)
      lapply(stats::setNames(ids, ids), function(id) {
        info <- get(id, envir = registry)
        list(id = id, name = info$name, state = info$state)
      })
    },
    runScriptJob = function(path, name = NULL, encoding = "unknown", workingDir = NULL,
                            importEnv = FALSE, exportEnv = "") {
      path <- normalizePath(path, mustWork = TRUE)
      id <- new_id()
      import <- ""
      if (isTRUE(importEnv)) {
        dir.create(dir, showWarnings = FALSE, recursive = TRUE)
        import <- file.path(dir, paste0(id, ".import.RData"))
        # (A warning that an environment's package "may not be available" says nothing here.)
        suppressWarnings(save(list = ls(globalenv(), all.names = TRUE), envir = globalenv(), file = import))
      }
      emit(type = "run", id = id, path = path,
           name = if (is.null(name)) basename(path) else as.character(name),
           encoding = as.character(encoding),
           workingDir = if (is.null(workingDir)) dirname(path) else normalizePath(workingDir, mustWork = TRUE),
           importFile = import, exportEnv = as.character(exportEnv))
      id
    }
  )

  # A job's action ("stop"), when its Stop button is pressed: krarkode runs this.
  run_action <- function(job, action) {
    if (exists(job, envir = registry, inherits = FALSE)) {
      f <- get(job, envir = registry)$actions[[action]]
      if (is.function(f)) f(job)
    }
    invisible(NULL)
  }

  # Ark's tools:rstudio is locked, so rstudioapi can't find these there: its lookup
  # (findFun, hasFun) is wrapped when it loads, to answer these names with these
  # functions and leave the rest to Ark. They are also in tools:krarkode, for code that
  # calls .rs.api.<name> itself, with the Stop button's helper.
  tools <- if ("tools:krarkode" %in% search()) as.environment("tools:krarkode") else attach(NULL, name = "tools:krarkode")
  for (name in names(api)) {
    assign(paste0(".rs.api.", name), api[[name]], envir = tools)
  }
  assign(".krarkode_job_action", run_action, envir = tools)

  patch <- function(...) {
    ns <- asNamespace("rstudioapi")
    find0 <- get("findFun", envir = ns)
    has0 <- get("hasFun", envir = ns)
    if (isTRUE(attr(find0, "krarkode"))) {
      return(invisible(NULL))
    }
    find1 <- function(name, ...) {
      if (is.character(name) && length(name) == 1L && name %in% names(api)) api[[name]] else find0(name, ...)
    }
    has1 <- function(name, ...) {
      if (is.character(name) && length(name) == 1L && name %in% names(api)) TRUE else has0(name, ...)
    }
    attr(find1, "krarkode") <- TRUE
    utils::assignInNamespace("findFun", find1, ns = "rstudioapi")
    utils::assignInNamespace("hasFun", has1, ns = "rstudioapi")
    invisible(NULL)
  }
  if (isNamespaceLoaded("rstudioapi")) {
    patch()
  } else {
    setHook(packageEvent("rstudioapi", "onLoad"), patch)
  }
})
