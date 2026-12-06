# Tests for resources/scripts/connections.R, against a real PostgreSQL (and Oracle, when
# ORACLE_DSN is set), with a stand-in for Ark's connectionObserver that records what is
# registered. Run by atelier/connections-check.sh; prints "ok"/"FAIL" lines.
# Usage: Rscript connections_test.R <connections.R> <pg host> <pg port>
args <- commandArgs(trailingOnly = TRUE)
script <- args[1]
pg_host <- args[2]
pg_port <- as.integer(args[3])

failures <- 0
check <- function(name, ok, why = "") {
  ok <- isTRUE(ok)
  if (!ok) failures <<- failures + 1
  cat(if (ok) "ok" else "FAIL", name, if (!ok) paste0(": ", paste(why, collapse = " ")), "\n")
}

opened <- list()
closed <- character()
options(connectionObserver = list(
  connectionOpened = function(...) {
    a <- list(...)
    opened[[a$displayName]] <<- a
    invisible(a$displayName)
  },
  connectionClosed = function(type, host) closed <<- c(closed, host),
  connectionUpdated = function(...) NULL
))
source(script)
sync <- getOption("krarkode.connections")$sync
registry <- getOption("krarkode.connections")$registry

pg <- function() DBI::dbConnect(RPostgres::Postgres(), host = pg_host, port = pg_port,
                                user = "postgres", dbname = "postgres")

# The schema to browse: a table, a view, a materialized view, and names that need
# quoting.
setup <- pg()
for (sql in c(
  "CREATE SCHEMA sales",
  "CREATE TABLE sales.orders (id integer, amount numeric(10,2), placed date)",
  "INSERT INTO sales.orders SELECT g, g * 1.5, DATE '2026-01-01' + g FROM generate_series(1, 50) g",
  "CREATE VIEW sales.recent AS SELECT * FROM sales.orders WHERE id > 40",
  "CREATE MATERIALIZED VIEW sales.totals AS SELECT count(*) AS n, sum(amount) AS total FROM sales.orders",
  'CREATE TABLE sales."Odd ""name""" (x text)',
  "INSERT INTO sales.\"Odd \"\"name\"\"\" VALUES ('a'), ('b')"
)) DBI::dbExecute(setup, sql)
DBI::dbDisconnect(setup)

# As a package's con_*() does: the connection is made inside a function and returned,
# so no driver hook ever sees a variable.
con_from_function <- function() {
  con <- pg()
  con
}
con <- con_from_function()
sync()
o <- opened$con
check("a connection returned by a function is registered under its variable", !is.null(o), names(opened))
check("as PostgreSQL, its host naming the variable and the database",
      identical(o$type, "PostgreSQL") && grepl("^con: postgres@.*/postgres$", o$host), c(o$type, o$host))

schemas <- o$listObjects()
check("the schemas, without the system ones",
      "sales" %in% schemas$name && all(schemas$type == "schema") &&
        !any(c("pg_catalog", "information_schema") %in% schemas$name), schemas$name)
objs <- o$listObjects(schema = "sales")
want <- c(orders = "table", recent = "view", totals = "view", 'Odd "name"' = "table")
check("a schema's tables, views and materialized views",
      all(names(want) %in% objs$name) && all(objs$type[match(names(want), objs$name)] == want),
      paste(objs$name, objs$type))
cols <- o$listColumns(schema = "sales", table = "orders")
check("a table's columns with their types, in order",
      identical(cols$name, c("id", "amount", "placed")) && identical(cols$type[1], "integer"),
      paste(cols$name, cols$type))
mv <- o$listColumns(schema = "sales", view = "totals")
check("a materialized view's columns", identical(mv$name, c("n", "total")), paste(mv$name, mv$type))
prev <- o$previewObject(10, schema = "sales", table = "orders")
check("a preview has at most the rows asked for", is.data.frame(prev) && nrow(prev) == 10, nrow(prev))
odd <- o$previewObject(1000, schema = "sales", table = 'Odd "name"')
check("a name that needs quoting previews", nrow(odd) == 2, nrow(odd))
evil <- tryCatch(o$listObjects(schema = "x' OR '1'='1"), error = function(e) e)
check("a schema name can't change the query", is.data.frame(evil) && nrow(evil) == 0,
      if (is.data.frame(evil)) evil$name else conditionMessage(evil))

# Two variables on one database: two entries.
con2 <- pg()
sync()
check("a second connection to the same database is a second entry",
      !is.null(opened$con2) && !identical(opened$con2$host, opened$con$host), names(opened))
n_before <- length(opened)
sync()
check("an unchanged connection isn't registered again", length(opened) == n_before)

DBI::dbDisconnect(con)
sync()
check("dbDisconnect() closes it in the pane", o$host %in% closed && !exists("con", envir = registry), closed)
sync()
check("and it isn't registered again while the variable stays", sum(closed == o$host) == 1 && length(opened) == n_before)

