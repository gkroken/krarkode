# krarkode: every open database connection in the Connections pane, whatever made it.
#
# The RStudio/Positron Connections pane lists a connection only if its driver calls the
# connectionObserver in dbConnect() (odbc does; RPostgres and ROracle don't), so a
# connection made by DBI::dbConnect(RPostgres::Postgres(), ...), or returned by a
# package's own con_*() function, never shows. Instead, after each top-level command
# this looks at the global environment: each DBI connection (or pool) bound there is
# registered with Ark's connectionObserver under its variable's name, and closed there
# once it is disconnected, removed or reassigned. Browsing uses the database's own
# catalogue (PostgreSQL, Oracle) or DBI (anything else); nothing is queried until the
# pane asks. odbc connections are left to odbc, which registers them itself.
local({
  registry <- new.env(parent = emptyenv()) # variable name -> list(con, type, host)

  is_connection <- function(x) {
    if (inherits(x, "Pool")) {
      return(TRUE)
    }
    isS4(x) && methods::is(x, "DBIConnection") && !methods::is(x, "OdbcConnection")
  }

  is_valid <- function(x) {
    tryCatch(isTRUE(DBI::dbIsValid(x)), error = function(e) TRUE)
  }

  # "postgres", "oracle" or "dbi", from the connection's class (a pool's, from one of
  # its connections).
  dialect <- function(x) {
    cls <- if (inherits(x, "Pool")) {
      tryCatch({
        con <- pool::poolCheckout(x)
        on.exit(pool::poolReturn(con))
        class(con)
      }, error = function(e) character())
    } else {
      class(x)
    }
    if (any(cls %in% c("PqConnection", "RedshiftConnection"))) {
      "postgres"
    } else if (any(cls %in% "OraConnection")) {
      "oracle"
    } else {
      "dbi"
    }
  }

  # Where it points, for the pane's subtitle: host/database and the user.
  describe <- function(x, kind) {
    info <- tryCatch(DBI::dbGetInfo(x), error = function(e) list())
    pick <- function(...) {
      for (k in c(...)) {
        v <- info[[k]]
        if (length(v) == 1 && !is.na(v) && nzchar(as.character(v))) return(as.character(v))
      }
      ""
    }
    where <- switch(kind,
      postgres = paste0(pick("host"), if (nzchar(pick("port"))) paste0(":", pick("port")), "/", pick("dbname")),
      oracle = pick("dbname"),
      pick("dbname", "host")
    )
    user <- pick("username", "user")
    label <- if (nzchar(user)) paste0(user, "@", where) else where
    if (nzchar(label)) label else class(x)[1]
  }

  type_of <- function(x, kind) {
    switch(kind,
      postgres = "PostgreSQL",
      oracle = "Oracle",
      if (inherits(x, "Pool")) "pool" else sub("Connection$", "", class(x)[1])
    )
  }

  query <- function(con, sql) DBI::dbGetQuery(con, sql)
  q <- function(con, s) as.character(DBI::dbQuoteString(con, s))

  # A table as SQL: "schema"."table", or "table".
  target <- function(con, schema, table) {
    id <- if (is.null(schema)) DBI::Id(table = table) else DBI::Id(schema = schema, table = table)
    as.character(DBI::dbQuoteIdentifier(con, id))
  }

  # The object the pane asked about: list(schema = "x", table = "y") or
  # list(schema = "x", view = "y").
  object_of <- function(args) {
    name <- args[["table"]] %||% args[["view"]]
    list(schema = args[["schema"]], name = name)
  }
  `%||%` <- function(a, b) if (is.null(a)) b else a

  frame <- function(name, type) {
    data.frame(name = as.character(name), type = rep_len(as.character(type), length(name)),
               stringsAsFactors = FALSE)
  }

  list_objects <- function(con, kind, args) {
    schema <- args[["schema"]]
    if (kind == "postgres") {
      if (is.null(schema)) {
        rows <- query(con, paste(
          "SELECT nspname AS name FROM pg_catalog.pg_namespace",
          "WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'",
          "AND has_schema_privilege(nspname, 'USAGE') ORDER BY nspname"))
        return(frame(rows$name, "schema"))
      }
      rows <- query(con, paste0(
        "SELECT table_name AS name, CASE WHEN table_type = 'VIEW' THEN 'view' ELSE 'table' END AS type ",
        "FROM information_schema.tables WHERE table_schema = ", q(con, schema),
        " UNION ALL SELECT matviewname, 'view' FROM pg_catalog.pg_matviews WHERE schemaname = ", q(con, schema),
        " ORDER BY 1"))
      return(frame(rows$name, rows$type))
    }
    if (kind == "oracle") {
      if (is.null(schema)) {
        owners <- "SELECT owner FROM all_tables UNION SELECT owner FROM all_views"
        rows <- tryCatch(
          query(con, paste0("SELECT owner AS name FROM (", owners, ") WHERE owner NOT IN ",
                            "(SELECT username FROM all_users WHERE oracle_maintained = 'Y') ORDER BY 1")),
          # Before 12c there is no oracle_maintained: every owner.
          error = function(e) query(con, paste0("SELECT owner AS name FROM (", owners, ") ORDER BY 1")))
        names(rows) <- tolower(names(rows))
        return(frame(rows$name, "schema"))
      }
      rows <- query(con, paste0(
        "SELECT table_name AS name, 'table' AS type FROM all_tables WHERE owner = ", q(con, schema),
        " UNION ALL SELECT view_name, 'view' FROM all_views WHERE owner = ", q(con, schema),
        " ORDER BY 1"))
      names(rows) <- tolower(names(rows))
      return(frame(rows$name, rows$type))
    }
    frame(DBI::dbListTables(con), "table")
  }

  list_columns <- function(con, kind, args) {
    obj <- object_of(args)
    rows <- NULL
    if (kind == "postgres") {
      rows <- query(con, paste0(
        "SELECT column_name AS name, data_type AS type FROM information_schema.columns ",
        "WHERE table_schema = ", q(con, obj$schema), " AND table_name = ", q(con, obj$name),
        " ORDER BY ordinal_position"))
    } else if (kind == "oracle") {
      rows <- query(con, paste0(
        "SELECT column_name AS name, data_type AS type FROM all_tab_columns ",
        "WHERE owner = ", q(con, obj$schema), " AND table_name = ", q(con, obj$name),
        " ORDER BY column_id"))
      names(rows) <- tolower(names(rows))
    }
    if (!is.null(rows) && nrow(rows) > 0) {
      return(frame(rows$name, rows$type))
    }
    # Anything else, and PostgreSQL's materialized views (not in information_schema):
    # the R classes of an empty result.
    sql <- paste("SELECT * FROM", target(con, obj$schema, obj$name))
    empty <- query(con, if (kind == "oracle") paste(sql, "WHERE 1 = 0") else paste(sql, "LIMIT 0"))
    frame(names(empty), vapply(empty, function(col) class(col)[1], ""))
  }

  preview <- function(con, kind, limit, args) {
    obj <- object_of(args)
    sql <- paste("SELECT * FROM", target(con, obj$schema, obj$name))
    limit <- as.integer(limit)
    query(con, if (kind == "oracle") paste(sql, "WHERE ROWNUM <=", limit) else paste(sql, "LIMIT", limit))
  }

  close_entry <- function(name) {
    entry <- registry[[name]]
    if (is.null(entry)) {
      return(invisible())
    }
    rm(list = name, envir = registry)
    observer <- getOption("connectionObserver")
    if (!is.null(observer$connectionClosed)) {
      try(observer$connectionClosed(entry$type, entry$host), silent = TRUE)
    }
    invisible()
  }

  open_entry <- function(name, con) {
    observer <- getOption("connectionObserver")
    kind <- dialect(con)
    type <- type_of(con, kind)
    # The variable's name is part of the host: the observer tells connections apart by
    # type and host, and two variables may point at the same database.
    host <- paste0(name, ": ", describe(con, kind))
    types <- if (kind == "dbi") {
      list(table = list(contains = "data"))
    } else {
      list(schema = list(contains = list(table = list(contains = "data"), view = list(contains = "data"))))
    }
    registry[[name]] <- list(con = con, type = type, host = host)
    on.exit(if (!opened) rm(list = name, envir = registry)) # tried again next command
    opened <- FALSE
    observer$connectionOpened(
      type = type,
      host = host,
      displayName = name,
      icon = NULL,
      connectCode = paste0("# `", name, "`, opened by R code in this session"),
      disconnect = function() {
        if (inherits(con, "Pool")) pool::poolClose(con) else DBI::dbDisconnect(con)
        close_entry(name)
      },
      listObjectTypes = function() types,
      listObjects = function(...) list_objects(con, kind, list(...)),
      listColumns = function(...) list_columns(con, kind, list(...)),
      previewObject = function(rowLimit, ...) preview(con, kind, rowLimit, list(...)),
      connectionObject = con
    )
    opened <- TRUE
    invisible()
  }

  sync <- function() {
    observer <- getOption("connectionObserver")
    if (is.null(observer$connectionOpened)) {
      return(invisible())
    }
    env <- globalenv()
    seen <- character()
    names <- ls(env)
    # Lazy bindings (delayedAssign, drake's loadd(lazy = "promise")) are left alone:
    # get() would force them. Base R can't tell without forcing; rlang can, and is
    # nearly always installed (dbplyr and drake need it). Without it they're forced.
    lazy <- if (length(names) && requireNamespace("rlang", quietly = TRUE)) {
      names[rlang::env_binding_are_lazy(env, names)]
    } else {
      character()
    }
    for (name in setdiff(names, lazy)) {
      if (bindingIsActive(name, env)) next
      x <- get(name, envir = env, inherits = FALSE)
      if (!is_connection(x)) next
      seen <- c(seen, name)
      entry <- registry[[name]]
      if (!is.null(entry) && identical(entry$con, x)) {
        if (!is_valid(x)) close_entry(name)
        next
      }
      close_entry(name) # reassigned to another connection
      if (is_valid(x)) open_entry(name, x)
    }
    for (name in setdiff(ls(registry), seen)) close_entry(name)
    invisible()
  }

  addTaskCallback(function(expr, value, ok, visible) {
    tryCatch(sync(), error = function(e) NULL)
    TRUE
  }, name = "krarkode-connections")

  # For tests: run the check once, and see what is registered.
  options(krarkode.connections = list(sync = sync, registry = registry))
})
