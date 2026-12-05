# Python in the Console (plan)

Status: P1–P5 done (2026-12-05), in 0.5.1 (0.5.0 had krarkode-5f1ed61-F1, Variables slowing down with large values), pinned in Atelier. Open: Altair and Bokeh output; Quarto's Python cells (the Jupyter stand-in was not tried).

Goal: Python in VS Code works the way R now does, as in Positron. A Python session
runs in the Console next to R sessions; Variables and Plots in the R Session side bar
follow whichever session is active; Shift+Enter in a `.py` file runs code there.

The fork's Console, sidecar and plot path speak plain Jupyter, so a Python kernel
(ipykernel) fits in where Ark does. What Ark does and ipykernel doesn't is Positron's
comms (variables, plots, UI): those come from a small module of our own, written for
this (Positron's own Python kernel code is Elastic-licensed: not copied).

## Steps (each one a commit, tested, then released and pinned in Atelier)

P1. Python sessions in the Console.
  - Registry entries get `language` ('r' by default, so existing ones stay R).
  - Interpreter: the Python extension's selected one, else the project's `.venv`,
    else `python3`. Without ipykernel (a fresh .venv) the Console offers to
    pip-install it into that environment, as VS Code's Jupyter extension does.
  - Started like Ark (tmux, connection file): `python -m ipykernel_launcher -f ...`.
  - Named "Python", "Python-2", ...; renaming, restart, interrupt, stop as for R.
  - The Console's "+" asks R or Python (when both are there); the picker shows each
    session's language; input highlighting and "is this line complete" per language.
P2. Running code: Shift+Enter / Ctrl+Enter in a `.py` file sends the selection or
    line to the active Python session (starting one); a setting gives the keys back to
    the Python extension (run in terminal).
P3. Variables: an IPython extension, loaded at kernel start, opens the
    positron.variables comm and answers what the Variables view asks (list, inspect,
    refresh, update after each run), for common types: numbers, strings, lists,
    dicts, numpy arrays, pandas DataFrames/Series (shape, dtype, preview).
P4. Plots and HTML: matplotlib's inline backend, sized to the Plots view, sends PNGs
    to Plots; HTML output (plotly, altair) goes to the Viewer.
P5. Atelier: browser checks for a Python session (Console, variables, a plot), docs.
    Quarto's Python cells: Quarto asks for the Jupyter extension, which the image
    doesn't have. A stand-in like the R one is riskier (the Python extension calls the
    Jupyter extension's API), so it is tried and kept only if the Python extension
    still works; otherwise documented as not done.

Known limits: Variables notices a change by a value's preview, type and length, so a
change past the preview (big[100] in a list) shows on the next refresh, not after the
cell; an object of another type (its own __repr__) is described once, again when the
name gets a new object or on refresh. The Viewer keeps the last 10 Plotly files.

Out of scope for now: the data explorer for DataFrames (View() for pandas), Python
help pages, saving a Python session's objects on suspend (Positron doesn't either).