host2 <- opened$con2$host
rm(con2)
sync()
check("removing the variable closes it", host2 %in% closed, closed)

forced <- FALSE
delayedAssign("lazy_con", {
  forced <<- TRUE
  pg()
})
sync()
check("a lazy binding isn't forced to look for a connection (rlang installed)",
      !forced && !exists("lazy_con", envir = registry), forced)
rm(lazy_con)

con3 <- pg()
sync()
opened$con3$disconnect()
check("Disconnect in the pane disconnects and closes it",
      !DBI::dbIsValid(con3) && opened$con3$host %in% closed && !exists("con3", envir = registry))
con3 <- pg()
sync()
check("reassigning the variable to a new connection registers that one", exists("con3", envir = registry))
DBI::dbDisconnect(con3)

pl <- pool::dbPool(RPostgres::Postgres(), host = pg_host, port = pg_port, user = "postgres", dbname = "postgres")
sync()
p <- opened$pl
check("a pool is registered, as its connections' database", !is.null(p) && identical(p$type, "PostgreSQL"), p$type)
check("and browses and previews through the pool",
      "orders" %in% p$listObjects(schema = "sales")$name &&
        nrow(p$previewObject(5, schema = "sales", table = "orders")) == 5)
p$disconnect()
check("Disconnect closes the pool", !DBI::dbIsValid(pl) && p$host %in% closed)

# Any other DBI driver: tables and columns through DBI.
duck <- DBI::dbConnect(duckdb::duckdb())
DBI::dbWriteTable(duck, "cars", head(mtcars))
sync()
d <- opened$duck
check("another DBI driver is registered", !is.null(d), names(opened))
check("with its tables, no schema level", identical(d$listObjects()$name, "cars") &&
        identical(names(d$listObjectTypes()), "table"))
dc <- d$listColumns(table = "cars")
check("its columns, by their R classes", identical(dc$name[1:2], c("mpg", "cyl")) && dc$type[1] == "numeric",
      paste(dc$name, dc$type))
check("and its preview", nrow(d$previewObject(3, table = "cars")) == 3)
DBI::dbDisconnect(duck, shutdown = TRUE)

# Not connections: nothing registered, nothing breaks.
n_before <- length(opened)
a_list <- list(1, 2)
a_frame <- mtcars
makeActiveBinding("an_active_binding", function() stop("must not be read"), globalenv())
sync()
check("other objects, and active bindings, are left alone", length(opened) == n_before)

# Oracle, when a database is given: ORACLE_DSN (e.g. //host:1521/FREEPDB1), ORACLE_USER,
# ORACLE_PASSWORD.
dsn <- Sys.getenv("ORACLE_DSN")
if (nzchar(dsn)) {
  ora <- DBI::dbConnect(ROracle::Oracle(), username = Sys.getenv("ORACLE_USER"),
                        password = Sys.getenv("ORACLE_PASSWORD"), dbname = dsn)
  user <- toupper(Sys.getenv("ORACLE_USER"))
  for (sql in c("CREATE TABLE fish (id NUMBER, species VARCHAR2(40), kg NUMBER(8,2))",
                "INSERT INTO fish SELECT level, 'cod', level * 2 FROM dual CONNECT BY level <= 30",
                "CREATE VIEW big_fish AS SELECT * FROM fish WHERE kg > 40")) {
    DBI::dbExecute(ora, sql)
  }
  DBI::dbCommit(ora)
  sync()
  r <- opened$ora
  check("an Oracle connection is registered", !is.null(r) && identical(r$type, "Oracle"), r$type)
  owners <- r$listObjects()$name
  check("Oracle: its schemas include the user's, not the system's", user %in% owners && !"SYS" %in% owners,
        head(owners, 20))
  ot <- r$listObjects(schema = user)
  check("Oracle: a schema's tables and views",
        all(c("FISH", "BIG_FISH") %in% ot$name) && ot$type[ot$name == "BIG_FISH"] == "view",
        paste(ot$name, ot$type))
  oc <- r$listColumns(schema = user, table = "FISH")
  check("Oracle: columns with their types", identical(oc$name, c("ID", "SPECIES", "KG")) && oc$type[2] == "VARCHAR2",
        paste(oc$name, oc$type))
  check("Oracle: a preview stops at the limit", nrow(r$previewObject(7, schema = user, table = "FISH")) == 7)
  check("Oracle: a view previews", nrow(r$previewObject(1000, schema = user, view = "BIG_FISH")) == 10)
  r$disconnect()
  check("Oracle: Disconnect closes it", r$host %in% closed)
} else {
  cat("skip Oracle (ORACLE_DSN not set)\n")
}

cat(if (failures == 0) "ALL OK" else paste(failures, "FAILED"), "\n")
quit(status = if (failures == 0) 0 else 1)
