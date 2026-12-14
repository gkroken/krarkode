# The Atelier fork of krarkode

This is [TTTPOB/krarkode](https://github.com/TTTPOB/krarkode) (MIT), forked for
[Atelier](https://github.com/gkroken/Atelier), which runs it in code-server for R and
Python in its VS Code sessions, to work like Positron. The upstream author's license
and copyright stay as they are.

![An R script, the Console tab, and the Session side bar with Variables and a plot](media/vscode-r.png)

| | |
|---|---|
| ![The Data Explorer: mtcars sorted by mpg](media/data-explorer.png) | ![An R notebook run with Ark: coefficients and a plot inline](media/notebook.png) |

The fork has its own extension ID, `gkroken.krarkode-atelier`, so VS Code never
replaces it with the upstream version from a marketplace. Releases are on this
repository's GitHub releases page (linux-x64 only); nothing is published to a
marketplace.

## Building

The host needs only Docker. The build runs in `atelier/builder.Dockerfile`:

- `scripts/atelier-check.sh` runs what upstream's CI runs (lint, typecheck, unit tests)
  plus the sidecar's `cargo test`.
- `scripts/atelier-package.sh` builds `krarkode-linux-x64.vsix`.
- `scripts/atelier-run.sh <cmd>` runs any command in the build container.

## Changes from upstream

Changes that fix upstream bugs are kept separate, so they can go back upstream as
pull requests. The rest is Atelier's own.

- **The console answers R's questions** (upstream PR TTTPOB/krarkode#4): `readline()`
  and `menu()`, rstudioapi's password prompt and "save all", through Ark's stdin channel.
- **A Console tab** next to the Terminal, like Positron's (`src/console`,
  `src/html/console`), on the sidecar's `repl` mode: a session picker, new session,
  interrupt, restart, shut down and clear; R-highlighted input with history, Tab
  completion from Ark and multi-line editing; brackets and quotes close themselves, as
  in RStudio and Positron (VS Code's `editor.autoClosingBrackets`, `autoClosingQuotes`,
  `autoSurround` and `autoClosingDelete` settings apply); ANSI colours; `readline()` and password
  prompts inline; R's own prompt (`Browse[1]>` inside `browser()`); a transcript per
  session that survives a window reload. Interrupt, Restart and input prompts name the
  session's language. The setting
  `krarkode.ark.console.ui` = `terminal` brings back the terminal console.
- **Running code with no session starts one**, named "R", or in Atelier after the
  saved workspace of a suspended session (`src/atelier.ts`).
- Ark's log level defaults to `warn`, so requests don't print lines into the console.
- **A Session side bar** (first called R Session) on the right, like Positron's: Variables, Plots and Viewer
  (htmlwidgets and other HTML output), opened when a session starts. Plots and HTML
  show there without taking focus. `krarkode.plot.viewColumn` / `krarkode.html.viewColumn`
  set to an editor column bring back editor tabs; `krarkode.session.showSideBar` = false
  leaves the side bar closed.
- Ark logs to `ark.log` in the session's folder, not into R's console output.
- **Sessions need no name**: a new one is "R", "R-2", ...; Rename (the pencil in the
  Console, or "Krarkode: Rename Ark Session…") changes what it is called, not its id
  (its folder, and in Atelier its saved workspace). "Create Ark Session With Name…"
  still picks the id.
- **Shiny apps and other local web apps** (Ark's show_url, any web server R starts)
  open in an editor tab beside the code, where they have room, through code-server's
  port proxy, with a link to open them in a browser tab. The Viewer's **Open Viewer in
  Editor** button does the same for other HTML squeezed in the side bar (htmlwidgets,
  Altair).
- **Ark's language server** restarts only when its R session changes, one restart at
  a time, and a failed restart is retried at the next session event.
- `krarkode.runSelection` takes an optional code string, so other extensions can run
  code in the Console (Atelier forwards Quarto's R cells through it).
- After a window reload the Console shows the running session again.
- **Jupyter notebooks** (`src/notebook`, the sidecar's `repl --notebook`): a `.ipynb`
  runs without the Jupyter extension, as in Positron. One kernel controller,
  "krarkode", which VS Code picks by itself (it picks one only when exactly one
  matches); its label follows the notebook: "R (Ark)" for an R notebook (Ark in
  `--session-mode notebook`), "Python" for a Python one (ipykernel in the same Python
  as the Console's, offering to install ipykernel), from the notebook's kernelspec or
  language_info, else its cells. Each open notebook has its own kernel, a child of the
  extension host with a signed connection (a random key), separate from the Console's
  sessions; closing the notebook stops it.
  - Outputs go to the notebook as the kernel sends them (the sidecar passes Jupyter
    outputs through instead of making text), so VS Code's own renderers draw them:
    text, HTML tables, PNG plots, errors with their tracebacks. clear_output and
    update_display_data work within a cell. Saving writes them as Jupyter does
    (execution counts, mime bundles).
  - `input()`/`readline()` ask in an input box. Interrupt, a Restart button in the
    notebook toolbar, and a kernel that dies (reported in the cell; the next run starts
    a new one).
  - After an error the rest of a Run All is not run, nor after an Interrupt. Ark sends
    no error when interrupted (it abandons the statement and runs the rest of the cell,
    as in the Console), so the cell is marked failed with "Interrupted.".
  - An R notebook has no UI comm, so rstudioapi's `askForPassword()` fails there at
    once ("UI comm is not connected"); `readline()` works.
  - Ctrl+Enter runs the cell (VS Code's default would insert a cell), and R's
    Ctrl+Enter to the Console doesn't apply inside a notebook.
  - Variables shows the notebook's variables while it is the active editor (its name in
    the view's title), and the Console session's again when a script is in front, as
    Positron's follows the foreground session. A second sidecar on the notebook's
    kernel opens only the Variables and Data Explorer comms, so its plots stay in its
    cells. A Python notebook's ipykernel loads krarkode_ipython for it, as a Python
    session in the Console does.
  - An R notebook starts the project's R (R: Select R Version, else renv.lock's, else
    PATH's), as a new Console session does.
- **Python sessions in the Console** (`src/python`, the sidecar's `repl --language
  python`), next to R sessions: "+" asks R or Python, or "Krarkode: Create Python
  Session". The kernel is ipykernel, in the Python the Python extension has selected
  for the folder (else the folder's `.venv`, else `python3`); without ipykernel, the
  Console offers to pip-install it there. Named "Python", "Python-2"; renaming,
  interrupt, restart and stop work as for R. Python-highlighted input with `>>>`
  prompts, Tab completion from the kernel, IPython's tracebacks, and IPython's help
  (`len?`, `obj??`) printed under its command. R code (the
  editor's Ctrl+Enter, Quarto's R cells) still goes to an R session, and Ark's
  language server stays on R. Ctrl+Enter or Shift+Enter in a `.py` file runs the
  selection, or the statement at the cursor (a whole `def`, `for` or `if`/`else`, open
  brackets, decorators), in the Python session, starting one if needed, and moves to
  the next statement; `krarkode.python.runInConsole: false` gives the keys back to the
  Python extension. Variables shows a Python session's names (numbers, strings, lists, dicts,
  functions, objects' attributes, numpy arrays, pandas DataFrames with their columns),
  through `resources/python/krarkode_ipython.py`, an IPython extension of our own that
  answers the same `positron.variables` comm as Ark. matplotlib figures go to Plots
  (its inline backend's PNGs; the Console prints nothing for them), Plotly figures to
  the Viewer (the same module renders them to a standalone HTML file, plotly.js
  inlined, and sends Ark's `show_html_file` on the `positron.ui` comm), and so do
  Bokeh plots (BokehJS inlined), Altair charts (Vega bundled by `vl-convert-python`,
  if installed) and other display output whose scripts are all inline (the Console keeps
  such output's own text repr, if it has one besides Python's default). HTML that loads
  scripts from the web (folium) stays as text: the Viewer allows only inline and local
  scripts (and eval, which Vega needs). `krarkode.runPythonSelection` takes an optional
  code string, as `krarkode.runSelection` does (Atelier sends Quarto's Python cells
  through it). A pandas or polars DataFrame or Series opens in the **Data Explorer** (the table
  button in Variables, or `%view df` in the Console), the same one R's `View()` uses:
  scrolling, sorting, row filters, column search, summary statistics, histograms,
  frequency tables, export. `resources/python/krarkode_data.py` answers Ark's
  `positron.dataExplorer` comm (replies shaped like Ark's, captured from it), and
  `krarkode_data_polars.py` computes polars tables with polars itself, so a polars-only
  environment needs neither pandas nor numpy (polars' meanings stay: NaN is a number,
  not missing, and a polars frame has no row labels). Each table
  follows the variable after each cell (edits in place, new columns), and closes when
  the variable goes. To keep cells fast, a big table (over about 2 million numbers, or
  50,000 text values) is checked for in-place edits by evenly spread sample rows: an
  edit between them shows at the next change seen, or with the panel's Refresh; past 200
  columns, evenly spread columns are checked too. It imports pandas or polars only once
  a table of that library is opened. **Code** turns the view's filters and sorting into
  code for the table's own library (pandas or polars; R's is Ark's dplyr), which gives
  the same rows: the tests run it. Not yet: lazy frames (`LazyFrame`, collect first).
- **A Connections pane** in the Session side bar (`src/connections`,
  `resources/scripts/connections.R`), like Positron's and RStudio's, that needs nothing
  from the code that connects. After each command R runs, the session looks for database
  connections in the global environment (any DBI connection, and pool), so a connection
  made inside a function and returned (`con <- connect_shop()`) shows by itself, named
  after its variable. Its schemas, tables and views, and a table's columns with their
  types, open on demand; for PostgreSQL and Oracle from the catalog (only schemas the
  user may use, Oracle's own schemas left out), for others through DBI. Preview opens a
  table's first 1000 rows in the Data Explorer; a table's dplyr code or `SELECT` can be
  copied. `dbDisconnect()`, `rm()` or reassigning the variable takes it out of the pane,
  and Disconnect in the pane disconnects it in R. A window reload shows the session's
  connections again. odbc connections register themselves, as in Positron.

  ![Running a function that returns a connection: it shows in Connections, opens to a table's columns, and Preview opens the table in the Data Explorer](media/connections.gif)
- **R's debugger** in VS Code's debug UI (`src/debug`), on Ark's debug adapter, as in
  Positron: breakpoints in R files (F9, or the gutter), `browser()`, `debug()` and
  `debugonce()`. When R stops, the stopped line is marked,
  Run and Debug opens with the call stack and each frame's variables, and the toolbar
  steps (F10, F11, Shift+F11), continues (F5) or stops (quits R's debugger). A step
  shows in the Console as R's own command (`n`, `s`, `f`, `c`, `Q`), and the Console
  can step too. While R isn't in its debugger there is no debug session, so no toolbar
  or orange status bar while code just runs. Breakpoints work in code run from the
  editor (Ctrl+Enter: the code is sent with its file and lines, as Positron sends it)
  and in `source()`; the first run waits until R has the file's breakpoints. Errors,
  Warnings and Interrupts (in Breakpoints, listed while R is in its debugger) stop R
  where they happen; the choice is kept for later sessions.

  ![A breakpoint in an R function stops R: the stopped line, the call stack and the function's variables; a step shows as n in the Console](media/debugger.gif)
- **testthat in the Test Explorer** (`src/testing`): a package's (or any folder's)
  `tests/testthat/test*.R` are listed with their `test_that()`, `describe()` and `it()`
  blocks, found without running R, with run buttons in the gutter. Tests run in an R process
  of their own (`resources/scripts/testthat-run.R`, with a reporter of its own), with
  the session's R, so a test can't change or stop the Console's session; the package is loaded
  from source (pkgload, which comes with testthat), and devtools isn't needed. Any
  single test runs alone, a nested `it()` too (testthat 3.3's `desc`). A test passes
  or fails when it ends, not at its first expectation; a failure or error shows at its
  line in the editor, with the backtrace; skips and warnings and what tests print go
  to Test Results. A test named by an expression (`test_that(paste0(...))`) is added
  when it runs. Without testthat, the run offers to install it.

  ![testthat in the Test Explorer: passed, failed, errored and skipped tests, nested describe() and it(), and the failures at their lines in the test file](media/testthat.png)

- **Package commands** (`src/package`), with RStudio's keys, in an **R Package** menu
  on an R file's title bar and in the palette, for files in a package (a DESCRIPTION
  with a Package field, at or above the file): Load All (Ctrl+Shift+L,
  `pkgload::load_all()` in the Console), Document (Ctrl+Shift+D, roxygen2), Test
  Package (Ctrl+Shift+T: the Test Explorer runs all), Check (Ctrl+Shift+E), Install
  and Reload (Ctrl+Shift+B), Build, and Open Test File (from `R/x.R` to
  `tests/testthat/test-x.R` and back, making it, and setting testthat up, if it isn't
  there). Check runs `R CMD build` and `R CMD check` in a terminal (roxygen2 first,
  with devtools::check()'s settings) and puts each NOTE, WARNING and ERROR in Problems,
  at the file and line it names, a "no visible binding" note at the function's
  definition. Install runs `R CMD INSTALL`, then reloads the package in the running
  session, as devtools::install() does, so the session's objects stay. Neither needs
  devtools. A command that needs a package R doesn't have (pkgload, roxygen2) offers to
  install it. In a browser, Ctrl+Shift+T reopens a closed tab instead; the menu, the
  palette or VS Code's Ctrl+; A run the tests.

  ![R CMD check's note in Problems, at the function it is about](media/package-check.png)

- **Background jobs** (`src/jobs`, `resources/scripts/jobs.R`, `job-run.R`), like
  RStudio's: "R: Source as Background Job" (the editor's run menu, the Explorer's menu
  on an .R file) runs a script in an R of its own, the session's R, in the script's
  folder, its code echoed with its output. It can start with a copy of the Console's
  global environment and copy its objects back when it succeeds; both copies run in the
  session without showing in the Console (`ark-sidecar execute --silent`). Jobs are
  listed in a Background Jobs view in the Session side bar (running, succeeded, failed,
  stopped, with their time); each one's output opens in a terminal of its own, live,
  with R's colours, and Stop (or Ctrl+C in its terminal) stops it. rstudioapi's job
  functions work too: `jobRunScript()`, and `jobAdd()`, `jobSetProgress()`,
  `jobSetStatus()`, `jobAddOutput()` and the rest, which packages report their work
  through, with a percentage and a status line. A script job keeps its output and
  result in files in the workspace's storage, so it keeps running, and is listed again,
  when the window reloads.

- **Several R versions** (`src/rVersions.ts`): krarkode finds every R, not only the
  setting's, pixi's and PATH's: `/opt/R/<version>` (rig, and where Posit Workbench
  admins put R versions), `/usr/lib/R`, `/usr/local/lib/R` and conda environments in the
  home folder, each once (by its R home) and named by its version, read from its
  `Rversion.h` without starting R. The status bar shows the R version: the running
  session's, or the one a new session starts. Clicking it ("R: Select R Version") picks
  the R this project uses, kept on the server, and starts a session on it; the Console's
  "+" lists each R next to Python. A new session no longer asks which R: it starts the
  project's choice, else the version the project's `renv.lock` records if it is
  installed, else the first of the setting, pixi and PATH, and says once when
  `renv.lock` asks for an R that isn't there. The choice is in the workspace's storage
  in the home folder, so another browser or a resumed session starts the same R.
- **Alongside the R extension** (`src/rExtension.ts`, `resources/vscode-r-keybindings.json`).
  krarkode binds vscode-R's run keys for the commands both have (Alt+Enter keeps the
  cursor on the line, Ctrl+Shift+Enter sources with echo, Ctrl+Alt+B and Ctrl+Alt+E run
  from the start of the file or to its end; Cmd for Ctrl on a Mac, as vscode-R) and
  splits words in R files where vscode-R does. Where both extensions bind a key, VS Code picks either, so with vscode-R installed
  krarkode says so once and offers to copy the keybindings that leave those keys to
  krarkode, Ctrl and Mac Cmd both (paste them into Keyboard Shortcuts (JSON)), or to turn off vscode-R's language
  server. `krarkode.warnAboutRExtension: false` turns the notice off, for a site that
  sets the keybindings itself.
